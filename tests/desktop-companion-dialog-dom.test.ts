import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness";
import { mockStore, storeMockStubs } from "./_store-mock";
import { buildCompanionQrV2 } from "../desktop/src/shared/companion-pairing";
import type { CompanionCandidateRef, CompanionCandidateView } from "../desktop/src/shared/companion-pairing";
import type {
  CompanionDecisionResult,
  CompanionInfo,
  CompanionInterface,
  CompanionSelection,
} from "../desktop/src/shared/types";
import type { CompanionClock } from "../desktop/src/renderer/src/components/CompanionDialog";

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

const qrTexts: string[] = [];
const qrLevels: string[] = [];
const svgOptions: { cellSize: number; margin: number }[] = [];
mock.module("qrcode-generator", () => ({
  default: (_type: number, level: string) => {
    qrLevels.push(level);
    return {
      addData: (text: string) => {
        qrTexts.push(text);
      },
      make: () => {},
      createSvgTag: (opts: { cellSize: number; margin: number }) => {
        svgOptions.push(opts);
        return '<svg class="fake-qr"></svg>';
      },
    };
  },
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
  endpoints: [{ role: "lan", iface: "eth0", url: ORIGIN, state: "listening" }],
  pairingToken: PAIRING_VALUE,
  certFingerprint: SERVER_FP,
  qr: QR_TEXT,
  clients: 0,
};

const STOPPED: CompanionInfo = {
  running: false,
  url: null,
  lanInterface: null,
  endpoints: [],
  pairingToken: null,
  certFingerprint: SERVER_FP,
  qr: null,
  clients: 0,
};

const ETH: CompanionInterface = { iface: "eth0", address: "192.168.1.5", isDefault: true };
const WLAN: CompanionInterface = { iface: "wlan0", address: "192.168.1.9", isDefault: false };
const TAILNET: CompanionInterface = { iface: "tailscale0", address: "100.101.1.2", isDefault: false };
const pair = (i: CompanionInterface): { iface: string; address: string } => ({ iface: i.iface, address: i.address });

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
let interfaces: () => Promise<CompanionInterface[]>;
// Each call's argument, `undefined` included: "sent no selection" must stay visible.
let starts: (CompanionSelection | undefined)[];
let startOutcome: () => Promise<CompanionInfo>;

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
    companionStart: async (selection?: CompanionSelection) => {
      starts.push(selection);
      return startOutcome();
    },
    companionInterfaces: () => interfaces(),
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
  interfaces = async () => [ETH, WLAN, TAILNET];
  starts = [];
  startOutcome = async () => info;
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

// ----- interface selection and listener status -----

function fields(): HTMLSelectElement[] {
  return [...container.querySelectorAll<HTMLSelectElement>(".companion-setup select")];
}

const valueOf = (i: CompanionInterface): string => JSON.stringify([i.iface, i.address]);

async function pick(select: HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function startButton(): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "companion.start"
  );
  expect(found, "the stopped dialog carries Start").toBeDefined();
  return found!;
}

async function mountStopped(): Promise<void> {
  info = STOPPED;
  candidates = [];
  await mount();
}

test("LAN is prefilled with the default pair and VPN with the lone CGNAT pair", async () => {
  await mountStopped();
  const [lan, vpn] = fields();
  expect(lan!.value).toBe(valueOf(ETH));
  expect(vpn!.value).toBe(valueOf(TAILNET));
});

test("two CGNAT pairs leave the VPN at None rather than guessing", async () => {
  const other = { iface: "wg0", address: "100.70.0.3", isDefault: false };
  interfaces = async () => [ETH, TAILNET, other];
  await mountStopped();
  expect(fields()[1]!.value).toBe("");
});

test("Start sends the pairs the operator picked, not the default one", async () => {
  await mountStopped();
  const [lan] = fields();
  await pick(lan!, valueOf(WLAN));
  await click(startButton());
  expect(starts).toEqual([{ lan: pair(WLAN), vpn: pair(TAILNET) }]);
});

test("the VPN pair is sent whenever one is selected, and left out only for None", async () => {
  await mountStopped();
  startOutcome = async () => {
    throw new Error("companion-bind-failed");
  };
  await click(startButton());
  await pick(fields()[1]!, "");
  await click(startButton());
  expect(starts).toEqual([{ lan: pair(ETH), vpn: pair(TAILNET) }, { lan: pair(ETH) }]);
  expect("vpn" in starts[1]!, "None sends no vpn key at all").toBe(false);
});

test("a VPN on the LAN's own address is refused before Start", async () => {
  await mountStopped();
  const [, vpn] = fields();
  await pick(vpn!, valueOf(ETH));
  expect(vpn!.getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector(".companion-setup .field-error")?.textContent).toBe("companion.sameAddress");
  const start = startButton();
  expect(start.disabled).toBe(true);
  await click(start);
  expect(starts).toEqual([]);
});

test("a chosen pair that vanished stays selected and flagged, and Start waits for another choice", async () => {
  await mountStopped();
  await pick(fields()[0]!, valueOf(WLAN));
  startOutcome = async () => {
    throw new Error("Error invoking remote method 'companion:start': Error: companion-interface-unavailable");
  };
  interfaces = async () => [ETH, TAILNET];
  await click(startButton());
  await act(async () => {});

  const [lan] = fields();
  expect(lan!.value, "the vanished pair is still the selected one").toBe(valueOf(WLAN));
  expect(lan!.selectedOptions[0]!.textContent).toBe("companion.ifaceUnavailable");
  expect(lan!.getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector(".companion-error")?.textContent).toBe("companion.startError.interfaceUnavailable");
  expect(startButton().disabled).toBe(true);
  expect(starts).toHaveLength(1);

  await pick(lan!, valueOf(ETH));
  expect(startButton().disabled).toBe(false);
});

test("each start error code is read by inclusion, and any other message is shown as is", async () => {
  await mountStopped();
  for (const [thrown, shown] of [
    ["x: Error: companion-selection-invalid", "companion.startError.selectionInvalid"],
    ["x: Error: companion-bind-failed", "companion.startError.bindFailed"],
    ["no private LAN interface detected", "no private LAN interface detected"],
  ] as const) {
    startOutcome = async () => {
      throw new Error(thrown);
    };
    await click(startButton());
    expect(container.querySelector(".companion-error")?.textContent).toBe(shown);
  }
});

test("with no interface listed, Start never fires without a selection", async () => {
  interfaces = async () => [];
  await mountStopped();
  expect(fields()).toHaveLength(0);
  expect(container.textContent).toContain("companion.noInterfaces");
  expect(startButton().disabled).toBe(true);
  await click(startButton());
  expect(starts).toEqual([]);
});

test("the prefilled pair is still sent explicitly", async () => {
  interfaces = async () => [ETH];
  await mountStopped();
  await click(startButton());
  expect(starts).toEqual([{ lan: pair(ETH) }]);
});

test("an address two interfaces carry is refused before Start", async () => {
  const twin = { iface: "vEthernet", address: ETH.address, isDefault: false };
  interfaces = async () => [ETH, twin, TAILNET];
  await mountStopped();
  const [lan] = fields();
  expect(lan!.getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector(".companion-setup .field-error")?.textContent).toBe("companion.sharedAddress");
  expect(startButton().disabled).toBe(true);
  await pick(lan!, valueOf(TAILNET));
  await pick(fields()[1]!, "");
  expect(startButton().disabled).toBe(false);
});

test("a re-read that fails is reported and does not mark the chosen pair as gone", async () => {
  await mountStopped();
  interfaces = async () => {
    throw new Error("enumeration broke");
  };
  const reread = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "companion.rereadInterfaces"
  )!;
  await click(reread);
  expect(reported).toEqual(["interface list failed: enumeration broke"]);
  expect(container.querySelector(".companion-setup .field-error")?.textContent ?? null).toBeNull();
  expect(startButton().disabled).toBe(false);
});

