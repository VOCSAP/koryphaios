import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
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
    "companion.compareHint": "compare",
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
// The device codes of (FP_A, cand-a), (FP_B, cand-b) and (FP_B, cand-a2).
const CODE_A = "091543";
const CODE_B = "328184";
const CODE_A2 = "979857";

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
let reported: string[];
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
    reportError: (_scope: string, message: string) => {
      reported.push(message);
    },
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
  reported = [];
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
    root.render(React.createElement(CompanionDialog, { clock }));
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

/**
 * Types `code` and waits for the row to accept it. The digest resolves off the
 * microtask queue, so a refusal asserted before this would prove nothing.
 */
async function unlock(row: HTMLElement, code: string): Promise<void> {
  await type(row, code);
  const confirm = rowButton(row, "companion.confirm");
  for (let round = 0; round < 200 && confirm.disabled; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  expect(confirm.disabled, `the number ${code} must unlock Confirm`).toBe(false);
}

/** Holds the next `count` digests back until [release] lets them through. */
function holdDigests(count: number): { release(): Promise<void>; restore(): void } {
  const real = crypto.subtle.digest.bind(crypto.subtle);
  const held: (() => Promise<void>)[] = [];
  const spy = spyOn(crypto.subtle, "digest");
  for (let i = 0; i < count; i += 1) {
    spy.mockImplementationOnce(((algorithm: "SHA-256", data: Uint8Array<ArrayBuffer>) =>
      new Promise<ArrayBuffer>((resolve) => {
        held.push(async () => resolve(await real(algorithm, data)));
      })) as typeof crypto.subtle.digest);
  }
  return {
    release: async () => {
      expect(held, "every held digest was asked for").toHaveLength(count);
      await act(async () => {
        for (const let_through of held) await let_through();
      });
      await act(async () => {});
    },
    restore: () => spy.mockRestore(),
  };
}

/**
 * The page's text and its attribute values joined in DOM order, reduced to their
 * digits: the runs that hold `code`. Joined, so a code split across attributes or
 * elements still reads; data-* and aria-* are also joined alone, so a native
 * number such as maxlength cannot break the run.
 */
function digitRunsHolding(code: string): string[] {
  const attributes = [...document.body.querySelectorAll("*")].flatMap((el) => [...el.attributes]);
  const added = attributes.filter((a) => a.name.startsWith("data-") || a.name.startsWith("aria-"));
  return [document.body.textContent ?? "", ...[attributes, added].map((list) => list.map((a) => a.value).join(""))]
    .map((shown) => shown.replace(/\D/g, ""))
    .filter((digits) => digits.includes(code));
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

test("Confirm stays disabled until the number of that phone is typed, and a wrong number never confirms", async () => {
  await mount();
  const [row] = rows();
  const confirm = rowButton(row!, "companion.confirm");
  expect(confirm.disabled).toBe(true);
  await unlock(row!, CODE_A);

  await type(row!, "091544");
  expect(confirm.disabled, "a number off by one is not the phone's").toBe(true);
  await click(confirm);
  expect(confirms).toEqual([]);

  await type(row!, CODE_A);
  await click(confirm);
  expect(confirms).toEqual([REF_A]);
});

test("the number shown by another phone does not unlock a row", async () => {
  candidates = [view(REF_A, "192.168.1.20"), view(REF_B, "192.168.1.21")];
  await mount();
  const [rowA, rowB] = rows();
  await unlock(rowA!, CODE_A);
  await unlock(rowB!, CODE_B);

  await type(rowA!, CODE_B);
  expect(rowButton(rowA!, "companion.confirm").disabled).toBe(true);
  await type(rowB!, CODE_A);
  expect(rowButton(rowB!, "companion.confirm").disabled).toBe(true);
});

test("each row shows the sixteen groups of its key, none singled out, and never the number", async () => {
  candidates = [view(REF_A, "192.168.1.20"), view(REF_B, "192.168.1.21")];
  const digests = holdDigests(2);
  try {
    await mount();
    // Nothing else on screen spells either number, so a later hit is the number itself.
    for (const code of [CODE_A, CODE_B]) expect(digitRunsHolding(code)).toEqual([]);
    await digests.release();
  } finally {
    digests.restore();
  }
  const [rowA, rowB] = rows();
  await unlock(rowA!, CODE_A);
  await unlock(rowB!, CODE_B);
  await type(rowA!, "");
  await type(rowB!, "");

  for (const [row, fp] of [[rowA!, FP_A], [rowB!, FP_B]] as const) {
    const groups = [...row.querySelectorAll(".companion-fp-group")];
    expect(groups.map((g) => g.textContent)).toEqual(fp.match(/.{4}/g)!);
    expect(new Set(groups.map((g) => g.getAttribute("class"))).size).toBe(1);
  }
  for (const code of [CODE_A, CODE_B]) {
    expect(digitRunsHolding(code), `the number ${code} must be nowhere in the dialog`).toEqual([]);
  }
});

test("a number computed for a replaced candidate never unlocks its successor", async () => {
  const digests = holdDigests(1);
  try {
    await mount();
    candidates = [view(ref("cand-a2", FP_B), "192.168.1.20")];
    await fireChanged();
    await unlock(rows()[0]!, CODE_A2);

    await digests.release();
    await type(rows()[0]!, CODE_A);
    expect(rowButton(rows()[0]!, "companion.confirm").disabled).toBe(true);
    await type(rows()[0]!, CODE_A2);
    expect(rowButton(rows()[0]!, "companion.confirm").disabled).toBe(false);
  } finally {
    digests.restore();
  }
});

test("the typed number ignores whitespace, and nothing else", async () => {
  await mount();
  const [row] = rows();
  const confirm = rowButton(row!, "companion.confirm");
  await unlock(row!, CODE_A);
  for (const accepted of ["091 543", " 09 15 43 ", "091\t5\n43"]) {
    await type(row!, accepted);
    expect(confirm.disabled, `"${accepted}" must unlock Confirm`).toBe(false);
  }
  for (const refused of ["09154", "0915430", "091-543", "91543"]) {
    await type(row!, refused);
    expect(confirm.disabled, `"${refused}" must not unlock Confirm`).toBe(true);
  }
});

test("a number that cannot be computed leaves Confirm disabled and is reported", async () => {
  const digest = spyOn(crypto.subtle, "digest").mockImplementation((() =>
    Promise.reject(new Error("no digest"))) as typeof crypto.subtle.digest);
  try {
    await mount();
    const [row] = rows();
    for (const typed of ["", CODE_A]) {
      await type(row!, typed);
      expect(rowButton(row!, "companion.confirm").disabled).toBe(true);
    }
    expect(reported).toEqual(["device code failed: no digest"]);
  } finally {
    digest.mockRestore();
  }
});

test("Confirm sends exactly the ref of the row clicked, never the first row's", async () => {
  candidates = [view(REF_A, "192.168.1.20"), view(REF_B, "192.168.1.21")];
  await mount();
  const [, rowB] = rows();
  await unlock(rowB!, CODE_B);
  candidates = [];
  await click(rowButton(rowB!, "companion.confirm"));
  expect(confirms).toEqual([REF_B]);
  expect(rejects).toEqual([]);
  expect(rows(), "a successful confirmation refetches the candidates").toHaveLength(0);
});

test("the same candidateId under a new arming is a new row: the typed number is cleared", async () => {
  await mount();
  await unlock(rows()[0]!, CODE_A);
  candidates = [view({ ...REF_A, armEpoch: "epoch-2" }, "192.168.1.20")];
  await fireChanged();
  const [row] = rows();
  expect(input(row!).value).toBe("");
  expect(rowButton(row!, "companion.confirm").disabled).toBe(true);
});

test("a candidate replaced at the same position gets its own number", async () => {
  await mount();
  await unlock(rows()[0]!, CODE_A);

  candidates = [view(ref("cand-a2", FP_B), "192.168.1.20")];
  await fireChanged();
  const [row] = rows();
  expect(input(row!).value).toBe("");
  await unlock(row!, CODE_A2);
  await type(row!, CODE_A);
  expect(rowButton(row!, "companion.confirm").disabled).toBe(true);
});

test("a change event with the same candidates keeps what the operator typed", async () => {
  await mount();
  await unlock(rows()[0]!, CODE_A);
  await fireChanged();
  expect(input(rows()[0]!).value).toBe(CODE_A);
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
  await mount();
  const [row] = rows();
  confirmResult = { ok: false, reason: "expired" };
  await unlock(row!, CODE_A);
  await click(rowButton(row!, "companion.confirm"));
  expect(row!.querySelector(".companion-candidate-refusal")?.textContent).toBe("companion.refusal.expired");

  confirmResult = { ok: false, reason: "locked" };
  await click(rowButton(row!, "companion.confirm"));
  expect(row!.querySelector(".companion-candidate-refusal")?.textContent).toBe("companion.refusal.locked");
  expect(rowButton(row!, "companion.confirm").disabled).toBe(true);
  expect(rowButton(row!, "companion.reject").disabled).toBe(true);
});

test("at its expiry the row is marked expired and Confirm is disabled", async () => {
  await mount();
  const [row] = rows();
  expect(row!.querySelector(".companion-candidate-expiry")?.textContent).toBe("120s");
  await unlock(row!, CODE_A);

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
