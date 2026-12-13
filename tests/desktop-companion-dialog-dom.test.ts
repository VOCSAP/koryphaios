import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness";
import { mockStore, storeMockStubs } from "./_store-mock";
import { buildCompanionQrV2 } from "../desktop/src/shared/companion-pairing";
import type { CompanionCandidateRef, CompanionCandidateView } from "../desktop/src/shared/companion-pairing";
import type { CompanionDecisionResult, CompanionInfo } from "../desktop/src/shared/types";
import type { CompanionClock } from "../desktop/src/renderer/src/components/CompanionDialog";

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

const qrTexts: string[] = [];
mock.module("qrcode-generator", () => ({
  default: () => ({
    addData: (text: string) => {
      qrTexts.push(text);
    },
    make: () => {},
    createSvgTag: () => '<svg class="fake-qr"></svg>',
  }),
}));

interface FakeDeckState {
  dict: Record<string, string>;
  openCompanion(open: boolean): void;
}

const opens: boolean[] = [];

const fakeUseDeck = create<FakeDeckState>(() => ({
  dict: {
    "companion.compareHint": "group {n}",
    "companion.expiresIn": "{seconds}s",
  },
  openCompanion: (open) => {
    opens.push(open);
  },
}));
mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const { CompanionDialog } = await import("../desktop/src/renderer/src/components/CompanionDialog");

const fingerprint = (prefix: number): string =>
  Array.from({ length: 16 }, (_, i) => (prefix + i).toString(16)).join("");
const FP_A = fingerprint(0xa000);
const FP_B = fingerprint(0xb000);
const T0 = 1_000_000;
const TTL = 120_000;
const PAIRING_VALUE = "p".repeat(43);

const ref = (candidateId: string, fp: string): CompanionCandidateRef => ({
  deckId: "deck-1",
  armEpoch: "epoch-1",
  candidateId,
  clientKeyFingerprint: fp,
});
const view = (r: CompanionCandidateRef, addr: string): CompanionCandidateView => ({
  ref: r,
  addr,
  expiresAtEpochMs: T0 + TTL,
});
const REF_A = ref("cand-a", FP_A);
const REF_B = ref("cand-b", FP_B);

const ORIGIN = "https://192.168.1.5:4000";
const SERVER_FP = "f".repeat(64);
const QR_TEXT = buildCompanionQrV2({
  mode: "companion",
  v: 2,
  deckId: "deck-1",
  armEpoch: "epoch-1",
  endpoints: [{ origin: ORIGIN, serverCertFingerprint: SERVER_FP }],
  token: PAIRING_VALUE,
});

const RUNNING: CompanionInfo = {
  running: true,
  url: ORIGIN,
  lanInterface: "eth0",
  pairingToken: PAIRING_VALUE,
  certFingerprint: SERVER_FP,
  qr: QR_TEXT,
  clients: 0,
};

let info: CompanionInfo;
let candidates: CompanionCandidateView[];
let confirmResult: CompanionDecisionResult;
let rejectResult: CompanionDecisionResult;
let confirms: CompanionCandidateRef[];
let rejects: CompanionCandidateRef[];
let changed: Set<(i: CompanionInfo) => void>;
let drawQueue: number[];
let drawCalls: number[];
let nowMs: number;
let timers: { at: number; fn: () => void; live: boolean }[];

const clock: CompanionClock = {
  now: () => nowMs,
  setTimer: (fn, ms) => {
    const timer = { at: nowMs + ms, fn, live: true };
    timers.push(timer);
    return () => {
      timer.live = false;
    };
  },
};

const drawGroup = (groups: number): number => {
  drawCalls.push(groups);
  return drawQueue.shift() ?? 0;
};

