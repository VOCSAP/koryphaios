import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness";
import type {
  NotesWindowApi,
  NotesWindowFocus,
  NotesWindowListed,
  NotesWindowNote,
  NotesWindowState,
  NotesWindowWrite
} from "../desktop/src/shared/notes-window.ts";
import { mockStore, storeMockStubs } from "./_store-mock";
import * as sharedStatusBanner from "../desktop/src/shared/status-banner.ts";
import * as sharedUsage from "../desktop/src/shared/usage.ts";
import * as sharedWorktreeCount from "../desktop/src/shared/worktree-count.ts";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

interface RailState {
  dict: Record<string, string>;
  view: string;
  setView(view: string): void;
  remote: boolean;
  roadmapSync: { status: { mode: string }; conflicts: unknown[] };
  brokerStatus: null;
  sandboxStatus: null;
  refreshSandbox(): Promise<void>;
  recordingSince: null;
  toasts: { text: string; variant: string }[];
  showToast(text: string, variant: string): void;
  sessions: { cwd: string; status: string }[];
}

const railStore = create<RailState>((set) => ({
  dict: {},
  view: "home",
  setView: () => {},
  remote: false,
  roadmapSync: { status: { mode: "local" }, conflicts: [] },
  brokerStatus: null,
  sandboxStatus: null,
  refreshSandbox: async () => {},
  recordingSince: null,
  toasts: [],
  showToast: (text, variant) => set((s) => ({ toasts: [...s.toasts, { text, variant }] })),
  sessions: []
}));
mockStore({ useDeck: railStore as never, ...storeMockStubs });
mock.module("@shared/status-banner", () => sharedStatusBanner);
mock.module("@shared/usage", () => sharedUsage);
mock.module("@shared/worktree-count", () => sharedWorktreeCount);

const { NotesWindow } = await import("../desktop/src/renderer/src/notes/NotesWindow");
const { NavRail } = await import("../desktop/src/renderer/src/components/NavRail");

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_C = "33333333-3333-4333-8333-333333333333";

function listed(id: string, over: Partial<NotesWindowListed> = {}): NotesWindowListed {
  return { id, title: `note ${id.slice(0, 4)}`, status: "open", rev: 1, steps: 2, stepsDone: 0, updatedAt: 1_700_000_000_000, project: "alpha", cardId: null, addressee: null, unseen: false, ...over };
}

function noteOf(id: string, over: Partial<NotesWindowNote> = {}): NotesWindowNote {
  return {
    id,
    title: `note ${id.slice(0, 4)}`,
    status: "open",
    rev: 4,
    steps: [
      { gesture: "Open the Deck", expected: "The rail shows", command: null, done: true },
      { gesture: "Run the build", expected: "Exit 0", command: "npm run build", done: false }
    ],
    comments: [],
    addressee: null,
    cardId: null,
    project: "alpha",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    closedAt: null,
    ...over
  };
}

type CallKey = "getState" | "readNote" | "setStepDone" | "addComment" | "copyCommand" | "copyCardId" | "reportError";

interface Fake {
  api: NotesWindowApi;
  calls: Record<CallKey, unknown[]>;
  state: () => Promise<NotesWindowState>;
  notes: Map<string, NotesWindowNote>;
  writeResult: (() => NotesWindowWrite) | null;
  copied: boolean;
  failing: Set<"readNote" | "setStepDone" | "copyCommand">;
  emit: (id: string | null) => void;
  focus: NotesWindowFocus | null;
  emitFocus: (focus: NotesWindowFocus) => void;
  hasFocusListener: () => boolean;
}

