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
function companionTile() {
  const calls: string[] = [];
  const typed: string[] = [];
  const resizes: string[] = [];
  const live: Array<(e: { id: string; data: string; seq: number }) => void> = [];
  const api = (globalThis as unknown as { window: { api: Record<string, unknown> } }).window.api;
  const saved = { ...api };
  api.onPtyData = (cb: (e: { id: string; data: string; seq: number }) => void) => {
    calls.push("listen");
    live.push(cb);
    return () => {};
  };
  api.ptyInput = (_id: string, data: string) => typed.push(data);
  api.ptyResize = (id: string) => resizes.push(id);
  // A device status query, which a terminal answers on its input.
  const page = { segments: [{ cols: 80, rows: 24, data: "\x1b[6n" }], lastSeq: 1, skip: 0, truncated: false, more: false };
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
    emit: (data: string, seq: number) => live.forEach((cb) => cb({ id: "tile-a", data, seq })),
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

test("a companion tile is not fitted while its record is pending, and is once it is written", async () => {
  const tile = companionTile();
  // happy-dom lays nothing out, and a zero-sized host is never fitted. Its own getters are put back:
  // the prototype outlives this file, so deleting the override would leave every later file without them.
  const own = ["clientWidth", "clientHeight"].map((key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const);
  for (const [key] of own) Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => 600 });
  const release = tile.hold();
  const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0))));
  try {
    await tile.mount([["tile-a", false]]);
    await eventually(() => tile.calls.length === 2, "the record is asked for");
    await act(async () => fakeDeck.setState({ config: { autoResumeQuota: false, fontSize: 15, theme: "dark" } }));
    await frame();
    expect(tile.resizes).toEqual([]);
    release();
    await eventually(() => tile.resizes.length > 0, "the tile is fitted after the replay");
  } finally {
    release();
    for (const [key, descriptor] of own) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
    }
    tile.restore();
  }
});