function installApi(): void {
  (window as unknown as { api: unknown }).api = {
    companionStatus: async () => info,
    companionDevices: async () => [],
    // A structured-clone copy, as an IPC round trip returns.
    companionCandidates: async () => JSON.parse(JSON.stringify(candidates)) as CompanionCandidateView[],
    companionConfirm: async (r: CompanionCandidateRef) => {
      confirms.push(r);
      return confirmResult;
    },
    companionReject: async (r: CompanionCandidateRef) => {
      rejects.push(r);
      return rejectResult;
    },
    companionStart: async () => info,
    companionStop: async () => info,
    companionRevoke: async () => true,
    companionRevokeAll: async () => 0,
    onCompanionChanged: (cb: (i: CompanionInfo) => void) => {
      changed.add(cb);
      return () => changed.delete(cb);
    },
    onCompanionDeviceConnected: () => () => {},
    reportError: () => {},
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  info = RUNNING;
  candidates = [view(REF_A, "192.168.1.20")];
  confirmResult = { ok: true };
  rejectResult = { ok: true };
  confirms = [];
  rejects = [];
  changed = new Set();
  drawQueue = [];
  drawCalls = [];
  nowMs = T0;
  timers = [];
  qrTexts.length = 0;
  opens.length = 0;
  installApi();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

async function mount(): Promise<void> {
  await act(async () => {
    root.render(React.createElement(CompanionDialog, { clock, drawGroup }));
  });
  await act(async () => {});
}

async function fireChanged(): Promise<void> {
  await act(async () => {
    for (const cb of changed) cb(info);
  });
  await act(async () => {});
}

async function advance(ms: number): Promise<void> {
  nowMs += ms;
  for (let round = 0; round < 50; round += 1) {
    const due = timers.filter((t) => t.live && t.at <= nowMs);
    if (due.length === 0) return;
    await act(async () => {
      for (const t of due) {
        t.live = false;
        t.fn();
      }
    });
    await act(async () => {});
  }
  throw new Error("timers kept rescheduling inside the advanced window");
}

function rows(): HTMLLIElement[] {
  return [...container.querySelectorAll<HTMLLIElement>(".companion-candidate")];
}

function rowButton(row: HTMLElement, label: string): HTMLButtonElement {
  const found = [...row.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  expect(found, `the candidate row must carry a "${label}" button`).toBeDefined();
  return found!;
}

function input(row: HTMLElement): HTMLInputElement {
  const el = row.querySelector<HTMLInputElement>(".companion-compare-input");
  expect(el, "the candidate row must carry the comparison input").not.toBeNull();
  return el!;
}

async function type(row: HTMLElement, value: string): Promise<void> {
  await act(async () => {
    const el = input(row);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
  });
  await act(async () => {});
}

async function key(init: KeyboardEventInit): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
}

function target(row: HTMLElement): { index: number; text: string } {
  const groups = [...row.querySelectorAll(".companion-fp-group")];
  const index = groups.findIndex((g) => g.classList.contains("is-target"));
  expect(groups.filter((g) => g.classList.contains("is-target")), "exactly one group is highlighted").toHaveLength(1);
  return { index, text: groups[index]!.textContent ?? "" };
}

test("the QR encodes the full v2 text and neither its token nor its JSON reaches the DOM", async () => {
  expect(QR_TEXT, "the fixture must carry the secret it claims to hide").toContain(PAIRING_VALUE);
  await mount();
  expect(qrTexts.at(-1)).toBe(QR_TEXT);
  for (const shown of [container.innerHTML, container.textContent ?? ""]) {
    expect(shown).not.toContain(PAIRING_VALUE);
    expect(shown).not.toContain('"mode":"companion"');
    expect(shown).not.toContain("#t=");
  }
});

test("an accented project name is handed to the QR library as UTF-8 bytes", async () => {
  const text = buildCompanionQrV2({
    mode: "companion",
    v: 2,
    deckId: "deck-1",
    armEpoch: "epoch-1",
    endpoints: [{ origin: ORIGIN, serverCertFingerprint: SERVER_FP }],
    token: PAIRING_VALUE,
    label: { project: "Été 中", host: "poste" },
  });
  info = { ...RUNNING, qr: text };
  await mount();
  // The library keeps one byte per character.
  expect(Array.from(qrTexts.at(-1)!, (c) => c.charCodeAt(0))).toEqual([...new TextEncoder().encode(text)]);
});

test("without an injected draw, the group comes from crypto.getRandomValues", async () => {
  const realGetRandomValues = crypto.getRandomValues;
  const requested: string[] = [];
  crypto.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
    requested.push(`${array?.constructor.name}:${(array as unknown as Uint32Array).length}`);
    (array as unknown as Uint32Array)[0] = 0xfffffff6;
    return array;
  }) as typeof crypto.getRandomValues;
  try {
    await act(async () => {
      root.render(React.createElement(CompanionDialog, { clock }));
    });
    await act(async () => {});
    expect(requested).toEqual(["Uint32Array:1"]);
    expect(target(rows()[0]!)).toEqual({ index: 6, text: "a006" });
  } finally {
    crypto.getRandomValues = realGetRandomValues;
  }
});

