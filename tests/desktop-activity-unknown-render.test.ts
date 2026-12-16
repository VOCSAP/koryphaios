import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased before bun resolves it
import { mockStore, storeMockStubs } from "./_store-mock";
import * as sharedReorder from "../desktop/src/shared/reorder.ts";
import * as sharedModels from "../desktop/src/shared/models.ts";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Terminal } from "@xterm/xterm"; // type-only: erased before bun resolves it

// Dynamic import: must run AFTER GlobalRegistrator.register() above (react-dom
// inspects window/document at import time).
const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

interface FakeSession {
  id: string;
  name: string;
  cwd: string;
  command: string;
  args: string;
  sessionId: string;
  color: string;
  createdAt: number;
  status: string;
  exitCode: number | null;
  pid: number | null;
  peerId: string | null;
  activity: string;
  thinking: boolean;
  expired: boolean;
  rateLimited: boolean;
  resumeAt: number | null;
  needsAttention: boolean;
  attentionSource?: "pty" | "hook" | "both";
  claudeLaunch: boolean;
}

function session(overrides: Partial<FakeSession> = {}): FakeSession {
  return {
    id: "tile-a",
    name: "worker",
    cwd: "/proj",
    command: "",
    args: "",
    sessionId: "sid-1",
    color: "#fff",
    createdAt: 0,
    status: "running",
    exitCode: null,
    pid: 1,
    peerId: "peer-a",
    activity: "idle",
    thinking: false,
    expired: false,
    rateLimited: false,
    resumeAt: null,
    needsAttention: false,
    claudeLaunch: true,
    ...overrides
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

// ---------------------------------------------------------------------------
// Sidebar.tsx's SessionRow

// Single fake store shape, superset of what BOTH SessionRow (Sidebar.tsx)
// and TerminalTile.tsx read at mount: store.ts is one module, so mocking it
// twice with two different shapes would have the second mock silently win.
interface FakeDeckState {
  config: { autoResumeQuota: boolean; fontSize: number; theme: "dark" | "light" };
  selectedId: string | null;
  maximizedId: string | null;
  dict: Record<string, string>;
  setSelected: (id: string) => void;
  setMaximized: (id: string | null) => void;
  removeSession: (id: string) => Promise<void>;
  renameSession: (id: string, name: string) => Promise<void>;
  setColor: (id: string, color: string) => Promise<void>;
  setAutoResume: (id: string, enabled: boolean) => Promise<void>;
  clearAttention: (id: string) => Promise<void>;
  showToast: (key: string) => void;
  openDiff: (id: string) => void;
  restartSession: (id: string) => Promise<void>;
  openBrowser: (id: string) => void;
  pendingApprovals: unknown[];
  remote: boolean;
  remoteResync: number;
  approvalDrafts: Record<string, unknown>;
  setApprovalDraft: () => void;
  clearPendingApproval: () => void;
  sessionSequences: Record<string, unknown>;
  sequenceActionsInFlight: Record<string, boolean>;
  cancelSequence: (id: string) => Promise<void>;
  overrideSequence: (id: string) => Promise<void>;
  dismissSequence: (id: string) => void;
}

function initialFakeDeckState(): FakeDeckState {
  return {
    config: { autoResumeQuota: false, fontSize: 14, theme: "dark" },
    selectedId: null,
    maximizedId: null,
    dict: {},
    setSelected: () => {},
    setMaximized: () => {},
    removeSession: async () => {},
    renameSession: async () => {},
    setColor: async () => {},
    setAutoResume: async () => {},
    clearAttention: async () => {},
    showToast: () => {},
    openDiff: () => {},
    restartSession: async () => {},
    openBrowser: () => {},
    pendingApprovals: [],
    remote: false,
    remoteResync: 0,
    approvalDrafts: {},
    setApprovalDraft: () => {},
    clearPendingApproval: () => {},
    sessionSequences: {},
    sequenceActionsInFlight: {},
    cancelSequence: async () => {},
    overrideSequence: async () => {},
    dismissSequence: () => {}
  };
}

const fakeDeck = create<FakeDeckState>(() => initialFakeDeckState());

// Bun's module registry is process-global: whichever test file mocks this
// specifier first freezes the surface for the rest of the `bun test` run, so
// mockStore derives the required key set from store.ts itself and throws here
// instead of failing in a later, unrelated file.
mockStore({ useDeck: fakeDeck, ...storeMockStubs });

// The real module, whole: bun freezes a specifier's exports at its first
// materialization for the whole run, so a partial factory here would starve
// a later file that needs another export (session-service's reconcileOrder).
mock.module("@shared/reorder", () => sharedReorder);
mock.module("@shared/models", () => sharedModels);

// CreateMenu is never rendered by SessionRow; stubbing it avoids dragging in
// its whole '@shared/models' import graph.
mock.module("../desktop/src/renderer/src/components/CreateMenu.tsx", () => ({
  CreateMenu: () => {
    throw new Error("CreateMenu stub rendered -- this file only mounts SessionRow/TerminalTile");
  }
}));
mock.module("../desktop/src/renderer/src/components/RoleDialog.tsx", () => ({
  RoleDialog: () => {
    throw new Error("RoleDialog stub rendered -- this file only mounts SessionRow/TerminalTile");
  }
}));

const { SessionRow } = await import("../desktop/src/renderer/src/components/Sidebar.tsx");

const dnd = {
  dragId: null,
  overId: null,
  onDragStart: () => {},
  onDragEnter: () => {},
  onDrop: () => {},
  onDragEnd: () => {}
};

function renderSessionRow(s: FakeSession): void {
  fakeDeck.setState(initialFakeDeckState(), true);
  act(() => {
    root.render(
      React.createElement(SessionRow, {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake fixture, real component
        session: s as any,
        dnd,
        roster: [s],
        collapsed: false
      })
    );
  });
}

function sidebarDot(): HTMLElement {
  const el = container.querySelector("li .dot");
  if (!el) throw new Error("SessionRow did not render its status dot");
  return el as HTMLElement;
}

test("SessionRow renders dot-unknown and the status.unknown tooltip for an 'unknown' activity session", () => {
  renderSessionRow(session({ activity: "unknown" }));
  const dot = sidebarDot();
  expect(dot.className).toContain("dot-unknown");
  expect(dot.getAttribute("title")).toBe("status.unknown");
});

test("SessionRow does NOT render dot-unknown for a normal ('idle') activity session", () => {
  renderSessionRow(session({ activity: "idle" }));
  const dot = sidebarDot();
  expect(dot.className).not.toContain("dot-unknown");
  expect(dot.getAttribute("title")).not.toBe("status.unknown");
});

// ---------------------------------------------------------------------------
// TerminalTile.tsx

// TerminalTile mounts a REAL xterm.js Terminal on mount and calls a handful
// of window.api methods synchronously (ptyResize via requestAnimationFrame,
// onPtyData/onPtyExit subscriptions). None of those are exercised by this
// file's assertions (which only read the status dot rendered synchronously
// on the FIRST pass, before any effect fires) -- no-op stubs are enough and
// keep this file from depending on a real PTY.
(globalThis as unknown as { window: { api: Record<string, (...args: unknown[]) => unknown> } }).window.api = {
  ptyResize: () => {},
  ptyInput: () => {},
  onPtyData: () => () => {},
  onPtyExit: () => () => {},
  listSnippets: async () => []
};

const { TerminalTile } = await import("../desktop/src/renderer/src/components/TerminalTile.tsx");
const { getTerminal, setWholeGrid } = await import("../desktop/src/renderer/src/terminal-registry.ts");
// The class TerminalTile instantiates, not another copy of the package: its prototype is the one patched below.
const { FitAddon } = (await import(
  pathToFileURL(Bun.resolveSync("@xterm/addon-fit", join(import.meta.dir, "..", "desktop", "src", "renderer", "src", "components"))).href
)) as typeof import("@xterm/addon-fit");

function renderTerminalTile(s: FakeSession): void {
  fakeDeck.setState(initialFakeDeckState(), true);
  act(() => {
    root.render(
      React.createElement(TerminalTile, {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake fixture, real component
        session: s as any,
        hidden: false
      })
    );
  });
}

function tileDot(): HTMLElement {
  const el = container.querySelector(".dot");
  if (!el) throw new Error("TerminalTile did not render its status dot");
  return el as HTMLElement;
}

test("TerminalTile renders dot-unknown and the status.unknown tooltip for an 'unknown' activity session", () => {
  renderTerminalTile(session({ activity: "unknown" }));
  const dot = tileDot();
  expect(dot.className).toContain("dot-unknown");
  expect(dot.getAttribute("title")).toBe("status.unknown");
});

test("TerminalTile does NOT render dot-unknown for a normal ('idle') activity session", () => {
  renderTerminalTile(session({ activity: "idle" }));
  const dot = tileDot();
  expect(dot.className).not.toContain("dot-unknown");
  expect(dot.getAttribute("title")).not.toBe("status.unknown");
});

// ---------------------------------------------------------------------------
// The "needs you" badge: dismissable only for the part a click can clear.

function attentionBadge(selector: string): { badge: HTMLElement; dismissed: string[] } {
  const dismissed: string[] = [];
  act(() => fakeDeck.setState({ clearAttention: async (id: string) => void dismissed.push(id) }));
  const badge = container.querySelector(selector);
  if (!badge) throw new Error(`no ${selector} rendered`);
  return { badge: badge as HTMLElement, dismissed };
}

for (const [label, render, selector] of [
  ["TerminalTile", renderTerminalTile, ".tile-attention"],
  ["SessionRow", renderSessionRow, ".row-attention"],
] as const) {
  test(`${label}: a badge held only by an Inbox request shows, but is not a dismiss button`, () => {
    render(session({ needsAttention: true, attentionSource: "hook" }));
    const { badge, dismissed } = attentionBadge(selector);

    expect(badge.tagName).toBe("SPAN");
    expect(badge.getAttribute("title")).toBe("attention.inInbox");
    expect(badge.className).toContain("attention-static");
    act(() => badge.click());
    expect(dismissed).toEqual([]);
  });

  for (const source of ["pty", "both"] as const) {
    test(`${label}: a badge with a wait screen behind it (${source}) stays a dismiss button`, () => {
      render(session({ needsAttention: true, attentionSource: source }));
      const { badge, dismissed } = attentionBadge(selector);

      expect(badge.tagName).toBe("BUTTON");
      expect(badge.getAttribute("title")).toBe("attention.dismiss");
      act(() => badge.click());
      expect(dismissed).toEqual(["tile-a"]);
    });
  }
}

test("TerminalTile docks the verdict panel of a request its module waits on, and none otherwise", () => {
  renderTerminalTile(session({ needsAttention: true, attentionSource: "hook" }));
  expect(container.querySelector(".tile-approval")).toBeNull();
  act(() =>
    fakeDeck.setState({
      pendingApprovals: [
        {
          id: "r1",
          kind: "permission",
          reply_route: "hook",
          status: "pending",
          title: "Bash: ls",
          question: "ls",
          options: [],
          questions: null,
          created_at: "2026-10-07T08:00:00.000Z",
          origin: { tile_ref: "tile-a" }
        }
      ]
    })
  );
  expect(container.querySelector(".tile .tile-approval"), "the tile mounts the panel for its own row").not.toBeNull();
});

test("TerminalTile lays its own sequence banner between the head and the terminal, and no other tile's", () => {
  renderTerminalTile(session({}));
  expect(container.querySelector(".tile-seq") === null).toBe(true);
  const view = { spawnGeneration: 1, moment: "start", step: 0, total: 2, phase: "running", background: null, reason: null, run: 1, waitingDirectives: [] };
  act(() => fakeDeck.setState({ sessionSequences: { "tile-b": { ...view, tileId: "tile-b" } } }));
  expect(container.querySelector(".tile-seq") === null, "a neighbour's sequence must not show here").toBe(true);
  act(() => fakeDeck.setState({ sessionSequences: { "tile-a": { ...view, tileId: "tile-a" } } }));
  const banner = container.querySelector(".tile .tile-seq");
  expect(banner !== null, "the tile mounts the banner for its own sequence").toBe(true);
  expect(banner!.previousElementSibling?.classList.contains("tile-head")).toBe(true);
  expect(banner!.nextElementSibling?.classList.contains("tile-body")).toBe(true);
});

// A companion viewer: the tile fetches the output it was not there to hear.
function companionTile(cols = 80, rows = 24, segments = true) {
  const calls: string[] = [];
  const typed: string[] = [];
  const resizes: string[] = [];
  type Live = { id: string; data: string; seq: number; cols?: number; rows?: number };
  const live: Array<(e: Live) => void> = [];
  const api = (globalThis as unknown as { window: { api: Record<string, unknown> } }).window.api;
  const saved = { ...api };
  api.onPtyData = (cb: (e: Live) => void) => {
    calls.push("listen");
    live.push(cb);
    return () => {};
  };
  api.ptyInput = (_id: string, data: string) => typed.push(data);
  api.ptyResize = (id: string) => resizes.push(id);
  // A device status query, which a terminal answers on its input.
  const page = { segments: segments ? [{ cols, rows, data: "\x1b[6n" }] : [], lastSeq: 1, skip: 0, truncated: false, more: false };
  let held: Promise<void> = Promise.resolve();
  api.ptyReplay = (id: string, afterSeq: number) => {
    calls.push(`replay ${id} ${afterSeq}`);
    return held.then(() => page);
  };
  const render = (tiles: Array<[string, boolean]>) =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake fixture, real component
        ...tiles.map(([id, hidden]) => React.createElement(TerminalTile, { key: id, session: session({ id }) as any, hidden }))
      )
    );
  return {
    calls,
    typed,
    resizes,
    /** Keeps every fetch pending until the returned function is called. */
    hold: (): (() => void) => {
      let release!: () => void;
      held = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    emit: (data: string, seq: number, size?: { cols: number; rows: number }) => live.forEach((cb) => cb({ id: "tile-a", data, seq, ...size })),
    restore: () => Object.assign(api, saved),
    mount: (tiles: Array<[string, boolean]>) =>
      act(async () => {
        fakeDeck.setState({ ...initialFakeDeckState(), remote: true }, true);
        render(tiles);
      }),
    render: (tiles: Array<[string, boolean]>) => act(async () => render(tiles))
  };
}

async function eventually(cond: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && !cond(); attempt++) await act(() => new Promise<void>((done) => setTimeout(done, 5)));
  expect(cond(), what).toBe(true);
}

