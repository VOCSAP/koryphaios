// Mounts the real KeyBar against a registered stand-in terminal and reads what
// reaches xterm (or the PTY) for each control of the mobile compose bar.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Root } from "../desktop/tests-support/react-test-harness";
import { mockStore, storeMockStubs } from "./_store-mock";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

const EN = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "desktop", "locales", "en.json"), "utf-8"),
) as Record<string, string>;
const toasts: string[] = [];
const fakeUseDeck = create(() => ({ dict: EN, showToast: (key: string) => void toasts.push(key) }));
mockStore({ useDeck: fakeUseDeck as never, ...storeMockStubs });

const { KeyBar, focusComposeField } = await import("../desktop/src/renderer/src/components/KeyBar.tsx");
const { registerTerminal, unregisterTerminal } = await import("../desktop/src/renderer/src/terminal-registry.ts");

const SESSION = "s1";
type Call = [string, string];

let container: HTMLDivElement;
let root: Root;
let calls: Call[];
let modes: { applicationCursorKeysMode: boolean };
let fake: { modes: typeof modes; paste: (d: string) => void; input: (d: string) => void };
let ptyWrites: Call[];
let reports: Call[];

beforeEach(async () => {
  calls = [];
  ptyWrites = [];
  reports = [];
  toasts.length = 0;
  modes = { applicationCursorKeysMode: false };
  fake = { modes, paste: (d) => calls.push(["paste", d]), input: (d) => calls.push(["input", d]) };
  registerTerminal(SESSION, fake as never);
  (window as unknown as { api: unknown }).api = {
    ptyInput: (id: string, d: string) => ptyWrites.push([id, d]),
    reportError: (scope: string, message: string) => reports.push([scope, message]),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(KeyBar, { sessionId: SESSION }));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  unregisterTerminal(SESSION, fake as never);
});

const field = (): HTMLTextAreaElement => container.querySelector<HTMLTextAreaElement>(".keybar-input")!;
const sendButton = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>(".keybar-send")!;
const key = (label: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll<HTMLButtonElement>(".keybar-btn")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  );
  if (!found) throw new Error(`no key labelled ${label}`);
  return found;
};

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

async function press(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  });
}

test("Send hands the composed text to xterm's paste, then Enter, and empties the field", async () => {
  field().value = "hello\nworld";
  await click(sendButton());
  expect(calls).toEqual([
    ["paste", "hello\nworld"],
    ["input", "\r"],
  ]);
  expect(field().value).toBe("");
  expect(ptyWrites).toEqual([]);
});

test("Send on an empty field sends Enter alone, to answer a prompt", async () => {
  await click(sendButton());
  expect(calls).toEqual([["input", "\r"]]);
});

test("a line break from the keyboard sends the text instead of breaking the line", async () => {
  field().value = "ls";
  const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "a", bubbles: true, cancelable: true });
  field().dispatchEvent(typed);
  expect(typed.defaultPrevented, "ordinary typing must stay in the field").toBe(false);
  expect(calls).toEqual([]);

  for (const inputType of ["insertLineBreak", "insertParagraph"]) {
    calls.length = 0;
    field().value = "ls";
    const enter = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true });
    await act(async () => {
      field().dispatchEvent(enter);
    });
    expect(enter.defaultPrevented, inputType).toBe(true);
    expect(calls, inputType).toEqual([
      ["paste", "ls"],
      ["input", "\r"],
    ]);
  }
});

test("cursor keys follow the application's cursor-key mode, as xterm encodes them", async () => {
  const arrows: [string, string][] = [
    ["Up arrow", "A"],
    ["Down arrow", "B"],
    ["Right arrow", "C"],
    ["Left arrow", "D"],
  ];
  for (const [label] of arrows) await press(key(label));
  modes.applicationCursorKeysMode = true;
  for (const [label] of arrows) await press(key(label));
  expect(calls).toEqual([
    ...arrows.map(([, f]): Call => ["input", `\x1b[${f}`]),
    ...arrows.map(([, f]): Call => ["input", `\x1bO${f}`]),
  ]);
});

test("Esc, Tab and Ctrl+C go through xterm's input", async () => {
  await press(key("Esc"));
  await press(key("Tab"));
  await press(key("Interrupt (Ctrl+C)"));
  expect(calls).toEqual([
    ["input", "\x1b"],
    ["input", "\t"],
    ["input", "\x03"],
  ]);
});

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

test("Paste goes through xterm, so the application's paste mode decides the brackets", async () => {
  Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "clip" }, configurable: true });
  await press(key("Paste"));
  await until(() => calls.length > 0, "the clipboard text reaches xterm");
  expect(calls).toEqual([["paste", "clip"]]);
});