test("the dialog focuses its close button, keeps Tab inside, and closes on Escape", async () => {
  await mount();
  const modal = container.querySelector<HTMLElement>(".companion-modal")!;
  const close = [...modal.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === "common.close"
  );
  expect(document.activeElement === close, "the close button holds the initial focus").toBe(true);

  const ring = [...modal.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")];
  const first = ring[0]!;
  const last = ring[ring.length - 1]!;
  expect(first === last, "the ring needs two ends to wrap").toBe(false);

  last.focus();
  const forward = await key({ key: "Tab" });
  expect(document.activeElement === first, "Tab on the last item wraps to the first").toBe(true);
  expect(forward.defaultPrevented, "the wrap replaces the browser's own Tab move").toBe(true);
  const backward = await key({ key: "Tab", shiftKey: true });
  expect(document.activeElement === last, "Shift+Tab on the first item wraps to the last").toBe(true);
  expect(backward.defaultPrevented).toBe(true);

  expect(opens).toEqual([]);
  await key({ key: "Escape" });
  expect(opens).toEqual([false]);
});

test("Escape aimed at another dialog leaves Companion open", async () => {
  await mount();
  const outside = document.createElement("button");
  const heardByOutside: string[] = [];
  outside.addEventListener("keydown", (e) => {
    heardByOutside.push(e.key);
  });
  document.body.appendChild(outside);
  try {
    outside.focus();
    expect(document.activeElement === outside).toBe(true);
    await key({ key: "Escape" });
    expect(opens).toEqual([]);
    expect(heardByOutside, "the other dialog's own handler still receives its Escape").toEqual(["Escape"]);
  } finally {
    outside.remove();
  }
});

test("an Escape that closes Companion does not reach a listener outside it", async () => {
  await mount();
  const heardOutside: string[] = [];
  const outer = (e: KeyboardEvent): void => {
    heardOutside.push(e.key);
  };
  window.addEventListener("keydown", outer);
  try {
    await key({ key: "Escape" });
    expect(opens).toEqual([false]);
    expect(heardOutside).toEqual([]);
  } finally {
    window.removeEventListener("keydown", outer);
  }
});

test("the disabled input of an expired row never enters the Tab ring", async () => {
  let releaseStop: (i: CompanionInfo) => void = () => {};
  await mount();
  (window as unknown as { api: { companionStop: () => Promise<CompanionInfo> } }).api.companionStop = () =>
    new Promise<CompanionInfo>((resolve) => {
      releaseStop = resolve;
    });
  await advance(TTL);
  const row = rows()[0]!;
  expect(row.classList.contains("is-expired")).toBe(true);
  expect(input(row).disabled).toBe(true);

  const stop = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "companion.stop")!;
  await click(stop);
  expect(stop.disabled, "Stop is busy, so only the close button is left to focus").toBe(true);

  const modal = container.querySelector<HTMLElement>(".companion-modal")!;
  const close = [...modal.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === "common.close"
  )!;
  close.focus();
  const tab = await key({ key: "Tab" });
  expect(tab.defaultPrevented, "the close button is the whole ring, so Tab wraps onto it").toBe(true);
  expect(document.activeElement === close).toBe(true);

  await act(async () => {
    releaseStop(RUNNING);
  });
});

test("Confirm stays disabled until the highlighted group is typed, and a wrong group never confirms", async () => {
  drawQueue = [5];
  await mount();
  const [row] = rows();
  const confirm = rowButton(row!, "companion.confirm");
  expect(confirm.disabled).toBe(true);

  await type(row!, "a004");
  expect(confirm.disabled, "a neighbouring group is not the drawn one").toBe(true);
  await click(confirm);
  expect(confirms).toEqual([]);

  await type(row!, "a005");
  expect(confirm.disabled).toBe(false);
  await click(confirm);
  expect(confirms).toEqual([REF_A]);
});

test("each candidate highlights the group drawn for it, and its hint names that group", async () => {
  drawQueue = [3, 12];
  candidates = [view(REF_A, "192.168.1.20"), view(REF_B, "192.168.1.21")];
  await mount();
  const [rowA, rowB] = rows();
  expect(drawCalls).toEqual([16, 16]);
  expect(target(rowA!)).toEqual({ index: 3, text: "a003" });
  expect(target(rowB!)).toEqual({ index: 12, text: "b00c" });
  expect(rowA!.querySelector(".companion-compare-hint")?.textContent).toBe("group 4");
  expect(rowB!.querySelector(".companion-compare-hint")?.textContent).toBe("group 13");

  await type(rowA!, "a000");
  expect(rowButton(rowA!, "companion.confirm").disabled, "group 1 is not the drawn group").toBe(true);
  await type(rowA!, "b00c");
  expect(rowButton(rowA!, "companion.confirm").disabled, "the other row's group does not unlock this one").toBe(true);
  await type(rowA!, "a003");
  expect(rowButton(rowA!, "companion.confirm").disabled).toBe(false);
});