test("a companion tile listens, then fetches its record once shown, and answers no query found in it", async () => {
  const tile = companionTile();
  try {
    await tile.mount([["tile-a", false]]);
    await eventually(() => tile.calls.length === 2, "the record is fetched");
    expect(tile.calls).toEqual(["listen", "replay tile-a 0"]);
    // A different query than the recorded one, so its answer is told apart.
    tile.emit("\x1b[c", 2);
    await eventually(() => tile.typed.some((data) => data.endsWith("c")), "the live query is answered");
    expect(tile.typed, "only the live query is answered").toEqual(["\x1b[?1;2c"]);
  } finally {
    tile.restore();
  }
});

test("a companion tile that is hidden fetches nothing until it is shown, and again after a return", async () => {
  const tile = companionTile();
  const fetched = (id: string) => tile.calls.filter((call) => call.startsWith(`replay ${id} `));
  try {
    // Replays take turns in the order asked: once tile-b has fetched, a fetch by tile-a would show.
    await tile.mount([["tile-a", true], ["tile-b", false]]);
    await eventually(() => fetched("tile-b").length === 1, "the shown tile fetches");
    expect(fetched("tile-a")).toEqual([]);
    await tile.render([["tile-a", false], ["tile-b", false]]);
    await eventually(() => fetched("tile-a").length === 1, "the record is fetched once shown");
    await act(async () => fakeDeck.setState({ remoteResync: 1 }));
    await eventually(() => fetched("tile-a").length === 2, "a return fetches what was missed");
    expect(fetched("tile-a")).toEqual(["replay tile-a 0", "replay tile-a 1"]);
  } finally {
    tile.restore();
  }
});