function fakeApi(listing: NotesWindowListed[]): Fake {
  const calls: Record<CallKey, unknown[]> = { getState: [], readNote: [], setStepDone: [], addComment: [], copyCommand: [], copyCardId: [], reportError: [] };
  let listener: ((change: { id: string | null }) => void) | null = null;
  let focusListener: ((focus: NotesWindowFocus) => void) | null = null;
  const fake: Fake = {
    calls,
    notes: new Map(listing.map((l) => [l.id, noteOf(l.id, { title: l.title, status: l.status, project: l.project })])),
    writeResult: null,
    copied: true,
    failing: new Set(),
    focus: null,
    state: () => {
      const focus = fake.focus;
      fake.focus = null;
      return Promise.resolve({ presentation: { lang: "en", text: {} }, notes: listing, focus });
    },
    emit: (id) => listener?.({ id }),
    emitFocus: (focus) => focusListener?.(focus),
    hasFocusListener: () => focusListener !== null,
    api: {
      getState: () => {
        calls.getState.push(null);
        return fake.state();
      },
      readNote: (intent) => {
        calls.readNote.push(intent);
        if (fake.failing.has("readNote")) return Promise.reject(new Error("readNote ipc down"));
        const note = fake.notes.get(intent.id);
        return Promise.resolve(note ? { ok: true, note } : { ok: false, reason: "not-found" });
      },
      setStepDone: (intent) => {
        calls.setStepDone.push(intent);
        if (fake.failing.has("setStepDone")) return Promise.reject(new Error("setStepDone ipc down"));
        return Promise.resolve(fake.writeResult?.() ?? { ok: true, note: { ...fake.notes.get(intent.id)!, rev: intent.rev + 1 } });
      },
      addComment: (intent) => {
        calls.addComment.push(intent);
        return Promise.resolve(fake.writeResult?.() ?? { ok: true, note: { ...fake.notes.get(intent.id)!, rev: intent.rev + 1, comments: [{ at: 1, text: intent.text }] } });
      },
      copyCommand: (intent) => {
        calls.copyCommand.push(intent);
        if (fake.failing.has("copyCommand")) return Promise.reject(new Error("copyCommand ipc down"));
        return Promise.resolve({ copied: fake.copied });
      },
      copyCardId: (intent) => {
        calls.copyCardId.push(intent);
        return Promise.resolve({ copied: fake.copied });
      },
      reportError: (message) => {
        calls.reportError.push(message);
      },
      onChanged: (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
      onFocus: (cb) => {
        focusListener = cb;
        return () => {
          focusListener = null;
        };
      }
    }
  };
  return fake;
}

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function mount(fake: Fake): Promise<void> {
  await act(async () => {
    root.render(React.createElement(NotesWindow, { api: fake.api }));
  });
}

const q = (selector: string): HTMLElement | null => host.querySelector<HTMLElement>(selector);
const qa = (selector: string): HTMLElement[] => [...host.querySelectorAll<HTMLElement>(selector)];

async function click(el: HTMLElement | null, what: string): Promise<void> {
  expect(el !== null, `${what} must be on screen`).toBe(true);
  await act(async () => el!.click());
}

async function openRow(index: number): Promise<void> {
  await click(qa(".notes-row")[index] ?? null, `row ${index}`);
}

function listShape(): string[] {
  return [...(q(".notes-list")?.children ?? [])].map((el) =>
    el.classList.contains("notes-group-title") ? `title:${el.textContent}` : `row:${el.id.replace("notes-row-", "").slice(0, 4)}`
  );
}

test("the list shows only the selected project, open notes grouped before closed ones", async () => {
  const fake = fakeApi([
    listed(ID_A, { project: "beta" }),
    listed(ID_B, { project: "alpha" }),
    listed(ID_C, { project: "alpha", status: "closed" })
  ]);
  await mount(fake);
  expect(listShape()).toEqual(["title:notes.groupOpen", "row:1111"]);
  const select = q(".notes-project select") as HTMLSelectElement | null;
  expect(select !== null, "two projects offer a selector").toBe(true);
  await act(async () => {
    select!.value = "alpha";
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(listShape()).toEqual(["title:notes.groupOpen", "row:2222", "title:notes.groupClosed", "row:3333"]);
});

const selectedIds = (): string[] => qa(".notes-row.is-selected").map((el) => el.id.replace("notes-row-", ""));
const shownProject = (): string => (q(".notes-project select") as HTMLSelectElement).value;

test("a focus served with the first state switches to the note's project and selects the note", async () => {
  const fake = fakeApi([listed(ID_A, { project: "alpha" }), listed(ID_B, { project: "beta" })]);
  fake.focus = { id: ID_B, project: "beta" };
  await mount(fake);
  expect(shownProject()).toBe("beta");
  expect(selectedIds()).toEqual([ID_B]);
  expect(fake.calls.readNote).toEqual([{ id: ID_B }]);
});

test("a focus served to a list request that a newer one replaced is still applied", async () => {
  const fake = fakeApi([listed(ID_A, { project: "alpha" }), listed(ID_B, { project: "beta" })]);
  const first = Promise.withResolvers<NotesWindowState>();
  const listing = [listed(ID_A, { project: "alpha" }), listed(ID_B, { project: "beta" })];
  let asked = 0;
  fake.state = () => (++asked === 1 ? first.promise : Promise.resolve({ presentation: { lang: "en", text: {} }, notes: listing, focus: null }));
  await mount(fake);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(asked, "the window's own focus asked for a second list").toBe(2);
  expect(selectedIds()).toEqual([]);
  await act(async () => first.resolve({ presentation: { lang: "en", text: {} }, notes: listing, focus: { id: ID_B, project: "beta" } }));
  expect(shownProject()).toBe("beta");
  expect(selectedIds()).toEqual([ID_B]);
});

test("a focus pushed to an open window changes project and selects the note", async () => {
  const fake = fakeApi([listed(ID_A, { project: "alpha" }), listed(ID_B, { project: "beta" })]);
  await mount(fake);
  await openRow(0);
  expect(selectedIds()).toEqual([ID_A]);
  await act(async () => fake.emitFocus({ id: ID_B, project: "beta" }));
  expect(shownProject()).toBe("beta");
  expect(selectedIds()).toEqual([ID_B]);
  expect(fake.calls.readNote.at(-1)).toEqual({ id: ID_B });
});

test("a focus pushed while the first state is being served is applied: the window listens before it asks", async () => {
  const fake = fakeApi([listed(ID_A, { project: "alpha" }), listed(ID_B, { project: "beta" })]);
  const listing = [listed(ID_A, { project: "alpha" }), listed(ID_B, { project: "beta" })];
  let asked = 0;
  fake.state = () => {
    if (++asked === 1) fake.emitFocus({ id: ID_B, project: "beta" });
    return Promise.resolve({ presentation: { lang: "en", text: {} }, notes: listing, focus: null });
  };
  await mount(fake);
  expect(shownProject()).toBe("beta");
  expect(selectedIds()).toEqual([ID_B]);
});

test("the window stops listening for a focus once it is unmounted", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  expect(fake.hasFocusListener()).toBe(true);
  await act(async () => root.unmount());
  expect(fake.hasFocusListener()).toBe(false);
});

test("toggling a step sends the note's current rev and the inverted done state", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  const boxes = qa(".notes-check");
  expect(boxes.map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  await click(boxes[1] ?? null, "second checkbox");
  expect(fake.calls.setStepDone).toEqual([{ id: ID_A, rev: 4, index: 1, done: true }]);
  await click(qa(".notes-check")[0] ?? null, "first checkbox");
  expect(fake.calls.setStepDone[1]).toEqual({ id: ID_A, rev: 5, index: 0, done: false });
});

test("a stale refusal re-reads the note, says so, and keeps the comment draft", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  const area = q("#notes-comment") as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(area, "the build printed a warning");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  fake.writeResult = () => ({ ok: false, reason: "stale", rev: 9 });
  const readsBefore = fake.calls.readNote.length;
  await click(q(".notes-compose button[type='submit']"), "add comment");
  expect(fake.calls.addComment).toEqual([{ id: ID_A, rev: 4, text: "the build printed a warning" }]);
  expect(fake.calls.readNote.length, "stale re-reads the note").toBe(readsBefore + 1);
  expect(q(".notes-notice")?.textContent).toBe("notes.stale");
  expect((q("#notes-comment") as HTMLTextAreaElement).value).toBe("the build printed a warning");
});

test("a comment accepted by main clears the draft and shows the returned comment", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  const area = q("#notes-comment") as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "  done, all green  ");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(q(".notes-compose button[type='submit']"), "add comment");
  expect(fake.calls.addComment).toEqual([{ id: ID_A, rev: 4, text: "done, all green" }]);
  expect((q("#notes-comment") as HTMLTextAreaElement).value).toBe("");
  expect(qa(".notes-comment-text").map((p) => p.textContent)).toEqual(["done, all green"]);
});

