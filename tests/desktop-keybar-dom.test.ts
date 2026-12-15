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
const { registerTerminal, unregisterTerminal, isWholeGrid, setWholeGrid } = await import(
  "../desktop/src/renderer/src/terminal-registry.ts"
);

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

const ESC = String.fromCharCode(0x1b);
const CR = String.fromCharCode(0x0d);
const LF = String.fromCharCode(0x0a);
const bracketed = (body: string): string => `${ESC}[200~${body}${ESC}[201~`;

async function type(value: string): Promise<void> {
  await act(async () => {
    field().value = value;
    field().dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
}

test("Send writes a multi-line text to the PTY as one bracketed paste and one Enter, whatever xterm knows of the paste mode", async () => {
  await type(`fix the bar${LF}then report${CR}${LF}done${LF}${LF}`);
  await click(sendButton());
  expect(ptyWrites).toEqual([
    [SESSION, bracketed(`fix the bar${CR}then report${CR}done`)],
    [SESSION, CR],
  ]);
  expect(calls, "xterm's paste brackets only when its own copy of the paste mode is on").toEqual([]);
  expect(field().value).toBe("");
});

test("Send on an empty or blank field sends Enter alone, to answer a prompt", async () => {
  await click(sendButton());
  await type(`  ${LF} `);
  await click(sendButton());
  expect(ptyWrites).toEqual([
    [SESSION, CR],
    [SESSION, CR],
  ]);
  expect(calls).toEqual([]);
});

test("the send button reads Enter on a blank field and Send once the field holds text", async () => {
  const enterLabel = EN["mobile.composeEnter"] ?? "missing en key";
  const sendLabel = EN["mobile.composeSend"] ?? "missing en key";
  expect(sendButton().getAttribute("aria-label")).toBe(enterLabel);
  expect(sendButton().classList.contains("keybar-send-enter")).toBe(true);
  await type("ls");
  expect(sendButton().getAttribute("aria-label")).toBe(sendLabel);
  expect(sendButton().classList.contains("keybar-send-enter")).toBe(false);
  await click(sendButton());
  expect(sendButton().getAttribute("aria-label"), "an emptied field reads Enter again").toBe(enterLabel);
});

test("a line break from the keyboard stays in the field and sends nothing, composing or not", async () => {
  await type("ls");
  for (const isComposing of [false, true]) {
    for (const inputType of ["insertLineBreak", "insertParagraph"]) {
      const enter = new InputEvent("beforeinput", { inputType, isComposing, bubbles: true, cancelable: true });
      await act(async () => {
        field().dispatchEvent(enter);
        field().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      expect(enter.defaultPrevented, `${inputType} composing=${isComposing}`).toBe(false);
    }
  }
  expect(ptyWrites).toEqual([]);
  expect(calls).toEqual([]);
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

test("arrow keys show a deck glyph, never a Unicode arrow character", async () => {
  const c = String.fromCharCode;
  const arrowBlocks = new RegExp(`[${c(0x2190)}-${c(0x21ff)}${c(0x2b00)}-${c(0x2bff)}]`);
  for (const label of ["Up arrow", "Down arrow", "Left arrow", "Right arrow"]) {
    expect(key(label).querySelector("svg.glyph"), label).not.toBeNull();
    expect(key(label).textContent ?? "", label).not.toMatch(arrowBlocks);
  }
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

const clipboardHolds = (text: string): void => {
  Object.defineProperty(navigator, "clipboard", { value: { readText: async () => text }, configurable: true });
};

test("Paste writes a multi-line clipboard to the PTY as one bracketed paste, without pressing Enter", async () => {
  clipboardHolds(`git status${CR}${LF}git log${LF}`);
  await press(key("Paste"));
  await until(() => ptyWrites.length > 0, "the clipboard text reaches the PTY");
  expect(ptyWrites).toEqual([[SESSION, bracketed(`git status${CR}git log`)]]);
  expect(calls, "xterm's paste brackets only when its own copy of the paste mode is on").toEqual([]);
});

test("Paste of an empty or blank clipboard sends nothing", async () => {
  let reads = 0;
  for (const text of ["", ` ${LF}${LF} `]) {
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: async () => (reads++, text) },
      configurable: true,
    });
    await press(key("Paste"));
  }
  await until(() => reads === 2, "both clipboard reads settle");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  expect(ptyWrites).toEqual([]);
  expect(calls).toEqual([]);
  expect(reports).toEqual([]);
});

test("no ESC typed or pasted can close the bracketed paste before the bar's own end", async () => {
  const hostile = `safe${ESC}[201~${CR}hostile`;
  await type(hostile);
  await click(sendButton());
  clipboardHolds(hostile);
  await press(key("Paste"));
  await until(() => ptyWrites.length === 3, "the field and the clipboard both reach the PTY");
  const blocks = [ptyWrites[0]![1], ptyWrites[2]![1]];
  for (const [i, block] of blocks.entries()) {
    const which = i === 0 ? "field" : "clipboard";
    expect(block, which).toBe(bracketed(`safe^[[201~${CR}hostile`));
    expect(block.split(`${ESC}[201~`).length - 1, `${which}: only the bar's paste end`).toBe(1);
    expect(block.split(ESC).length - 1, `${which}: only the bar's two bracket ESCs`).toBe(2);
  }
});

test("no disallowed control character typed or pasted reaches the PTY raw, the 8-bit CSI included", async () => {
  const c = String.fromCharCode;
  const hostile = `safe${c(0x9b)}201~${CR}hostile${c(0x04)}${c(0x08)}${c(0x00)}${c(0x7f)}\tend`;
  await type(hostile);
  await click(sendButton());
  clipboardHolds(hostile);
  await press(key("Paste"));
  await until(() => ptyWrites.length === 3, "the field and the clipboard both reach the PTY");
  const raw = new RegExp(`[${c(0x00)}-${c(0x08)}${c(0x0a)}-${c(0x0c)}${c(0x0e)}-${c(0x1f)}${c(0x7f)}-${c(0x9f)}]`);
  for (const [which, block] of [["field", ptyWrites[0]![1]], ["clipboard", ptyWrites[2]![1]]] as const) {
    expect(block, which).toBe(bracketed(`safe<U+009B>201~${CR}hostile^D^H^@^?\tend`));
    const inside = block.slice(`${ESC}[200~`.length, -`${ESC}[201~`.length);
    expect(inside.match(raw)?.[0].charCodeAt(0), `${which}: a raw control inside the paste`).toBeUndefined();
  }
});

test("a clipboard read settling between the commit of a session switch and its passive effects writes nowhere", async () => {
  let settle: (text: string) => void = () => {};
  Object.defineProperty(navigator, "clipboard", {
    value: { readText: () => new Promise<string>((resolve) => (settle = resolve)) },
    configurable: true,
  });
  await press(key("Paste"));
  // Settled from a sibling's layout effect: its continuation runs as a
  // microtask after the commit, before React flushes passive effects.
  let fired = false;
  function SettleOnCommit({ id }: { id: string }): null {
    React.useLayoutEffect(() => {
      if (id !== "s2") return;
      fired = true;
      settle("meant for s1");
    }, [id]);
    return null;
  }
  const tree = (id: string) =>
    React.createElement(React.Fragment, null,
      React.createElement(KeyBar, { sessionId: id }),
      React.createElement(SettleOnCommit, { id }));
  await act(async () => {
    root.render(tree(SESSION));
  });
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    root.render(tree("s2"));
    const deadline = Date.now() + 1000;
    while (!fired && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    actEnv.IS_REACT_ACT_ENVIRONMENT = previous;
    expect(actEnv.IS_REACT_ACT_ENVIRONMENT, "restored after the out-of-act commit").toBe(previous);
  }
  expect(fired, "the switch was committed").toBe(true);
  expect(ptyWrites).toEqual([]);
});

test("a clipboard read that settles after the bar left its session writes nowhere", async () => {
  let reads = 0;
  let settle: (text: string) => void = () => {};
  Object.defineProperty(navigator, "clipboard", {
    value: { readText: () => (reads++, new Promise<string>((resolve) => (settle = resolve))) },
    configurable: true,
  });
  const settleNow = async (text: string): Promise<void> => {
    await act(async () => {
      settle(text);
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  };

  await press(key("Paste"));
  await act(async () => {
    root.render(React.createElement(KeyBar, { sessionId: "s2" }));
  });
  await settleNow("meant for s1");
  expect(ptyWrites, "switched to s2 while reading").toEqual([]);

  await press(key("Paste"));
  await act(async () => root.unmount());
  await settleNow("meant for s2");
  expect(ptyWrites, "unmounted while reading").toEqual([]);
  expect(reads, "both reads were really started").toBe(2);
  root = createRoot(container);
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

const wholeGridLabel = EN["mobile.wholeGrid"] ?? "missing en key";
const wholeGridKey = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${wholeGridLabel}"]`);

async function asViewer(remote: boolean): Promise<void> {
  await act(async () => {
    fakeUseDeck.setState({ remote } as never);
  });
}

test("the whole-grid key shows on a companion viewer only, ahead of the compose field", async () => {
  try {
    expect(wholeGridKey(), "a local terminal resizes its PTY, it has no grid to fit").toBeNull();
    await asViewer(true);
    expect(wholeGridKey()).not.toBeNull();
    expect(wholeGridKey()!.nextElementSibling, "the key leads the compose row").toBe(field());
    expect(wholeGridKey()!.querySelector("svg.glyph")).not.toBeNull();
  } finally {
    await asViewer(false);
  }
});

test("the whole-grid key toggles the session's mode and shows it pressed", async () => {
  try {
    await asViewer(true);
    expect(wholeGridKey()!.getAttribute("aria-pressed")).toBe("false");
    await click(wholeGridKey()!);
    expect(isWholeGrid(SESSION)).toBe(true);
    expect(wholeGridKey()!.getAttribute("aria-pressed")).toBe("true");
    expect(wholeGridKey()!.classList.contains("is-active")).toBe(true);
    await click(wholeGridKey()!);
    expect(isWholeGrid(SESSION)).toBe(false);
    expect(wholeGridKey()!.getAttribute("aria-pressed")).toBe("false");
    expect(wholeGridKey()!.classList.contains("is-active")).toBe(false);
    expect(ptyWrites, "the toggle is a view change, nothing reaches the PTY").toEqual([]);
  } finally {
    setWholeGrid(SESSION, false);
    await asViewer(false);
  }
});

test("leaving the session or the bar turns the whole grid off", async () => {
  try {
    await asViewer(true);
    await click(wholeGridKey()!);
    await act(async () => {
      root.render(React.createElement(KeyBar, { sessionId: "s2" }));
    });
    expect(isWholeGrid(SESSION), "the bar switched to s2").toBe(false);
    expect(wholeGridKey()!.getAttribute("aria-pressed")).toBe("false");
    await click(wholeGridKey()!);
    expect(isWholeGrid("s2")).toBe(true);
    await act(async () => root.unmount());
    expect(isWholeGrid("s2"), "the bar unmounted").toBe(false);
    root = createRoot(container);
  } finally {
    setWholeGrid(SESSION, false);
    setWholeGrid("s2", false);
    await asViewer(false);
  }
});