test("a refused clipboard is traced in the journal as well as toasted", async () => {
  Object.defineProperty(navigator, "clipboard", {
    value: { readText: async () => Promise.reject(new Error("denied")) },
    configurable: true,
  });
  await press(key("Paste"));
  await until(() => toasts.length > 0, "the refusal is toasted");
  expect(toasts).toEqual(["mobile.pasteDenied"]);
  expect(reports).toEqual([["keybar:paste", "denied"]]);
  expect(calls).toEqual([]);
});

const composingEnter = (): InputEvent =>
  new InputEvent("beforeinput", { inputType: "insertLineBreak", isComposing: true, bubbles: true, cancelable: true });
const compositionEnd = (): CompositionEvent => new CompositionEvent("compositionend", { bubbles: true });

test("line breaks typed mid-composition send once, when the composition ends", async () => {
  field().value = "bonjour";
  const first = composingEnter();
  const second = composingEnter();
  await act(async () => {
    field().dispatchEvent(first);
    field().dispatchEvent(second);
  });
  expect([first.defaultPrevented, second.defaultPrevented]).toEqual([true, true]);
  expect(calls, "sent before the IME committed its text").toEqual([]);
  await act(async () => {
    field().dispatchEvent(compositionEnd());
    field().dispatchEvent(compositionEnd());
  });
  expect(calls).toEqual([
    ["paste", "bonjour"],
    ["input", "\r"],
  ]);
});

test("pressing Send during a composition supersedes the send waiting for its end", async () => {
  field().value = "bonjour";
  await act(async () => {
    field().dispatchEvent(composingEnter());
  });
  await click(sendButton());
  await act(async () => {
    field().dispatchEvent(compositionEnd());
  });
  expect(calls, "the composition's end sent a second Enter").toEqual([
    ["paste", "bonjour"],
    ["input", "\r"],
  ]);
});

test("a send waiting on the composition never reaches the session the bar switched to", async () => {
  const other: Call[] = [];
  const otherTerm = { modes, paste: (d: string) => other.push(["paste", d]), input: (d: string) => other.push(["input", d]) };
  registerTerminal("s2", otherTerm as never);
  try {
    field().value = "meant for s1";
    await act(async () => {
      field().dispatchEvent(composingEnter());
    });
    await act(async () => {
      root.render(React.createElement(KeyBar, { sessionId: "s2" }));
    });
    await act(async () => {
      field().dispatchEvent(compositionEnd());
    });
    expect(other, "the pending send went to the new session").toEqual([]);
    expect(calls).toEqual([]);
  } finally {
    unregisterTerminal("s2", otherTerm as never);
  }
});

test("focusComposeField reaches the field of the session's key bar, and only while it is mounted", async () => {
  expect(focusComposeField("someone-else")).toBe(false);
  expect(focusComposeField(SESSION)).toBe(true);
  expect(document.activeElement).toBe(field());
  await act(async () => root.unmount());
  expect(focusComposeField(SESSION)).toBe(false);
  root = createRoot(container);
});

test("with two key bars on one session, the focus goes to whichever is still mounted", async () => {
  const mountSecond = async (): Promise<{ root: Root; field: HTMLTextAreaElement; box: HTMLDivElement }> => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    const second = createRoot(box);
    await act(async () => {
      second.render(React.createElement(KeyBar, { sessionId: SESSION }));
    });
    return { root: second, field: box.querySelector<HTMLTextAreaElement>(".keybar-input")!, box };
  };
  const first = field();

  // The later one unmounts first: the earlier one takes the focus back.
  const later = await mountSecond();
  expect(focusComposeField(SESSION)).toBe(true);
  expect(document.activeElement, "the latest key bar should win").toBe(later.field);
  await act(async () => later.root.unmount());
  later.box.remove();
  expect(focusComposeField(SESSION)).toBe(true);
  expect(document.activeElement).toBe(first);

  // The earlier one unmounts first: the later one keeps the focus.
  const again = await mountSecond();
  await act(async () => root.unmount());
  expect(focusComposeField(SESSION)).toBe(true);
  expect(document.activeElement).toBe(again.field);
  await act(async () => again.root.unmount());
  again.box.remove();
  expect(focusComposeField(SESSION)).toBe(false);
  root = createRoot(container);
});

test("without a registered terminal the bar writes to the PTY directly", async () => {
  unregisterTerminal(SESSION, fake as never);
  await press(key("Up arrow"));
  field().value = "x";
  await click(sendButton());
  expect(calls).toEqual([]);
  expect(ptyWrites).toEqual([
    [SESSION, "\x1b[A"],
    [SESSION, "\x1b[200~x\x1b[201~"],
    [SESSION, "\r"],
  ]);
});