test("a companion tile hidden again asks nothing, even across a gap, until it is shown", async () => {
  const tile = companionTile();
  const fetched = (id: string) => tile.calls.filter((call) => call.startsWith(`replay ${id} `));
  try {
    await tile.mount([["tile-a", false], ["tile-b", false]]);
    await eventually(() => fetched("tile-a").length === 1 && fetched("tile-b").length === 1, "both records are fetched");
    await tile.render([["tile-a", true], ["tile-b", false]]);
    await act(async () => tile.emit("after a lost frame", 3));
    // Replays take turns in the order asked: once tile-b has fetched again, a fetch by tile-a would show.
    await tile.render([["tile-a", true], ["tile-b", true]]);
    await tile.render([["tile-a", true], ["tile-b", false]]);
    await eventually(() => fetched("tile-b").length === 2, "the other tile fetches again");
    expect(fetched("tile-a")).toEqual(["replay tile-a 0"]);
    await tile.render([["tile-a", false], ["tile-b", false]]);
    await eventually(() => fetched("tile-a").length === 2, "the record is fetched once shown again");
  } finally {
    tile.restore();
  }
});

// happy-dom lays nothing out: the host is given a size, and the fit addon a capacity in columns per font size.
// Everything patched is put back: the prototypes outlive this file, so deleting an override would leave every later file without it.
function laidOutHost(columnsAt: (fontSize: number) => number | undefined, rowsAt: (fontSize: number) => number = () => 24) {
  const own = ["clientWidth", "clientHeight"].map((key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const);
  for (const [key] of own) Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => 600 });
  const proposeDimensions = FitAddon.prototype.proposeDimensions;
  const asked = { count: 0 };
  FitAddon.prototype.proposeDimensions = function (this: { _terminal: Terminal }) {
    asked.count += 1;
    const fontSize = this._terminal.options.fontSize!;
    const cols = columnsAt(fontSize);
    return cols === undefined ? undefined : { cols, rows: rowsAt(fontSize) };
  } as typeof proposeDimensions;
  return {
    asked,
    restore: () => {
      FitAddon.prototype.proposeDimensions = proposeDimensions;
      for (const [key, descriptor] of own) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
      }
    },
  };
}

