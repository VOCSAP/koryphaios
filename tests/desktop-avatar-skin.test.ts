import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Root } from "../desktop/tests-support/react-test-harness";
import { AvatarState, type AvatarDeckCounters, type AvatarDeckIdentity, type AvatarFace, type AvatarSummary } from "../desktop/src/shared/avatar-state.ts";
import * as geometry from "../desktop/src/shared/avatar-mask-geometry.ts";
import { AVATAR_DOCUMENT_SELECTORS, avatarCssBlock, cssRules, declarationValues, unrootedSelectors } from "./_avatar-css";

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot } = await import("../desktop/tests-support/react-test-harness");

// bun does not resolve the tsconfig-only `@shared/*` alias from the repo root.
mock.module("@shared/avatar-mask-geometry", () => ({ ...geometry }));

const skins = await import("../desktop/src/renderer/src/avatar/skins");
const { AVATAR_SKINS, avatarThemeVars } = skins;
const AVATAR_FACES: AvatarFace[] = skins.AVATAR_FACES;
const { deckIdentityKey, PILL_KINDS } = await import("../desktop/src/renderer/src/avatar/MaskSkin");

const DESKTOP_SRC = join(import.meta.dir, "..", "desktop", "src");
const SKIN_REGISTRY = join(DESKTOP_SRC, "renderer", "src", "avatar", "skins.ts");
const STYLES = join(DESKTOP_SRC, "renderer", "src", "styles.css");

const BROKER = "http://127.0.0.1:7899";
const OTHER_BROKER = "http://127.0.0.1:7900";
const DECK_A: AvatarDeckIdentity = { deckRunId: "run-a", broker_url: BROKER };
const DECK_B: AvatarDeckIdentity = { deckRunId: "run-b", broker_url: BROKER };

function counters(partial: Partial<AvatarDeckCounters> = {}): AvatarDeckCounters {
  return { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0, ...partial };
}

function produced(build: (state: AvatarState, clock: { now: number }) => void): AvatarSummary {
  const clock = { now: 1_000_000 };
  const state = new AvatarState({ now: () => clock.now });
  build(state, clock);
  return state.summary();
}

function decks(count: number, kinds: Partial<AvatarDeckCounters>[]): AvatarSummary {
  return produced((s) => {
    for (let i = 0; i < count; i++) {
      s.receiveSnapshot({ identity: { deckRunId: `run-${i}`, broker_url: BROKER }, counters: counters(kinds[i % kinds.length]), unread: 0 });
    }
  });
}