test("reading the interfaces again lists a VPN that came up and keeps the operator's choice", async () => {
  interfaces = async () => [ETH, WLAN];
  await mountStopped();
  await pick(fields()[0]!, valueOf(WLAN));
  expect(fields()[1]!.options).toHaveLength(3);
  interfaces = async () => [ETH, WLAN, TAILNET];
  const reread = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "companion.rereadInterfaces"
  )!;
  await click(reread);
  const [lan, vpn] = fields();
  expect(lan!.value).toBe(valueOf(WLAN));
  expect(vpn!.value, "a re-read never picks a VPN for the operator").toBe("");
  expect([...vpn!.options].map((o) => o.value)).toContain(valueOf(TAILNET));
});

test("the status shows every listener on its own row, so one lost listener is not hidden", async () => {
  info = {
    ...RUNNING,
    endpoints: [
      { role: "lan", iface: "eth0", url: ORIGIN, state: "listening" },
      { role: "vpn", iface: "tailscale0", url: "https://100.101.1.2:4001", state: "interface-lost" },
    ],
  };
  await mount();
  const listed = [...container.querySelectorAll<HTMLLIElement>(".companion-endpoint")];
  expect(listed.map((li) => li.querySelector(".companion-endpoint-state")?.textContent)).toEqual([
    "companion.state.listening",
    "companion.state.interfaceLost",
  ]);
  expect(listed[1]!.textContent).toContain("https://100.101.1.2:4001");
  expect(container.querySelector(".companion-endpoints [role='status']")?.textContent).toBe("companion.endpointLost");

  info = { ...info, endpoints: [{ role: "lan", iface: "eth0", url: ORIGIN, state: "listening" }] };
  await fireChanged();
  expect(container.querySelector(".companion-endpoints [role='status']")).toBeNull();
});