test("TerminalTile coalesces ResizeObserver refits and cancels the pending frame on unmount", async () => {
  type ObserverState = { callback: ResizeObserverCallback; targets: Element[]; disconnected: boolean; observer: ResizeObserver };
  const observers: ObserverState[] = [];
  const frames = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let nextFrameId = 0;
  const saved = ["ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  class ControlledResizeObserver {
    readonly state: ObserverState;
    constructor(callback: ResizeObserverCallback) {
      this.state = { callback, targets: [], disconnected: false, observer: this as unknown as ResizeObserver };
      observers.push(this.state);
    }
    observe(target: Element): void {
      this.state.targets.push(target);
    }
    unobserve(target: Element): void {
      this.state.targets = this.state.targets.filter((seen) => seen !== target);
    }
    disconnect(): void {
      this.state.disconnected = true;
    }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: ControlledResizeObserver });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback) => {
      const id = ++nextFrameId;
      frames.set(id, callback);
      return id;
    }
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    writable: true,
    value: (id: number) => {
      cancelled.push(id);
      frames.delete(id);
    }
  });

  const tile = companionTile();
  const host = laidOutHost(() => 1000);
  const flushFrames = (): void => {
    while (frames.size > 0) {
      const pending = [...frames];
      frames.clear();
      for (const [, callback] of pending) callback(0);
    }
  };
  try {
    await tile.mount([["tile-a", false]]);
    flushFrames();
    host.asked.count = 0;
    cancelled.length = 0;
    const resize = observers.find((state) => state.targets.some((target) => target.classList.contains("tile-body")));
    if (!resize) throw new Error("TerminalTile did not observe its host");

    resize.callback([], resize.observer);
    const firstFrame = Math.max(...frames.keys());
    resize.callback([], resize.observer);
    const secondFrame = Math.max(...frames.keys());
    expect(secondFrame).toBeGreaterThan(firstFrame);
    expect(cancelled).toContain(firstFrame);
    expect(frames.has(firstFrame)).toBe(false);
    expect(frames.has(secondFrame)).toBe(true);

    const callback = frames.get(secondFrame);
    if (!callback) throw new Error("the coalesced refit frame was not scheduled");
    frames.delete(secondFrame);
    callback(0);
    expect(host.asked.count, "two notifications before one frame must fit once").toBe(1);
    flushFrames();

    resize.callback([], resize.observer);
    const cleanupFrame = Math.max(...frames.keys());
    act(() => root.render(null));
    expect(cancelled).toContain(cleanupFrame);
    expect(frames.has(cleanupFrame)).toBe(false);
    expect(resize.disconnected).toBe(true);
  } finally {
    act(() => root.render(null));
    host.restore();
    tile.restore();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[key];
    }
  }
});