test("copy asks main for the command by index and the card id by note, never sending text", async () => {
  const fake = fakeApi([listed(ID_A)]);
  fake.notes.set(ID_A, noteOf(ID_A, { cardId: "2197cc28" }));
  await mount(fake);
  await openRow(0);
  expect(q(".notes-card-id")?.textContent).toBe("2197cc28");
  await click(q(".notes-cmd .icon-btn"), "copy command");
  expect(fake.calls.copyCommand).toEqual([{ id: ID_A, index: 1 }]);
  await click(q(".notes-card .icon-btn"), "copy card id");
  expect(fake.calls.copyCardId).toEqual([{ id: ID_A }]);
  fake.copied = false;
  await click(q(".notes-cmd .icon-btn"), "copy command again");
  expect(q(".notes-notice.is-error")?.textContent).toBe("notes.copyFailed");
});

test("a note without a card shows no card control", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  expect(q(".notes-card") === null, "no card id, no card line").toBe(true);
});

test("a closed note disables its checkboxes and its comment field", async () => {
  const fake = fakeApi([listed(ID_A, { status: "closed" })]);
  fake.notes.set(ID_A, noteOf(ID_A, { status: "closed", closedAt: 1_700_000_100_000 }));
  await mount(fake);
  await openRow(0);
  expect(q(".notes-banner") !== null, "closed banner").toBe(true);
  expect(qa(".notes-check").map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true]);
  expect((q("#notes-comment") as HTMLTextAreaElement).disabled).toBe(true);
  expect((q(".notes-compose button[type='submit']") as HTMLButtonElement).disabled).toBe(true);
});

