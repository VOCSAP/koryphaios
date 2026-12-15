import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import { mockStore, storeMockStubs } from "./_store-mock";
import * as sharedWorkflow from "../desktop/src/shared/workflow.ts";
import type { RoadmapItem } from "../desktop/src/shared/types.ts";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

// '@shared/*' is a tsconfig-only alias that bun does not resolve from the repo
// root; the real module is re-exported rather than stubbed.
mock.module("@shared/workflow", () => sharedWorkflow);

interface FakeState {
  dict: Record<string, string>;
  sessions: unknown[];
  openRoadmapConflict: (id: string) => void;
  showToast: (key: string, variant?: string, opts?: { raw?: boolean }) => void;
}

const toasts: unknown[][] = [];
const fakeUseDeck = create<FakeState>(() => ({
  dict: { "notes.progress": "{done}/{total} done" },
  sessions: [],
  openRoadmapConflict: () => {},
  showToast: (...args: unknown[]) => {
    toasts.push(args);
  }
}));
mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const { RoadmapItemModal } = await import(
  "../desktop/src/renderer/src/components/RoadmapItemModal"
);

function item(patch: Partial<RoadmapItem>): RoadmapItem {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    project_key: "github.com/vocsap/x",
    kind: "feature",
    title: "a card",
    description: "",
    rationale: "",
    context: "",
    priority: "could",
    value: "medium",
    effort: "medium",
    status: "planned",
    triage: null,
    tags: [],
    depends_on: [],
    created_by: "agent-a",
    updated_by: "agent-a",
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z",
    deleted_at: null,
    queue: null,
    directive: null,
    target_peer_ids: [],
    locked: false,
    locked_by: null,
    locked_at: null,
    locked_group: null,
    inactive: false,
    sync_state: "clean",
    lock_scope: null,
    lock_contested_by: [],
    ...patch
  };
}

let container: HTMLDivElement;
let root: Root;
const noop = (): void => {};

interface NoteRow {
  id: string;
  title: string;
  status: "open" | "closed";
  steps: number;
  stepsDone: number;
}

let notesForCard: (cardId: string) => Promise<NoteRow[]>;
let notesAsked: string[];
let opened: unknown[][];
let reported: string[];
let openNotes: () => Promise<void>;