test("TerminalTile runs its initial fit on the first animation frame", async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  const saved = ["ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  class QuietResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: QuietResizeObserver });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback) => {
      const id = ++nextFrameId;
      frames.set(id, callback);
      return id;
    }
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    writable: true,
    value: (id: number) => frames.delete(id)
  });

  const tile = companionTile();
  const host = laidOutHost(() => 1000);
  try {
    await tile.mount([["tile-a", false]]);
    const beforeFrames = host.asked.count;
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
    expect(host.asked.count - beforeFrames, "mount, config and visibility each schedule their fit").toBe(3);
  } finally {
    act(() => root.render(null));
    host.restore();
    tile.restore();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[key];
    }
  }
});

test("a whole-grid mode change refits the mounted companion tile", async () => {
  const tile = companionTile(200, 50);
  const host = laidOutHost((fontSize) => Math.floor(1200 / fontSize));
  setWholeGrid("tile-a", false);
  try {
    await tile.mount([["tile-a", false]]);
    await eventually(() => getTerminal("tile-a")?.cols === 200, "the record is written");
    await nextFrame();
    const beforeChange = host.asked.count;
    setWholeGrid("tile-a", true);
    expect(host.asked.count, "the live tile must fit when its whole-grid mode changes").toBeGreaterThan(beforeChange);
  } finally {
    setWholeGrid("tile-a", false);
    host.restore();
    tile.restore();
  }
});