const SCENARIOS: Record<AvatarFace, () => AvatarSummary> = {
  seul: () => produced(() => {}),
  endormi: () => produced((s) => s.receiveSnapshot({ identity: DECK_A, counters: counters({ idle: 2 }), unread: 0 })),
  travaille: () =>
    produced((s) => {
      s.receiveSnapshot({ identity: DECK_A, counters: counters({ working: 2 }), unread: 0 });
      s.receiveSnapshot({ identity: DECK_B, counters: counters({ idle: 1 }), unread: 0 });
    }),
  courrier: () => produced((s) => s.receiveSnapshot({ identity: DECK_A, counters: counters({ idle: 1 }), unread: 3 })),
  fond: () =>
    produced((s) => {
      s.receiveSnapshot({ identity: DECK_A, counters: counters({ idle: 2, background: 1 }), unread: 0 });
      s.receiveSnapshot({ identity: DECK_B, counters: counters({ idle: 1 }), unread: 0 });
    }),
  perdu: () =>
    produced((s) => {
      s.receiveSnapshot({ identity: DECK_A, counters: counters({ exited: 1 }), unread: 0 });
      s.receiveSnapshot({ identity: DECK_B, counters: counters({ rateLimited: 1 }), unread: 0 });
    }),
  reclame: () =>
    produced((s) => {
      s.receiveSnapshot({ identity: DECK_A, counters: counters({ waiting: 2, working: 1 }), unread: 3 });
      s.receiveSnapshot({ identity: DECK_B, counters: counters({ exited: 1 }), unread: 0 });
    }),
  panne: () =>
    produced((s, clock) => {
      s.receiveSnapshot({ identity: DECK_B, counters: counters({ working: 1 }), unread: 0 });
      clock.now += 20_000;
      s.receiveSnapshot({ identity: DECK_A, counters: counters({ working: 1 }), unread: 0 });
    })
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

type Skin = (props: { summary: AvatarSummary }) => React.JSX.Element;

function render(skin: Skin, summary: AvatarSummary): SVGSVGElement {
  act(() => root.render(React.createElement(skin, { summary })));
  const svg = container.querySelector("svg.avatar-skin");
  if (!svg) throw new Error("the skin rendered no svg.avatar-skin");
  return svg as SVGSVGElement;
}

function drawingSignature(svg: SVGSVGElement): string {
  const ink = svg.querySelector(".avatar-ink");
  if (!ink) throw new Error("the skin has no ink layer");
  const parts = [...ink.querySelectorAll(".avatar-opening, .avatar-brow, .avatar-crack")].map((el) => el.getAttribute("d"));
  const gaze = [...ink.querySelectorAll(".avatar-gaze")].map((el) => `${el.getAttribute("cx")},${el.getAttribute("cy")}`);
  const tilt = svg.querySelector(".avatar-face")?.parentElement?.getAttribute("transform") ?? "";
  return JSON.stringify({ parts, gaze, tilt });
}

function markers(svg: SVGSVGElement): { deck: string; kind: string }[] {
  return [...svg.querySelectorAll("[data-deck]")].map((el) => ({ deck: el.getAttribute("data-deck")!, kind: el.getAttribute("data-kind")! }));
}

function overflow(svg: SVGSVGElement): number {
  return Number(svg.querySelector("[data-overflow]")?.getAttribute("data-overflow") ?? 0);
}

const keyOf = (identity: AvatarDeckIdentity): string => JSON.stringify([identity.deckRunId, identity.broker_url]);
const byDeck = (list: { deck: string; kind: string }[]) => [...list].sort((a, b) => a.deck.localeCompare(b.deck));

describe("domain", () => {
  test("every face of the closed domain has a producer scenario that really yields it", () => {
    expect(Object.keys(SCENARIOS).sort(), "a face of AVATAR_FACES has no scenario, so no skin is checked on it").toEqual([...AVATAR_FACES].sort());
    for (const face of AVATAR_FACES) expect(SCENARIOS[face]().face, `the ${face} scenario produced another face`).toBe(face);
  });

  test("at least one skin is registered", () => {
    expect(Object.keys(AVATAR_SKINS).length).toBeGreaterThan(0);
  });
});

for (const [skinId, skin] of Object.entries(AVATAR_SKINS) as [string, Skin][]) {
  describe(`skin ${skinId}`, () => {
    for (const face of AVATAR_FACES) {
      test(`renders ${face}`, () => {
        const summary = SCENARIOS[face]();
        const svg = render(skin, summary);
        expect(svg.getAttribute("data-face")).toBe(face);
        expect(svg.querySelectorAll(".avatar-ink .avatar-outline").length, "the mask outline is missing").toBe(1);
        expect(svg.querySelectorAll(".avatar-ink .avatar-opening").length, "eyes and mouth must be three openings, never a bare line").toBe(3);
        expect(markers(svg).map((p) => p.deck).sort(), "one marker per deck, keyed by its identity").toEqual(summary.decks.map(deckIdentityKey).sort());
      });
    }

    test("every face is a different drawing", () => {
      const signatures = AVATAR_FACES.map((face) => drawingSignature(render(skin, SCENARIOS[face]())));
      expect(new Set(signatures).size, "two faces share a drawing").toBe(AVATAR_FACES.length);
    });

    test("Reclame takes the face but keeps the unread badge and the lost deck", () => {
      const svg = render(skin, SCENARIOS.reclame());
      const waiting = svg.querySelector(".avatar-badge.is-waiting");
      expect(waiting?.getAttribute("data-count")).toBe("2");
      expect(waiting?.textContent).toBe("2");
      expect(svg.querySelector(".avatar-badge.is-unread")?.getAttribute("data-count"), "the unread badge vanished under Reclame").toBe("3");
      expect(markers(svg)).toContainEqual({ deck: keyOf(DECK_B), kind: "lost" });
    });

    test("Courrier comes from a snapshot's unread count, with its badge and no waiting badge", () => {
      const svg = render(skin, SCENARIOS.courrier());
      expect(svg.getAttribute("data-face")).toBe("courrier");
      expect(svg.querySelector(".avatar-badge.is-unread")?.getAttribute("data-count")).toBe("3");
      expect(svg.querySelector(".avatar-badge.is-waiting")).toBeNull();
    });

    test("each deck gets the marker of its own condition", () => {
      expect(byDeck(markers(render(skin, SCENARIOS.panne()))), "Panne of one deck must keep the other working").toEqual(
        byDeck([
          { deck: keyOf(DECK_B), kind: "fault" },
          { deck: keyOf(DECK_A), kind: "working" }
        ])
      );
      expect(byDeck(markers(render(skin, SCENARIOS.perdu())))).toEqual(
        byDeck([
          { deck: keyOf(DECK_A), kind: "lost" },
          { deck: keyOf(DECK_B), kind: "quota" }
        ])
      );
      const both = produced((s) => s.receiveSnapshot({ identity: DECK_A, counters: counters({ exited: 1, rateLimited: 2 }), unread: 0 }));
      expect(markers(render(skin, both)), "exited and rate-limited at once is lost").toEqual([{ deck: keyOf(DECK_A), kind: "lost" }]);
    });

    test("a Deck running only in the background wears its own marker, under work and every worse condition", () => {
      expect(byDeck(markers(render(skin, SCENARIOS.fond())))).toEqual(
        byDeck([
          { deck: keyOf(DECK_A), kind: "background" },
          { deck: keyOf(DECK_B), kind: "idle" }
        ])
      );
      for (const [over, kind] of [[{ working: 1 }, "working"], [{ rateLimited: 1 }, "quota"], [{ exited: 1 }, "lost"]] as const) {
        const both = produced((s) => s.receiveSnapshot({ identity: DECK_A, counters: counters({ idle: 1, background: 1, ...over }), unread: 0 }));
        expect(markers(render(skin, both)), `background beside ${kind}`).toEqual([{ deck: keyOf(DECK_A), kind }]);
      }
    });

    test("past the capacity a background Deck keeps its slot before a quiet one", () => {
      const summary = decks(13, [{ idle: 1 }]);
      const last = summary.decks.at(-1)!;
      last.counters = counters({ idle: 1, background: 1 });
      expect(markers(render(skin, summary))).toContainEqual({ deck: deckIdentityKey(last), kind: "background" });
    });

    test("markers follow the deck identity pair, not the order or the run id alone", () => {
      const sameRun = { deckRunId: "run-a", broker_url: OTHER_BROKER };
      const forward = produced((s) => {
        s.receiveSnapshot({ identity: DECK_A, counters: counters({ working: 1 }), unread: 0 });
        s.receiveSnapshot({ identity: sameRun, counters: counters({ exited: 1 }), unread: 0 });
      });
      const backward = produced((s) => {
        s.receiveSnapshot({ identity: sameRun, counters: counters({ exited: 1 }), unread: 0 });
        s.receiveSnapshot({ identity: DECK_A, counters: counters({ working: 1 }), unread: 0 });
      });
      const expected = byDeck([
        { deck: keyOf(DECK_A), kind: "working" },
        { deck: keyOf(sameRun), kind: "lost" }
      ]);
      expect(byDeck(markers(render(skin, forward)))).toEqual(expected);
      expect(byDeck(markers(render(skin, backward)))).toEqual(expected);
    });

    test("every deck is a marker or counted by the overflow, and a fault deck is never the one counted", () => {
      for (const count of [1, 6, 12, 13, 30]) {
        const svg = render(skin, decks(count, [{ idle: 1 }]));
        expect(markers(svg).length + overflow(svg), `${count} decks`).toBe(count);
      }
      const faulty = { deckRunId: "run-faulty", broker_url: OTHER_BROKER };
      const lastFaulty = produced((s) => {
        for (let i = 0; i < 15; i++) s.receiveSnapshot({ identity: { deckRunId: `run-${i}`, broker_url: BROKER }, counters: counters({ idle: 1 }), unread: 0 });
        s.receiveSnapshot({ identity: faulty, counters: counters({ working: 1 }), unread: 0 });
        s.setBrokerReachable(OTHER_BROKER, false);
      });
      expect(lastFaulty.decks.at(-1)?.identity, "the faulty deck must come last for this check to mean anything").toEqual(faulty);
      expect(markers(render(skin, lastFaulty))).toContainEqual({ deck: keyOf(faulty), kind: "fault" });
    });
  });
}

describe("mask skin geometry", () => {
  const skin = AVATAR_SKINS.mask as Skin;

  test("Panne cracks the mask and Reclame wears the halo", () => {
    expect(render(skin, SCENARIOS.panne()).querySelectorAll(".avatar-ink .avatar-crack").length).toBe(1);
    expect(render(skin, SCENARIOS.reclame()).querySelectorAll(".avatar-halo").length).toBe(1);
  });

  test("the viewBox holds the mask, its underlay ring and the Reclame halo, tilted faces included", () => {
    const rules = cssRules(avatarCssBlock());
    const width = (selector: string): number => {
      const values = declarationValues(rules, selector, "stroke-width").map(Number);
      if (values.length === 0) throw new Error(`no stroke-width for ${selector} in the avatar block`);
      return Math.max(...values);
    };
    const underlay = width(".avatar-root .avatar-skin .avatar-under");
    const haloUnderlay = width(".avatar-root .avatar-skin .avatar-halo-under");
    const points = [...geometry.MASK_OUTLINE.matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
    const c = geometry.MASK_CENTER;
    const radius = Math.max(...points.map((p) => Math.hypot(p.x - c.x, p.y - c.y)));
    const box = geometry.FIGURE_VIEWBOX;
    for (const face of AVATAR_FACES) {
      const g = geometry.FACE_GEOMETRY[face];
      const shapes = [{ scale: 1, stroke: underlay }, ...(g.halo ? [{ scale: geometry.HALO_SCALE, stroke: haloUnderlay }] : [])];
      for (const { scale, stroke } of shapes) {
        const xs = points.map((p) => c.x + (p.x - c.x) * scale);
        const ys = points.map((p) => c.y + (p.y - c.y) * scale);
        const reach = radius * scale;
        const top = (g.tilt === 0 ? Math.min(...ys) : c.y - reach) + geometry.MASK_ORIGIN.y - stroke / 2;
        const bottom = (g.tilt === 0 ? Math.max(...ys) : c.y + reach) + geometry.MASK_ORIGIN.y + stroke / 2;
        const left = (g.tilt === 0 ? Math.min(...xs) : c.x - reach) + geometry.MASK_ORIGIN.x - stroke / 2;
        const right = (g.tilt === 0 ? Math.max(...xs) : c.x + reach) + geometry.MASK_ORIGIN.x + stroke / 2;
        const label = `${face} (scale ${scale}, stroke ${stroke})`;
        expect(top, `${label} is clipped at the top`).toBeGreaterThanOrEqual(box.y);
        expect(bottom, `${label} is clipped at the bottom`).toBeLessThanOrEqual(box.y + box.height);
        expect(left, `${label} is clipped on the left`).toBeGreaterThanOrEqual(box.x);
        expect(right, `${label} is clipped on the right`).toBeLessThanOrEqual(box.x + box.width);
      }
    }
    expect(render(skin, SCENARIOS.reclame()).getAttribute("viewBox")).toBe(`${box.x} ${box.y} ${box.width} ${box.height}`);
  });

  type Box = { l: number; t: number; r: number; b: number; label?: boolean };

  type Point = { x: number; y: number };

  function strokeOf(rules: ReturnType<typeof cssRules>, selector: string): number {
    const values = declarationValues(rules, selector, "stroke-width").map(Number);
    if (values.length === 0) throw new Error(`no stroke-width for ${selector} in the avatar block`);
    if (!values.every(Number.isFinite)) throw new Error(`a stroke-width for ${selector} is not a finite number: ${values.join(", ")}`);
    return Math.max(...values);
  }

  // Every point a segment is drawn from, reflected S/T control points included:
  // a Bezier lies inside the convex hull of its control points, so their box
  // bounds the ink of the whole path.
  function pathPoints(d: string): Point[] {
    const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
    if (tokens.join("").length !== d.replace(/[\s,]/g, "").length) throw new Error(`path data "${d}" holds a token the hull walker cannot read`);
    const arity: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, z: 0 };
    const out: Point[] = [];
    let cmd = "";
    let cur: Point = { x: 0, y: 0 };
    let start: Point = { x: 0, y: 0 };
    let cubicCtrl: Point | null = null;
    let quadCtrl: Point | null = null;
    let i = 0;
    while (i < tokens.length) {
      if (/[a-zA-Z]/.test(tokens[i]!)) cmd = tokens[i++]!;
      const lower = cmd.toLowerCase();
      if (!(lower in arity)) throw new Error(`path command ${cmd} is not handled by the hull walker`);
      const rel = cmd === lower;
      const n = tokens.slice(i, i + arity[lower]!).map(Number);
      if (n.length !== arity[lower] || !n.every(Number.isFinite)) throw new Error(`path command ${cmd} in "${d}" has malformed arguments`);
      i += arity[lower]!;
      const at = (k: number): Point => ({ x: rel ? cur.x + n[k]! : n[k]!, y: rel ? cur.y + n[k + 1]! : n[k + 1]! });
      const reflect = (ctrl: Point | null): Point => (ctrl ? { x: 2 * cur.x - ctrl.x, y: 2 * cur.y - ctrl.y } : cur);
      let next: Point;
      let nextCubic: Point | null = null;
      let nextQuad: Point | null = null;
      if (lower === "z") next = start;
      else if (lower === "h") next = { x: rel ? cur.x + n[0]! : n[0]!, y: cur.y };
      else if (lower === "v") next = { x: cur.x, y: rel ? cur.y + n[0]! : n[0]! };
      else if (lower === "c") {
        out.push(at(0), at(2));
        nextCubic = at(2);
        next = at(4);
      } else if (lower === "s") {
        out.push(reflect(cubicCtrl), at(0));
        nextCubic = at(0);
        next = at(2);
      } else if (lower === "q") {
        out.push(at(0));
        nextQuad = at(0);
        next = at(2);
      } else if (lower === "t") {
        nextQuad = reflect(quadCtrl);
        out.push(nextQuad);
        next = at(0);
      } else next = at(0);
      if (lower === "m") out.push(next);
      else out.push(cur, next);
      cur = next;
      cubicCtrl = nextCubic;
      quadCtrl = nextQuad;
      if (lower === "m") {
        start = cur;
        cmd = rel ? "l" : "L";
      }
    }
    return out;
  }

  const GLYPH_SHAPES = new Set(["svg", "g", "path", "circle"]);
  const LABEL_ADVANCE_EM = 0.8;
  const LABEL_OVERHANG_EM = 0.05;

  function markerInk(svg: SVGSVGElement, rules: ReturnType<typeof cssRules>): Box[] {
    const pillPad = strokeOf(rules, ".avatar-root .avatar-skin .avatar-pill") / 2;
    const glyphPad = strokeOf(rules, ".avatar-root .avatar-skin .avatar-pill-glyph .avatar-glyph-under svg.glyph") / 2;
    const boxes: Box[] = [];
    for (const el of svg.querySelectorAll("rect.avatar-pill")) {
      const x = Number(el.getAttribute("x"));
      const y = Number(el.getAttribute("y"));
      boxes.push({ l: x - pillPad, t: y - pillPad, r: x + Number(el.getAttribute("width")) + pillPad, b: y + Number(el.getAttribute("height")) + pillPad });
    }
    for (const el of svg.querySelectorAll(".avatar-pill-glyph > g:not(.avatar-glyph-under)")) {
      const match = /translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/.exec(el.getAttribute("transform") ?? "");
      if (!match) throw new Error("a glyph marker has no translate/scale transform");
      // Chromium sizes the nested glyph viewport from its width attribute, not from the CSS width.
      const glyph = el.querySelector("svg.glyph");
      const viewBoxWidth = Number(glyph?.getAttribute("viewBox")?.split(/\s+/)[2]);
      const viewportWidth = Number(glyph?.getAttribute("width"));
      if (!(viewBoxWidth > 0) || !(viewportWidth > 0)) throw new Error("a glyph marker has no width attribute and viewBox to scale it by");
      const [tx, ty] = [Number(match[1]), Number(match[2])];
      const s = Number(match[3]) * (viewportWidth / viewBoxWidth);
      const drawn = [...el.querySelectorAll("*")];
      const unread = drawn.filter((node) => !GLYPH_SHAPES.has(node.localName));
      if (unread.length > 0) throw new Error(`a glyph marker draws <${unread[0]!.localName}>, which the ink bound does not measure`);
      const local = drawn.filter((node) => node.localName === "path").flatMap((p) => pathPoints(p.getAttribute("d") ?? ""));
      for (const c of drawn.filter((node) => node.localName === "circle")) {
        const [cx, cy, r] = ["cx", "cy", "r"].map((a) => Number(c.getAttribute(a)));
        if (![cx, cy, r].every(Number.isFinite)) throw new Error("a glyph marker circle has a non-numeric cx, cy or r");
        local.push({ x: cx! - r!, y: cy! - r! }, { x: cx! + r!, y: cy! + r! });
      }
      if (local.length === 0) throw new Error("a glyph marker draws nothing the hull walker can read");
      const xs = local.map((p) => tx + p.x * s);
      const ys = local.map((p) => ty + p.y * s);
      const pad = glyphPad * s;
      boxes.push({ l: Math.min(...xs) - pad, t: Math.min(...ys) - pad, r: Math.max(...xs) + pad, b: Math.max(...ys) + pad });
    }
    const label = svg.querySelector(".avatar-stage-overflow");
    if (label) {
      const fonts = declarationValues(rules, ".avatar-root .avatar-skin .avatar-stage-overflow", "font");
      const size = Number(/(\d+(?:\.\d+)?)px/.exec(fonts[0] ?? "")?.[1]);
      if (fonts.length !== 1 || !(size > 0)) throw new Error("the +N label has no single px font size in the avatar block");
      const pad = strokeOf(rules, ".avatar-root .avatar-skin .avatar-stage-overflow") / 2;
      const x = Number(label.getAttribute("x"));
      const y = Number(label.getAttribute("y"));
      // Upper bounds, not font metrics, for any bold sans face of the label's
      // fallback chain: per-character advance, ink past either end of the
      // advance, rise above the baseline and drop below it.
      const advance = (label.textContent ?? "").length * LABEL_ADVANCE_EM * size;
      const overhang = LABEL_OVERHANG_EM * size;
      const anchor = label.getAttribute("text-anchor") ?? "start";
      const start = anchor === "end" ? x - advance : anchor === "middle" ? x - advance / 2 : x;
      boxes.push({ l: start - overhang - pad, t: y - 1.25 * size - pad, r: start + advance + overhang + pad, b: y + 0.5 * size + pad, label: true });
    }
    return boxes;
  }

  type Segment = [Point, Point];

  const OUTLINE_FLATNESS = 0.05;

  // Every segment stays within OUTLINE_FLATNESS of the true curve: a cubic is
  // split until both inner control points lie that close to its chord, and the
  // curve lies inside the hull of its control points.
  function underlayOutline(face: AvatarFace, scale: number): Segment[] {
    const tokens = geometry.MASK_OUTLINE.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
    if (tokens.join("").length !== geometry.MASK_OUTLINE.replace(/[\s,]/g, "").length) throw new Error("MASK_OUTLINE holds a token the outline reader cannot read");
    const commands = tokens.filter((t) => /[a-zA-Z]/.test(t));
    const shape = tokens.map((t) => (/[a-zA-Z]/.test(t) ? t : "n")).join("");
    if (commands.length < 3 || !/^Mnn(Cnnnnnn)+Z$/.test(shape)) throw new Error(`MASK_OUTLINE is no longer exactly M, absolute C cubics, then Z: ${commands.join(" ")}`);
    const nums = tokens.filter((t) => !/[a-zA-Z]/.test(t)).map(Number);
    const c = geometry.MASK_CENTER;
    const tilt = (geometry.FACE_GEOMETRY[face].tilt * Math.PI) / 180;
    const place = (px: number, py: number): Point => {
      const sx = (px - c.x) * scale;
      const sy = (py - c.y) * scale;
      return {
        x: c.x + sx * Math.cos(tilt) - sy * Math.sin(tilt) + geometry.MASK_ORIGIN.x,
        y: c.y + sx * Math.sin(tilt) + sy * Math.cos(tilt) + geometry.MASK_ORIGIN.y
      };
    };
    const segments: Segment[] = [];
    const split = (p: [Point, Point, Point, Point], depth: number): void => {
      if (depth > 24) throw new Error("the outline cubic does not flatten");
      if (Math.max(distanceToSegment(p[1], p[0], p[3]), distanceToSegment(p[2], p[0], p[3])) <= OUTLINE_FLATNESS) {
        segments.push([p[0], p[3]]);
        return;
      }
      const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      const ab = mid(p[0], p[1]);
      const bc = mid(p[1], p[2]);
      const cd = mid(p[2], p[3]);
      const abc = mid(ab, bc);
      const bcd = mid(bc, cd);
      const m = mid(abc, bcd);
      split([p[0], ab, abc, m], depth + 1);
      split([m, bcd, cd, p[3]], depth + 1);
    };
    let p0 = place(nums[0]!, nums[1]!);
    for (let k = 2; k + 5 < nums.length; k += 6) {
      const [x1, y1, x2, y2, x3, y3] = nums.slice(k, k + 6) as [number, number, number, number, number, number];
      const p3 = place(x3, y3);
      split([p0, place(x1, y1), place(x2, y2), p3], 0);
      p0 = p3;
    }
    if ((nums.length - 2) % 6 !== 0 || segments.length === 0) throw new Error("MASK_OUTLINE did not parse into whole cubics");
    return segments;
  }

  function distanceToSegment(p: Point, a: Point, b: Point): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  // Exact: two disjoint convex shapes are closest at a vertex of one of them.
  function segmentToBox([a, b]: Segment, box: Box): number {
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const clip = (p: number, q: number): boolean => {
      if (p === 0) return q >= 0;
      const r = q / p;
      if (p < 0) t0 = Math.max(t0, r);
      else t1 = Math.min(t1, r);
      return t0 <= t1;
    };
    if (clip(-dx, a.x - box.l) && clip(dx, box.r - a.x) && clip(-dy, a.y - box.t) && clip(dy, box.b - a.y)) return 0;
    const toBox = (p: Point): number => Math.hypot(Math.max(box.l - p.x, 0, p.x - box.r), Math.max(box.t - p.y, 0, p.y - box.b));
    const corners: Point[] = [
      { x: box.l, y: box.t },
      { x: box.r, y: box.t },
      { x: box.l, y: box.b },
      { x: box.r, y: box.b }
    ];
    return Math.min(toBox(a), toBox(b), ...corners.map((corner) => distanceToSegment(corner, a, b)));
  }

  function inkTop(d: string): number {
    return Math.min(...pathPoints(d).map((p) => p.y));
  }

  test("the hull walker bounds an S curve by its reflected control point", () => {
    // The C control (10,20) is reflected through (20,10) to (30,0), the topmost point drawn from.
    expect(inkTop("M0 10C0 10 10 20 20 10S30 10 40 10"), "the reflected S control point is missing from the ink bound").toBe(0);
    expect(inkTop("m0 10c0 0 10 10 20 0s20 0 20 0"), "the reflected s control point is missing from the ink bound").toBe(0);
  });

  test("the hull walker bounds a T curve by its reflected control point", () => {
    // The Q control (10,20) is reflected through (20,10) to (30,0), the topmost point drawn from.
    expect(inkTop("M0 10Q10 20 20 10T40 10"), "the reflected T control point is missing from the ink bound").toBe(0);
    expect(inkTop("m0 10q10 10 20 0t20 0"), "the reflected t control point is missing from the ink bound").toBe(0);
  });

  function faultDecks(count: number): AvatarSummary {
    return produced((s, clock) => {
      for (let i = 0; i < count; i++) s.receiveSnapshot({ identity: { deckRunId: `run-${i}`, broker_url: BROKER }, counters: counters({ working: 1 }), unread: 0 });
      clock.now += 20_000;
    });
  }

  test("the raised stage stays inside the figure and its markers clear the mask and the Reclame halo, every face, 1 to capacity + 1 decks and the +N label at one and two digits and past 99", () => {
    const rules = cssRules(avatarCssBlock());
    const stroke = (selector: string): number => strokeOf(rules, selector);
    const box = geometry.FIGURE_VIEWBOX;
    const lineHalf = stroke(".avatar-root .avatar-skin .avatar-stage-line") / 2;
    const lineTop = Math.min(geometry.STAGE.p0.y, geometry.STAGE.p2.y) - lineHalf;
    const lineBottom = Math.max(...Array.from({ length: 101 }, (_, i) => geometry.stagePoint(i / 100).y)) + lineHalf;
    expect(lineTop, "the stage line rises above the figure").toBeGreaterThanOrEqual(box.y);
    expect(lineBottom, "the stage line is clipped at the bottom of the figure").toBeLessThanOrEqual(box.y + box.height);

    const kinds: [string, Set<string>, (count: number) => AvatarSummary][] = [
      ["lost", new Set(["lost"]), (n) => decks(n, [{ exited: 1 }])],
      ["quota", new Set(["quota"]), (n) => decks(n, [{ rateLimited: 1 }])],
      ["fault", new Set(["fault"]), faultDecks],
      ["capsules", new Set(["idle", "working", "background"]), (n) => decks(n, [{ idle: 1 }, { working: 1 }, { background: 1 }])]
    ];
    const capacity = geometry.STAGE_MARKER.capacity;
    // The label counts count - (capacity - 1) hidden decks: these counts cross
    // the capacity and take it from one digit to two, then past 99.
    const counts = [...Array.from({ length: capacity + 1 }, (_, i) => i + 1), capacity + 2, capacity + 8, capacity + 9, capacity + 12, capacity + 98, capacity + 99, capacity + 1000];
    const labelDigits = new Set<number>();
    let pastCap = false;
    const facesSeen = new Set<string>();
    const kindsSeen = new Set<string>();
    for (const face of AVATAR_FACES) {
      const g = geometry.FACE_GEOMETRY[face];
      // The halo underlay is stroked inside its scaled group, so its width scales too.
      const obstacles = [
        { name: "mask underlay", segments: underlayOutline(face, 1), half: stroke(".avatar-root .avatar-skin .avatar-under") / 2 },
        ...(g.halo ? [{ name: "Reclame halo underlay", segments: underlayOutline(face, geometry.HALO_SCALE), half: (stroke(".avatar-root .avatar-skin .avatar-halo-under") / 2) * geometry.HALO_SCALE }] : [])
      ];
      for (const [kind, expectedKinds, summaryOf] of kinds) {
        for (const count of counts) {
          const svg = render(skin, { ...summaryOf(count), face });
          facesSeen.add(svg.getAttribute("data-face") ?? "");
          const rendered = new Set(markers(svg).map((m) => m.kind));
          expect([...rendered].filter((k) => !expectedKinds.has(k)), `${face}/${kind}/${count}: the fixture rendered another marker kind`).toEqual([]);
          rendered.forEach((k) => kindsSeen.add(k));
          const label = svg.querySelector(".avatar-stage-overflow");
          if (label) labelDigits.add((label.textContent ?? "").replace(/\D/g, "").length);
          if (overflow(svg) > 99) pastCap = true;
          const inks = markerInk(svg, rules);
          expect(inks.length, `${face}/${kind}/${count}: no marker was measured`).toBeGreaterThan(0);
          for (const ink of inks) {
            const where = `${face}/${kind}/${count} decks, ${ink.label ? "+N label" : "marker"} at x ${((ink.l + ink.r) / 2).toFixed(1)}`;
            expect(ink.t, `${where} sticks out of the top of the figure`).toBeGreaterThanOrEqual(box.y);
            expect(ink.b, `${where} is clipped at the bottom of the figure`).toBeLessThanOrEqual(box.y + box.height);
            expect(ink.l, `${where} is clipped on the left of the figure`).toBeGreaterThanOrEqual(box.x);
            expect(ink.r, `${where} is clipped on the right of the figure`).toBeLessThanOrEqual(box.x + box.width);
            for (const { name, segments, half } of obstacles) {
              const gap = Math.min(...segments.map((segment) => segmentToBox(segment, ink))) - OUTLINE_FLATNESS - half;
              expect(gap, `${where} overlaps the ${name}`).toBeGreaterThan(0);
            }
          }
        }
      }
    }
    expect([...facesSeen].sort(), "a face was never rendered by the stage clearance sweep").toEqual([...AVATAR_FACES].sort());
    expect([...kindsSeen].sort(), "a marker kind of PILL_KINDS was never rendered by the stage clearance sweep").toEqual([...PILL_KINDS].sort());
    expect([...labelDigits].sort(), "the +N label was not swept at one and two digits, or shows a third").toEqual([1, 2]);
    expect(pastCap, "the +N label was never swept past 99 hidden decks").toBe(true);
  });

  test("Seul is an empty stage with shut eyes, Endormi a dim stage with half-closed eyes", () => {
    const seul = render(skin, SCENARIOS.seul());
    expect(markers(seul)).toEqual([]);
    expect(seul.querySelector(".avatar-stage")?.getAttribute("data-empty")).toBe("true");
    const seulEyes = [...seul.querySelectorAll(".avatar-ink .avatar-opening")].slice(0, 2).map((el) => el.getAttribute("d"));
    expect(seulEyes).toEqual([...geometry.FACE_GEOMETRY.seul.eyes]);

    const endormi = render(skin, SCENARIOS.endormi());
    expect(markers(endormi).length).toBe(1);
    expect(endormi.querySelector(".avatar-stage")?.getAttribute("data-empty")).toBe("false");
    const endormiEyes = [...endormi.querySelectorAll(".avatar-ink .avatar-opening")].slice(0, 2).map((el) => el.getAttribute("d"));
    expect(endormiEyes).toEqual([...geometry.FACE_GEOMETRY.endormi.eyes]);
    expect(endormiEyes).not.toEqual(seulEyes);
  });

  // The drawn frame of a glyph marker: Chromium sizes the nested glyph viewport
  // from its width attribute, so the frame is that width times the group scale.
  function glyphFrames(svg: SVGSVGElement): { l: number; t: number; size: number }[] {
    return [...svg.querySelectorAll(".avatar-pill-glyph > g:not(.avatar-glyph-under)")].map((el) => {
      const match = /translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/.exec(el.getAttribute("transform") ?? "");
      if (!match) throw new Error("a glyph marker has no translate/scale transform");
      const width = Number(el.querySelector("svg.glyph")?.getAttribute("width"));
      if (!(width > 0)) throw new Error("a glyph marker has no width attribute to size its viewport by");
      return { l: Number(match[1]), t: Number(match[2]), size: width * Number(match[3]) };
    });
  }

  function markerSpans(svg: SVGSVGElement): [number, number][] {
    const spans: [number, number][] = [];
    for (const el of svg.querySelectorAll("rect.avatar-pill")) {
      const x = Number(el.getAttribute("x"));
      spans.push([x, x + Number(el.getAttribute("width"))]);
    }
    for (const frame of glyphFrames(svg)) spans.push([frame.l, frame.l + frame.size]);
    const label = svg.querySelector(".avatar-stage-overflow");
    if (label) {
      const x = Number(label.getAttribute("x"));
      spans.push([x - geometry.STAGE_MARKER.min / 2, x + geometry.STAGE_MARKER.min / 2]);
    }
    return spans.sort((a, b) => a[0] - b[0]);
  }

  for (const [label, kinds] of [
    ["capsules", [{ idle: 1 }, { working: 1 }, { background: 1 }]],
    ["fault/lost/quota glyphs", [{ exited: 1 }, { rateLimited: 1 }]]
  ] as const) {
    test(`up to the stage capacity, ${label} never overlap`, () => {
      for (let count = 1; count <= geometry.STAGE_MARKER.capacity; count++) {
        const spans = markerSpans(render(skin, decks(count, [...kinds])));
        expect(spans.length).toBe(count);
        for (let i = 1; i < spans.length; i++) expect(spans[i]![0], `${count} decks: markers ${i - 1} and ${i} overlap`).toBeGreaterThanOrEqual(spans[i - 1]![1]);
      }
    });
  }

  test("a glyph marker draws a frame of its marker size, centred on its slot and standing on the stage lift, 1 to capacity decks", () => {
    for (let count = 1; count <= geometry.STAGE_MARKER.capacity; count++) {
      const svg = render(skin, decks(count, [{ exited: 1 }, { rateLimited: 1 }]));
      const frames = glyphFrames(svg);
      const slots = geometry.stageSlots(count);
      const size = geometry.stageMarkerSize(count);
      expect(frames.length, `${count} decks: not every deck drew a glyph marker`).toBe(count);
      frames.forEach((frame, i) => {
        const slot = geometry.stagePoint(slots[i]!);
        const where = `${count} decks, glyph ${i}`;
        expect(Math.abs(frame.size - size), `${where} is drawn at ${frame.size.toFixed(2)} units, not its marker size ${size.toFixed(2)}`).toBeLessThanOrEqual(0.5);
        expect(Math.abs(frame.l + frame.size / 2 - slot.x), `${where} is off its slot centre`).toBeLessThanOrEqual(0.5);
        expect(Math.abs(frame.t + frame.size - (slot.y - geometry.PILL.lift)), `${where} does not stand on the stage lift`).toBeLessThanOrEqual(0.5);
      });
    }
  });

  test("the unread badge glyph draws a two-thirds frame with its top-left corner at cx-10, cy-8, on either badge row", () => {
    for (const [scenario, row] of [["courrier", 0], ["reclame", 1]] as const) {
      const svg = render(skin, SCENARIOS[scenario]());
      const group = svg.querySelector(".avatar-badge.is-unread .avatar-badge-glyph > g");
      const match = /translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/.exec(group?.getAttribute("transform") ?? "");
      if (!match) throw new Error(`${scenario}: the unread badge glyph has no translate/scale transform`);
      const width = Number(group!.querySelector("svg.glyph")?.getAttribute("width"));
      if (!(width > 0)) throw new Error(`${scenario}: the unread badge glyph has no width attribute to size its viewport by`);
      const cy = geometry.BADGE.rows[row]!;
      expect(width * Number(match[3]), `${scenario}: the unread badge glyph frame is not two-thirds of its viewport`).toBeCloseTo((width * 2) / 3, 2);
      expect(Number(match[1]), `${scenario}: the unread badge glyph left edge moved`).toBeCloseTo(geometry.BADGE.cx - 10, 2);
      expect(Number(match[2]), `${scenario}: the unread badge glyph top edge moved`).toBeCloseTo(cy - 8, 2);
    }
  });

  test("twelve fault decks keep one torch each, shrunk to fit", () => {
    const allFault = produced((s, clock) => {
      for (let i = 0; i < 12; i++) s.receiveSnapshot({ identity: { deckRunId: `run-${i}`, broker_url: BROKER }, counters: counters({ working: 1 }), unread: 0 });
      clock.now += 20_000;
    });
    const svg = render(skin, allFault);
    expect(markers(svg).every((m) => m.kind === "fault")).toBe(true);
    const spans = markerSpans(svg);
    expect(spans.length).toBe(12);
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThanOrEqual(spans[i - 1]![1]);
  });

  test("past the capacity the last slot counts the rest, without overlapping", () => {
    const svg = render(skin, decks(geometry.STAGE_MARKER.capacity + 5, [{ exited: 1 }, { rateLimited: 1 }]));
    expect(markers(svg).length).toBe(geometry.STAGE_MARKER.capacity - 1);
    expect(overflow(svg)).toBe(6);
    expect(svg.querySelector(".avatar-stage-overflow")?.textContent).toBe("+6");
    const spans = markerSpans(svg);
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThanOrEqual(spans[i - 1]![1]);
  });

  test("the +N label reads the hidden count up to 99 and stays +99 past it, while data-overflow keeps the true count", () => {
    for (const [hidden, text] of [[13, "+13"], [99, "+99"], [100, "+99"], [1001, "+99"]] as const) {
      const svg = render(skin, decks(hidden + geometry.STAGE_MARKER.capacity - 1, [{ exited: 1 }, { rateLimited: 1 }]));
      expect(overflow(svg), `${hidden} hidden decks: data-overflow is not the true count`).toBe(hidden);
      expect(svg.querySelector(".avatar-stage-overflow")?.textContent, `${hidden} hidden decks: wrong label text`).toBe(text);
    }
  });
});

describe("stylesheet", () => {
  test("every rule of the avatar block is rooted under .avatar-root, keyframes and the named document rule aside", () => {
    const rules = cssRules(avatarCssBlock());
    expect(rules.filter((rule) => rule.atRule === null).length, "the avatar block parsed to almost nothing").toBeGreaterThan(20);
    expect(unrootedSelectors(rules), "these selectors leak into every renderer sharing styles.css").toEqual([]);
    expect(rules.filter((rule) => rule.atRule !== null && !rule.atRule.startsWith("@keyframes ")).map((rule) => rule.atRule)).toEqual([]);
    expect(rules.flatMap((rule) => rule.selectors), "the transparent-document rule is gone").toEqual(expect.arrayContaining([...AVATAR_DOCUMENT_SELECTORS]));
  });

  test("every --avatar-* the block consumes has a default on .avatar-root: the dark palette, and a loop under the repaint cap", () => {
    const block = avatarCssBlock();
    const consumed = [...new Set(Array.from(block.matchAll(/var\(\s*(--avatar-[\w-]+)/g), (m) => m[1]!))];
    expect(consumed.length, "the avatar block consumes no --avatar-* property, so this check sees nothing").toBeGreaterThan(10);
    const rules = cssRules(block);
    const defaults = Object.fromEntries(consumed.map((name) => [name, declarationValues(rules, ".avatar-root", name)[0]]));
    expect(consumed.filter((name) => defaults[name] === undefined), "consumed but never declared on .avatar-root").toEqual([]);
    for (const [key, hex] of Object.entries(geometry.AVATAR_PALETTE.dark)) {
      const name = `--avatar-${key}`;
      if (consumed.includes(name)) expect(defaults[name], `${name} default drifted from the dark palette`).toBe(hex);
    }
    const loopMs = Number.parseFloat(defaults["--avatar-loop-ms"] ?? "");
    const loopSteps = Number(defaults["--avatar-loop-steps"]);
    expect(loopSteps / (loopMs / 1000), "the default loop repaints faster than the cap").toBeLessThanOrEqual(4);
  });

  test("the rooting check catches a selector that does not start at .avatar-root", () => {
    const rules = cssRules(".avatar-root .a, .avatar-skin .b { fill: none } .avatar-rootish .c {} html.avatar-document .d, body { x: 1 } @keyframes k { from { opacity: 0 } }");
    expect(unrootedSelectors(rules)).toEqual([".avatar-skin .b", ".avatar-rootish .c", "html.avatar-document .d", "body"]);
  });

  test("with the real stylesheet, the avatar document has a transparent body and the Deck keeps its own", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(STYLES, "utf-8");
    document.head.appendChild(style);
    const html = document.documentElement;
    html.setAttribute("data-theme", "dark");
    try {
      const deckBody = getComputedStyle(document.body).backgroundColor;
      expect(deckBody, "the Deck body lost its background, so this check no longer sees the cascade").not.toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
      html.classList.add("avatar-document");
      expect(getComputedStyle(document.body).backgroundColor, "the Deck body background still paints the avatar window").toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
      expect(getComputedStyle(html).backgroundColor).toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
      expect(getComputedStyle(html).overflow, "the enter animation can scroll the avatar window").toBe("hidden");
      expect(getComputedStyle(document.body).overflow).toBe("hidden");
    } finally {
      html.classList.remove("avatar-document");
      html.removeAttribute("data-theme");
      style.remove();
    }
  });
});

describe("purity", () => {
  const BANNED = ["Date", "performance", "window", "document", "localStorage", "navigator", "globalThis", "crypto", "process", "fetch", "location"];
  const BANNED_RE = new RegExp(`(?<![.\\w$])(?:${BANNED.join("|")})(?![\\w$])|\\bMath\\.random\\b`, "g");

  function impure(source: string): string[] {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const found: string[] = [];
    for (const match of code.matchAll(BANNED_RE)) {
      const before = code.slice(0, match.index).trimEnd().at(-1);
      const objectKey = /^\s*:/.test(code.slice(match.index! + match[0].length)) && (before === undefined || before === "{" || before === ",");
      if (!objectKey) found.push(match[0]);
    }
    return found;
  }

  function resolveImport(from: string, specifier: string): string | null {
    const base = specifier.startsWith("@shared/") ? join(DESKTOP_SRC, "shared", specifier.slice("@shared/".length)) : specifier.startsWith(".") ? join(dirname(from), specifier) : null;
    if (base === null) return null;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    throw new Error(`${from} imports ${specifier}, which resolves to no file, so the purity closure would shrink`);
  }

  /** Runtime import closure of the skin registry: type-only imports are erased and not followed. */
  function skinModules(): string[] {
    const seen = new Set<string>();
    const queue = [SKIN_REGISTRY];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, "utf-8");
      for (const match of source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm)) {
        if (match[1]) continue;
        const target = resolveImport(file, match[2] ?? match[3]!);
        if (target !== null) queue.push(target);
      }
    }
    return [...seen].map((file) => relative(DESKTOP_SRC, file).split(sep).join("/")).sort();
  }

  test("the skin registry's import closure reads no clock, randomness, DOM, storage, network or process", () => {
    const modules = skinModules();
    expect(modules, "the closure lost a module the skin renders with").toEqual(
      expect.arrayContaining(["renderer/src/avatar/skins.ts", "renderer/src/avatar/MaskSkin.tsx", "shared/avatar-mask-geometry.ts", "renderer/src/components/icons.tsx"])
    );
    for (const file of modules) {
      expect(impure(readFileSync(join(DESKTOP_SRC, file), "utf-8")), `${file} reaches outside the summary it is given`).toEqual([]);
    }
  });

  test("the purity scan catches a known-bad source, a ternary included, and skips object keys and comments", () => {
    const bad = "const t = Date.now() + Math.random(); crypto.randomUUID(); fetch(location.href); process.env.X\nconst w = ok ? window : null";
    expect(impure(bad)).toEqual(["Date", "Math.random", "crypto", "fetch", "location", "process", "window"]);
    expect(impure("const glyphs = { window: Icon, document: Icon }\n// the window on the world\nconst a = s.performance")).toEqual([]);
  });
});