test("a changed event for the open note re-reads it, one for another note only the list", async () => {
  const fake = fakeApi([listed(ID_A), listed(ID_B)]);
  await mount(fake);
  await openRow(0);
  const lists = fake.calls.getState.length;
  const reads = fake.calls.readNote.length;
  fake.notes.set(ID_A, noteOf(ID_A, { rev: 7, steps: [{ gesture: "Open the Deck", expected: "", command: null, done: true }] }));
  await act(async () => fake.emit(ID_B));
  expect(fake.calls.getState.length).toBe(lists + 1);
  expect(fake.calls.readNote.length, "another note's change does not re-read the open one").toBe(reads);
  await act(async () => fake.emit(ID_A));
  expect(fake.calls.readNote.length).toBe(reads + 1);
  expect(qa(".notes-check").length, "the agent's edit is on screen").toBe(1);
  await act(async () => fake.emit(null));
  expect(fake.calls.readNote.length, "a list-wide change re-reads the open note too").toBe(reads + 2);
});

test("window focus re-reads the list and the open note, since another Deck's write emits nothing", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  const lists = fake.calls.getState.length;
  const reads = fake.calls.readNote.length;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(fake.calls.getState.length).toBe(lists + 1);
  expect(fake.calls.readNote.length).toBe(reads + 1);
});