test("a companion tile never resizes the PTY, before or after its record is written", async () => {
  const tile = companionTile();
  const host = laidOutHost(() => 1000);
  const release = tile.hold();
  const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0))));
  try {
    await tile.mount([["tile-a", false]]);
    await eventually(() => tile.calls.length === 2, "the record is asked for");
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await frame();
    expect(tile.resizes).toEqual([]);
    const beforeRelease = host.asked.count;
    release();
    await eventually(() => host.asked.count > beforeRelease, "the tile is laid out after the replay");
    await frame();
    expect(tile.resizes, "the PTY keeps the size of the Deck window").toEqual([]);
  } finally {
    release();
    host.restore();
    tile.restore();
  }
});

const nextFrame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0))));

test.each([
  ["a host holding fewer columns than the record gets a smaller font", 500, 8],
  ["a host too narrow for any readable size stops at the floor", 300, 6],
  ["a host wider than the record keeps the configured size", 9000, 15],
])("a companion tile: %s", async (_name, capacity, expected) => {
  const tile = companionTile(100);
  const host = laidOutHost((fontSize) => Math.floor(capacity / (0.6 * fontSize)));
  try {
    await tile.mount([["tile-a", false]]);
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await eventually(() => tile.calls.length === 2, "the record is asked for");
    await eventually(() => getTerminal("tile-a")?.cols === 100, "the record is written");
    await nextFrame();
    await nextFrame();
    expect(getTerminal("tile-a")?.options.fontSize, "the font fits the replayed grid once every layout pass ran").toBe(expected);
    expect(getTerminal("tile-a")?.cols, "the grid is the Deck window's").toBe(100);
    expect(tile.resizes).toEqual([]);
  } finally {
    host.restore();
    tile.restore();
  }
});