describe("palette", () => {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
  };
  const ratio = (a: string, b: string) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  for (const [theme, palette] of Object.entries(geometry.AVATAR_PALETTE)) {
    test(`${theme}: every colour clears 3:1 on the underlay ring`, () => {
      for (const [name, colour] of Object.entries(palette)) {
        if (name === "underlay") continue;
        expect(ratio(colour, palette.underlay), `${theme} ${name} ${colour} on ${palette.underlay}`).toBeGreaterThanOrEqual(3);
      }
    });

    test(`${theme}: ink or underlay clears 3:1 on a white and on a black desktop`, () => {
      for (const desktop of ["#ffffff", "#000000"]) {
        const best = Math.max(ratio(palette.ink, desktop), ratio(palette.underlay, desktop));
        expect(best, `${theme} stroke unreadable on ${desktop}`).toBeGreaterThanOrEqual(3);
      }
    });

    test(`${theme}: Seul is more faded than Endormi`, () => {
      expect(ratio(palette.faded, palette.underlay)).toBeLessThan(ratio(palette.dim, palette.underlay));
    });

    test(`${theme}: the container receives one CSS variable per palette entry`, () => {
      const vars = avatarThemeVars(theme as "dark" | "light");
      expect(Object.values(vars).sort()).toEqual(Object.values(palette).sort());
      expect(Object.keys(vars).every((name) => name.startsWith("--avatar-"))).toBe(true);
    });
  }
});