beforeEach(() => {
  notesAsked = [];
  opened = [];
  reported = [];
  toasts.length = 0;
  notesForCard = () => Promise.resolve([]);
  openNotes = () => Promise.resolve();
  (window as unknown as { api: object }).api = {
    notesForCard: (cardId: string) => {
      notesAsked.push(cardId);
      return notesForCard(cardId);
    },
    openNotes: (...args: unknown[]) => {
      opened.push(args);
      return openNotes();
    },
    reportError: (_scope: string, message: string) => {
      reported.push(message);
    }
  };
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

async function mount(i: RoadmapItem): Promise<void> {
  await act(async () => {
    root.render(
      React.createElement(RoadmapItemModal, {
        item: i,
        items: [i],
        onClose: noop,
        onEdit: noop,
        onLaunch: noop,
        onStop: noop,
        onQueue: noop,
        onUnqueue: noop,
        onArchive: noop,
        onRestore: noop,
        onAddDep: noop,
        onRemoveDep: noop
      })
    );
  });
}

test("an untriaged card shows no triage badge at all", async () => {
  await mount(item({ triage: null }));
  expect(container.querySelector('[class*="rm-badge-triage-"]')).toBeNull();
  expect(container.textContent).not.toContain("roadmap.triage.");
});

test("ready-for-agent gets its own coloured badge class", async () => {
  await mount(item({ triage: "ready-for-agent" }));
  const badge = container.querySelector(".rm-badge-triage-ready-for-agent");
  expect(badge).not.toBeNull();
  expect(badge!.textContent).toBe("roadmap.triage.ready-for-agent");
});

test("the other four roles render, but never borrow the ready-for-agent class", async () => {
  for (const role of ["needs-triage", "needs-info", "ready-for-human", "wontfix"] as const) {
    await mount(item({ triage: role }));
    expect(container.querySelector(`.rm-badge-triage-${role}`)).not.toBeNull();
    expect(container.querySelector(".rm-badge-triage-ready-for-agent")).toBeNull();
  }
});

const NOTE_A: NoteRow = { id: "note-a", title: "Restart the broker", status: "open", steps: 3, stepsDone: 1 };
const NOTE_B: NoteRow = { id: "note-b", title: "Rotate the key", status: "closed", steps: 2, stepsDone: 2 };

test("the notes citing the card are asked by its 8-char id and listed by title, status and progress", async () => {
  notesForCard = () => Promise.resolve([NOTE_A, NOTE_B]);
  await mount(item({}));
  expect(notesAsked).toEqual(["11111111"]);
  const rows = [...container.querySelectorAll(".rm-modal-notes .rm-note-link")];
  expect(rows.map((r) => r.querySelector(".rm-note-link-title")!.textContent)).toEqual([
    "Restart the broker",
    "Rotate the key"
  ]);
  expect(rows[0]!.querySelector(".rm-note-link-status")!.textContent).toBe("notes.statusOpen");
  expect(rows[1]!.classList.contains("is-closed")).toBe(true);
  expect(rows[1]!.querySelector(".rm-note-link-status")!.textContent).toBe("notes.statusClosed");
  const progress = rows.map((r) => r.querySelector(".rm-note-link-progress"));
  expect(progress.map((p) => p?.textContent ?? null)).toEqual(["1/3 done", "2/2 done"]);
  expect(progress.map((p) => p?.classList.contains("is-complete") ?? null)).toEqual([false, true]);
});

test("a note the Notes window cannot open is reported and told to the operator", async () => {
  notesForCard = () => Promise.resolve([NOTE_A]);
  openNotes = () => Promise.reject(new Error("window refused"));
  await mount(item({}));
  await act(async () => {
    (container.querySelector(".rm-note-link") as HTMLButtonElement).click();
  });
  expect(reported).toHaveLength(1);
  expect(reported[0]).toContain("window refused");
  expect(toasts).toEqual([["notes.title: window refused", "error", { raw: true }]]);
});

test("clicking a note opens the Notes window on that note", async () => {
  notesForCard = () => Promise.resolve([NOTE_A, NOTE_B]);
  await mount(item({}));
  const second = container.querySelectorAll(".rm-note-link")[1] as HTMLButtonElement;
  await act(async () => {
    second.click();
  });
  expect(opened).toEqual([["note-b"]]);
});

test("a late answer for the previous card does not replace the notes of the card now shown", async () => {
  let answerFirst!: (rows: NoteRow[]) => void;
  notesForCard = (cardId) =>
    cardId === "11111111"
      ? new Promise<NoteRow[]>((resolve) => {
          answerFirst = resolve;
        })
      : Promise.resolve([NOTE_B]);
  await mount(item({}));
  await mount(item({ id: "99999999-2222-3333-4444-555555555555", title: "another card" }));
  await act(async () => {
    answerFirst([NOTE_A]);
  });
  expect(notesAsked).toEqual(["11111111", "99999999"]);
  const titles = [...container.querySelectorAll(".rm-note-link-title")].map((el) => el.textContent);
  expect(titles).toEqual(["Rotate the key"]);
});

test("a card no note cites shows no Notes section", async () => {
  await mount(item({}));
  expect(notesAsked).toEqual(["11111111"]);
  expect(container.querySelector(".rm-modal-notes")).toBeNull();
});

test("on the phone the remote-blocked refusal hides the section without reporting an error", async () => {
  notesForCard = () => Promise.reject(new Error("remote-blocked"));
  await mount(item({}));
  expect(container.querySelector(".rm-modal-notes")).toBeNull();
  expect(reported).toEqual([]);
});

test("any other refusal is reported and hides the section", async () => {
  notesForCard = () => Promise.reject(new Error("store unreadable"));
  await mount(item({}));
  expect(container.querySelector(".rm-modal-notes")).toBeNull();
  expect(reported).toHaveLength(1);
  expect(reported[0]).toContain("store unreadable");
});