test("a companion tile keeps the configured size when the host holds exactly the replayed grid", async () => {
  const tile = companionTile(100, 30);
  const host = laidOutHost((fontSize) => (fontSize >= 15 ? 100 : 107), (fontSize) => (fontSize >= 15 ? 30 : 33));
  try {
    await tile.mount([["tile-a", false]]);
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await eventually(() => getTerminal("tile-a")?.cols === 100, "the record is written");
    await nextFrame();
    await nextFrame();
    expect(getTerminal("tile-a")?.options.fontSize, "an exact fit needs no smaller font").toBe(15);
  } finally {
    host.restore();
    tile.restore();
  }
});

test("a companion tile keeps the configured size while the host cannot be measured", async () => {
  const tile = companionTile(100);
  const host = laidOutHost(() => undefined);
  try {
    await tile.mount([["tile-a", false]]);
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await eventually(() => getTerminal("tile-a")?.cols === 100, "the record is written");
    await nextFrame();
    await nextFrame();
    expect(host.asked.count, "the host was asked for its size").toBeGreaterThan(0);
    expect(getTerminal("tile-a")?.options.fontSize, "an unmeasured host does not shrink the font").toBe(15);
  } finally {
    host.restore();
    tile.restore();
  }
});

test("a companion tile shrinks its font until the host also holds every row of the replayed grid", async () => {
  const tile = companionTile(100, 40);
  const host = laidOutHost(() => 9000, (fontSize) => Math.floor(480 / (1.2 * fontSize)));
  try {
    await tile.mount([["tile-a", false]]);
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await eventually(() => getTerminal("tile-a")?.rows === 40, "the record is written");
    await nextFrame();
    await nextFrame();
    expect(getTerminal("tile-a")?.options.fontSize, "40 rows of 1.2 x the font fit 480 px at 10").toBe(10);
  } finally {
    host.restore();
    tile.restore();
  }
});

test("a companion tile takes back the configured size once the host can hold the grid again", async () => {
  const tile = companionTile(100);
  let capacity = 500;
  const host = laidOutHost((fontSize) => Math.floor(capacity / (0.6 * fontSize)));
  try {
    await tile.mount([["tile-a", false]]);
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await eventually(() => getTerminal("tile-a")?.cols === 100, "the record is written");
    await nextFrame();
    await nextFrame();
    expect(getTerminal("tile-a")?.options.fontSize, "narrow host").toBe(8);
    capacity = 9000;
    await act(async () => tile.emit("later", 2, { cols: 101, rows: 24 }));
    await nextFrame();
    expect(getTerminal("tile-a")?.options.fontSize, "the font returns to the configured size").toBe(15);
  } finally {
    host.restore();
    tile.restore();
  }
});

test("a companion tile follows the Deck window's size while output is live, without resizing the PTY", async () => {
  const tile = companionTile(100);
  const host = laidOutHost(() => 9000);
  try {
    await tile.mount([["tile-a", false]]);
    await eventually(() => getTerminal("tile-a")?.cols === 100, "the record is written");
    await act(async () => tile.emit("same size", 2, { cols: 100, rows: 24 }));
    expect(getTerminal("tile-a")?.cols).toBe(100);
    await act(async () => tile.emit("the window was resized", 3, { cols: 132, rows: 31 }));
    await eventually(() => getTerminal("tile-a")?.cols === 132 && getTerminal("tile-a")?.rows === 31, "the xterm takes the new geometry");
    expect(tile.resizes, "the phone never sets the PTY size").toEqual([]);
  } finally {
    host.restore();
    tile.restore();
  }
});

test("a companion tile that had no recorded output takes the geometry of its first live output", async () => {
  const tile = companionTile(100, 24, false);
  const host = laidOutHost(() => 9000);
  try {
    await tile.mount([["tile-a", false]]);
    await eventually(() => tile.calls.length === 2, "the record is asked for");
    await nextFrame();
    expect(getTerminal("tile-a")?.cols, "an empty record leaves the default grid").toBe(80);
    await act(async () => tile.emit("first output", 2, { cols: 120, rows: 40 }));
    await eventually(() => getTerminal("tile-a")?.cols === 120 && getTerminal("tile-a")?.rows === 40, "the xterm takes the geometry of the output");
    expect(tile.resizes).toEqual([]);
  } finally {
    host.restore();
    tile.restore();
  }
});