test("the typed group ignores case and whitespace, and nothing else", async () => {
  drawQueue = [5];
  await mount();
  const [row] = rows();
  const confirm = rowButton(row!, "companion.confirm");
  for (const accepted of ["A005", " a0 05 ", "a\t0\n05"]) {
    await type(row!, accepted);
    expect(confirm.disabled, `"${accepted}" must unlock Confirm`).toBe(false);
  }
  for (const refused of ["a00", "a0055", "a-005", "0a05"]) {
    await type(row!, refused);
    expect(confirm.disabled, `"${refused}" must not unlock Confirm`).toBe(true);
  }
});

test("Confirm sends exactly the ref of the row clicked, never the first row's", async () => {
  drawQueue = [0, 7];
  candidates = [view(REF_A, "192.168.1.20"), view(REF_B, "192.168.1.21")];
  await mount();
  const [, rowB] = rows();
  await type(rowB!, "b007");
  candidates = [];
  await click(rowButton(rowB!, "companion.confirm"));
  expect(confirms).toEqual([REF_B]);
  expect(rejects).toEqual([]);
  expect(rows(), "a successful confirmation refetches the candidates").toHaveLength(0);
});

test("the same candidateId under a new arming is a new row: typed group cleared, group drawn again", async () => {
  drawQueue = [2, 9];
  await mount();
  await type(rows()[0]!, "a002");
  candidates = [view({ ...REF_A, armEpoch: "epoch-2" }, "192.168.1.20")];
  await fireChanged();
  const [row] = rows();
  expect(drawCalls).toHaveLength(2);
  expect(input(row!).value).toBe("");
  expect(target(row!)).toEqual({ index: 9, text: "a009" });
});

test("a candidate replaced at the same position resets the typed group and draws again", async () => {
  drawQueue = [2, 9];
  await mount();
  await type(rows()[0]!, "a002");
  expect(rowButton(rows()[0]!, "companion.confirm").disabled).toBe(false);

  candidates = [view(ref("cand-a2", FP_B), "192.168.1.20")];
  await fireChanged();
  const [row] = rows();
  expect(drawCalls).toHaveLength(2);
  expect(input(row!).value).toBe("");
  expect(target(row!)).toEqual({ index: 9, text: "b009" });
  expect(rowButton(row!, "companion.confirm").disabled).toBe(true);
});

test("a change event with the same candidates keeps what the operator typed", async () => {
  drawQueue = [2];
  await mount();
  await type(rows()[0]!, "a002");
  await fireChanged();
  expect(drawCalls).toHaveLength(1);
  expect(input(rows()[0]!).value).toBe("a002");
  expect(rowButton(rows()[0]!, "companion.confirm").disabled).toBe(false);
});

test("Reject sends the row's ref, never confirms, and the row leaves after the refetch", async () => {
  await mount();
  candidates = [];
  await click(rowButton(rows()[0]!, "companion.reject"));
  expect(rejects).toEqual([REF_A]);
  expect(confirms).toEqual([]);
  expect(rows()).toHaveLength(0);
});

test("a refused decision is shown in its row, and locked disables both buttons", async () => {
  drawQueue = [1];
  await mount();
  const [row] = rows();
  confirmResult = { ok: false, reason: "expired" };
  await type(row!, "a001");
  await click(rowButton(row!, "companion.confirm"));
  expect(row!.querySelector(".companion-candidate-refusal")?.textContent).toBe("companion.refusal.expired");

  confirmResult = { ok: false, reason: "locked" };
  await click(rowButton(row!, "companion.confirm"));
  expect(row!.querySelector(".companion-candidate-refusal")?.textContent).toBe("companion.refusal.locked");
  expect(rowButton(row!, "companion.confirm").disabled).toBe(true);
  expect(rowButton(row!, "companion.reject").disabled).toBe(true);
});

test("at its expiry the row is marked expired and Confirm is disabled", async () => {
  drawQueue = [4];
  await mount();
  const [row] = rows();
  expect(row!.querySelector(".companion-candidate-expiry")?.textContent).toBe("120s");
  await type(row!, "a004");
  expect(rowButton(row!, "companion.confirm").disabled).toBe(false);

  await advance(TTL - 1000);
  expect(rows()[0]!.querySelector(".companion-candidate-expiry")?.textContent).toBe("1s");
  expect(rowButton(rows()[0]!, "companion.confirm").disabled).toBe(false);

  await advance(1000);
  const [expired] = rows();
  expect(expired!.classList.contains("is-expired")).toBe(true);
  expect(expired!.querySelector(".companion-candidate-expiry")?.textContent).toBe("companion.expired");
  expect(rowButton(expired!, "companion.confirm").disabled).toBe(true);

  candidates = [];
  await advance(1000);
  expect(rows(), "an expired row is refetched away").toHaveLength(0);
});