test("the QR encodes info.qr as given when it lists two endpoints", async () => {
  const text = buildCompanionQrV2({
    mode: "companion",
    v: 2,
    deckId: "deck-1",
    armEpoch: "epoch-1",
    endpoints: [
      { origin: ORIGIN, serverCertFingerprint: SERVER_FP },
      { origin: "https://100.101.1.2:4001", serverCertFingerprint: SERVER_FP },
    ],
    token: PAIRING_VALUE,
  });
  info = { ...RUNNING, qr: text };
  await mount();
  expect(qrTexts.at(-1)).toBe(text);
  expect(text).toContain("100.101.1.2");
  expect(qrLevels.at(-1), "a longer descriptor never trades error correction for size").toBe("M");
  const { cellSize, margin } = svgOptions.at(-1)!;
  expect(margin / cellSize, "the SVG carries the four-module quiet zone itself").toBe(4);
});

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: Error): void } {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("a slower earlier re-read never overwrites the answer of the latest one", async () => {
  await mountStopped();
  const slow = deferred<CompanionInterface[]>();
  const fast = deferred<CompanionInterface[]>();
  const answers = [slow.promise, fast.promise];
  interfaces = () => answers.shift()!;
  const reread = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "companion.rereadInterfaces"
  )!;
  await click(reread);
  await click(reread);
  await act(async () => {
    fast.resolve([ETH, TAILNET]);
  });
  await act(async () => {
    slow.resolve([ETH, WLAN, TAILNET]);
  });
  await act(async () => {});
  const offered = [...fields()[0]!.options].map((o) => o.value);
  expect(offered, "the latest inventory has no wlan0").not.toContain(valueOf(WLAN));
  expect(offered).toEqual([valueOf(ETH), valueOf(TAILNET)]);
});

test("an older re-read that fails after the latest succeeded is reported and leaves the latest list", async () => {
  await mountStopped();
  const old = deferred<CompanionInterface[]>();
  const latest = deferred<CompanionInterface[]>();
  const answers = [old.promise, latest.promise];
  interfaces = () => answers.shift()!;
  const reread = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "companion.rereadInterfaces"
  )!;
  await click(reread);
  await click(reread);
  await act(async () => {
    latest.resolve([ETH, TAILNET]);
  });
  await act(async () => {
    old.reject(new Error("stale enumeration broke"));
  });
  await act(async () => {});
  expect(reported, "the stale failure still reaches the log").toEqual([
    "interface list failed: stale enumeration broke",
  ]);
  expect([...fields()[0]!.options].map((o) => o.value)).toEqual([valueOf(ETH), valueOf(TAILNET)]);
  expect(container.querySelector(".companion-setup .field-error")?.textContent ?? null).toBeNull();
});

async function mountWithEndpoints(states: ("listening" | "interface-lost" | "port-unavailable")[]): Promise<void> {
  const roles = ["lan", "vpn"] as const;
  info = {
    ...RUNNING,
    endpoints: states.map((state, i) => ({ role: roles[i]!, iface: `if${i}`, url: `https://192.168.1.${i + 5}:4000`, state })),
  };
  await mount();
}

const notice = (): string | null =>
  container.querySelector(".companion-endpoints [role='status']")?.textContent ?? null;

test("a lone listener that is lost is not told that others keep serving", async () => {
  await mountWithEndpoints(["interface-lost"]);
  expect(notice()).toBe("companion.endpointsAllLost");
});

test("when every listener is lost the notice says none serves", async () => {
  await mountWithEndpoints(["interface-lost", "port-unavailable"]);
  expect(notice()).toBe("companion.endpointsAllLost");
});

test("a field error is described on its select and lives in an announced region", async () => {
  await mountStopped();
  const [, vpn] = fields();
  const region = vpn!.parentElement!.querySelector("[role='status']");
  expect(region, "the live region exists before any error, so its text is announced").not.toBeNull();
  expect(vpn!.hasAttribute("aria-describedby")).toBe(false);

  await pick(vpn!, valueOf(ETH));
  const id = vpn!.getAttribute("aria-describedby");
  expect(id).not.toBeNull();
  const described = document.getElementById(id!);
  expect(described === region, "the select points at its own live region").toBe(true);
  expect(described!.textContent).toBe("companion.sameAddress");
});