test("note text is rendered as text: markup in a note injects no element and runs no handler", async () => {
  const fake = fakeApi([listed(ID_A, { title: "<img src=x onerror=alert(1)>" })]);
  const hostile = "<img src=x onerror=\"window.__notesPwned=1\"><b>bold</b>";
  fake.notes.set(ID_A, noteOf(ID_A, {
    title: hostile,
    steps: [{ gesture: hostile, expected: hostile, command: hostile, done: false }],
    comments: [{ at: 1, text: hostile }]
  }));
  await mount(fake);
  await openRow(0);
  expect(host.querySelectorAll("img, b").length).toBe(0);
  expect((window as unknown as { __notesPwned?: number }).__notesPwned).toBeUndefined();
  expect(q(".notes-cmd-text")?.textContent).toBe(hostile);
});

test("a list that cannot load shows the error and retries on demand", async () => {
  const fake = fakeApi([listed(ID_A)]);
  const working = fake.state;
  fake.state = () => Promise.reject(new Error("ipc down"));
  await mount(fake);
  const shown = [q(".notes-notice.is-error")?.textContent ?? "", q(".notes-state .btn")?.textContent ?? ""];
  expect(shown.map((s) => s !== "" && !s.startsWith("notes.")), "no dictionary yet, still words and not raw keys").toEqual([true, true]);
  expect(fake.calls.reportError.length, "the failure is traced").toBe(1);
  fake.state = working;
  await click(q(".notes-state .btn"), "retry");
  expect(listShape()).toEqual(["title:notes.groupOpen", "row:1111"]);
});

test("an empty library says so instead of drawing two empty panes", async () => {
  const fake = fakeApi([]);
  await mount(fake);
  expect(q(".notes-body") === null, "no panes").toBe(true);
  expect(q(".notes-state")?.textContent).toBe("notes.empty");
});

test("keyboard order follows the screen: open group first even when a closed note is listed earlier", async () => {
  const fake = fakeApi([listed(ID_A, { status: "closed" }), listed(ID_B)]);
  await mount(fake);
  expect(listShape()).toEqual(["title:notes.groupOpen", "row:2222", "title:notes.groupClosed", "row:1111"]);
  const list = q(".notes-list")!;
  await act(async () => list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(q(".notes-row.is-selected")?.id).toBe(`notes-row-${ID_B}`);
  await act(async () => list.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
  expect(q(".notes-row.is-selected")?.id).toBe(`notes-row-${ID_A}`);
});

test("arrow keys move the selection through the list and Enter focuses the note", async () => {
  const fake = fakeApi([listed(ID_A), listed(ID_B)]);
  await mount(fake);
  const list = q(".notes-list")!;
  await act(async () => list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(q(".notes-row.is-selected")?.id).toBe(`notes-row-${ID_A}`);
  expect(list.getAttribute("aria-activedescendant")).toBe(`notes-row-${ID_A}`);
  await act(async () => list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(q(".notes-row.is-selected")?.id).toBe(`notes-row-${ID_B}`);
  await act(async () => list.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(document.activeElement === q(".notes-note-head h2"), "Enter moves focus to the note title").toBe(true);
});

async function typeDraft(text: string): Promise<void> {
  const area = q("#notes-comment") as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("Ctrl+Enter in the comment field sends the comment and clears the draft", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  await typeDraft("checked on the phone");
  await act(async () => {
    q("#notes-comment")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  });
  expect(fake.calls.addComment).toEqual([{ id: ID_A, rev: 4, text: "checked on the phone" }]);
  expect((q("#notes-comment") as HTMLTextAreaElement).value).toBe("");
});

test("the copied mark does not survive a re-read of the same note at a newer revision", async () => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  await openRow(0);
  const idle = q(".notes-cmd .icon-btn")!.innerHTML;
  await click(q(".notes-cmd .icon-btn"), "copy command");
  expect(q(".notes-cmd .icon-btn")!.innerHTML === idle, "a copy marks the button").toBe(false);
  expect(q(".notes-sr")?.textContent).toBe("notes.copied");
  fake.notes.set(ID_A, noteOf(ID_A, {
    rev: 5,
    steps: [
      { gesture: "Open the Deck", expected: "The rail shows", command: null, done: true },
      { gesture: "Run the build", expected: "Exit 0", command: "npm run build:all", done: false }
    ]
  }));
  await act(async () => fake.emit(ID_A));
  expect(q(".notes-cmd-text")?.textContent).toBe("npm run build:all");
  expect(q(".notes-cmd .icon-btn")!.innerHTML === idle, "the new command was never copied").toBe(true);
  expect(q(".notes-sr")?.textContent).toBe("");
});

test.each([
  ["readNote", "unavailable"],
  ["setStepDone", "setStepDone failed"],
  ["copyCommand", "copy failed"]
] as const)("a rejected %s is traced and shown to the operator", async (method, trace) => {
  const fake = fakeApi([listed(ID_A)]);
  await mount(fake);
  if (method === "readNote") fake.failing.add("readNote");
  await openRow(0);
  if (method === "setStepDone") {
    fake.failing.add("setStepDone");
    await click(qa(".notes-check")[1] ?? null, "second checkbox");
  }
  if (method === "copyCommand") {
    fake.failing.add("copyCommand");
    await click(q(".notes-cmd .icon-btn"), "copy command");
  }
  expect(fake.calls.reportError.filter((m) => String(m).includes(trace)).length, `${method} rejection reaches reportError`).toBe(1);
  expect(q(".notes-notice.is-error") !== null, `${method} rejection is shown`).toBe(true);
});

test("a rejected openNotes from the rail is traced and toasted", async () => {
  const holder = window as unknown as { api?: unknown };
  const before = holder.api;
  const reports: string[] = [];
  holder.api = {
    listWorktrees: async () => [],
    usageRead: async () => Promise.reject(new Error("no usage")),
    openNotes: async () => Promise.reject(new Error("window refused")),
    notesBadge: async () => ({ open: 0, unseen: false }),
    onNotesBadgeChanged: () => () => {},
    reportError: (scope: string, message: string) => reports.push(`${scope}: ${message}`)
  };
  railStore.setState({ toasts: [] });
  try {
    await act(async () => root.render(React.createElement(NavRail)));
    const button = qa(".nav-rail-item").find((b) => b.getAttribute("title") === "nav.notes") ?? null;
    await click(button, "notes rail button");
    expect(reports.filter((r) => r.includes("window refused"))).toHaveLength(1);
    expect(railStore.getState().toasts.map((t) => t.variant)).toEqual(["error"]);
  } finally {
    holder.api = before;
  }
});

test("a row the operator has not seen carries a named mark, the others none", async () => {
  await mount(fakeApi([listed(ID_A, { unseen: true }), listed(ID_B)]));
  expect(qa(".notes-row").map((row) => row.querySelector(".notes-unseen-dot")?.getAttribute("aria-label") ?? null)).toEqual(["notes.unseen", null]);
});

interface Rail {
  badge: { open: number; unseen: boolean } | Error;
  asked: number;
  reports: string[];
  push: (() => void) | null;
}

async function withRail(run: (rail: Rail) => Promise<void>): Promise<void> {
  const holder = window as unknown as { api?: unknown };
  const before = holder.api;
  const rail: Rail = { badge: { open: 0, unseen: false }, asked: 0, reports: [], push: null };
  holder.api = {
    listWorktrees: async () => [],
    usageRead: async () => Promise.reject(new Error("no usage")),
    notesBadge: async () => {
      rail.asked++;
      if (rail.badge instanceof Error) throw rail.badge;
      return rail.badge;
    },
    onNotesBadgeChanged: (cb: () => void) => {
      rail.push = cb;
      return () => {
        rail.push = null;
      };
    },
    reportError: (scope: string, message: string) => rail.reports.push(`${scope}: ${message}`)
  };
  try {
    await run(rail);
  } finally {
    await act(async () => root.render(React.createElement("div")));
    railStore.setState({ remote: false, sessions: [] });
    holder.api = before;
  }
}

const notesButton = (): HTMLElement => qa(".nav-rail-item").find((b) => b.getAttribute("title") === "nav.notes")!;
const notesShown = (): [string | null, boolean] => [
  notesButton().querySelector(".nav-rail-badge")?.textContent ?? null,
  notesButton().classList.contains("is-glowing")
];
const mountNavRail = () => act(async () => root.render(React.createElement(NavRail)));

test("the rail counts the open notes and glows while one is unseen, asking again on a push, on focus and when the live tiles move", async () => {
  await withRail(async (rail) => {
    await mountNavRail();
    expect(notesShown()).toEqual([null, false]);

    rail.badge = { open: 3, unseen: true };
    await act(async () => rail.push!());
    expect(notesShown()).toEqual(["3", true]);

    rail.badge = { open: 3, unseen: false };
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(notesShown()).toEqual(["3", false]);

    rail.badge = { open: 120, unseen: false };
    await act(async () => railStore.setState({ sessions: [{ cwd: "/work/app", status: "running" }] }));
    expect(notesShown()).toEqual(["99+", false]);

    const asked = rail.asked;
    await act(async () =>
      railStore.setState({ sessions: [{ cwd: "/work/app", status: "running" }, { cwd: "/work/gone", status: "exited" }] })
    );
    expect(rail.asked, "an exited tile widens no project").toBe(asked);

    await act(async () => root.render(React.createElement("div")));
    expect(rail.push === null).toBe(true);
    window.dispatchEvent(new Event("focus"));
    expect(rail.asked).toBe(asked);
  });
});

test("the notes button says in its name that a note is unseen, and only then", async () => {
  await withRail(async (rail) => {
    const named = () => [
      notesButton().textContent,
      notesButton().querySelector(".notes-sr")?.textContent ?? null,
      notesButton().getAttribute("aria-label")
    ];
    rail.badge = { open: 3, unseen: false };
    await mountNavRail();
    expect(named()).toEqual(["3nav.notes", null, null]);
    rail.badge = { open: 3, unseen: true };
    await act(async () => rail.push!());
    expect(named()).toEqual(["3nav.notesnotes.unseen", "notes.unseen", null]);
  });
});

test("a badge that cannot be read is traced without its detail and shows nothing", async () => {
  await withRail(async (rail) => {
    rail.badge = { open: 2, unseen: true };
    await mountNavRail();
    expect(notesShown()).toEqual(["2", true]);
    rail.badge = new Error("EACCES C:/secret/userData");
    await act(async () => rail.push!());
    expect(notesShown()).toEqual([null, false]);
    expect(rail.reports).toEqual(["nav-rail: the notes badge is unavailable"]);
  });
});

test("a reply that is not a badge is left out of the rail, and traced once", async () => {
  await withRail(async (rail) => {
    const reply = async (value: unknown): Promise<void> => {
      rail.badge = value as Rail["badge"];
      await act(async () => rail.push!());
    };
    rail.badge = undefined as unknown as Rail["badge"];
    await mountNavRail();
    expect(notesShown()).toEqual([null, false]);
    for (const malformed of [null, { open: "3", unseen: true }, { open: -1, unseen: true }, { open: 1.5, unseen: true }, { open: NaN, unseen: true }, { open: 3, unseen: "yes" }]) {
      await reply(malformed);
      expect(notesShown(), String(JSON.stringify(malformed))).toEqual([null, false]);
    }

    await reply({ open: 2, unseen: true });
    await reply(undefined);
    expect(notesShown(), "the last badge stays").toEqual(["2", true]);
    await act(async () => railStore.setState({ sessions: [{ cwd: "/work/app", status: "running" }] }));
    expect(rail.reports).toEqual(["nav-rail: the notes badge reply is malformed"]);
  });
});

test("a remote client never asks for the notes badge", async () => {
  await withRail(async (rail) => {
    railStore.setState({ remote: true });
    await mountNavRail();
    expect([rail.asked, rail.push === null]).toEqual([0, true]);
  });
});
