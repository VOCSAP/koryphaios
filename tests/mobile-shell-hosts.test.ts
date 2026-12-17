// COMPANION Deck registry of the Android shell.
//
// The Android build does not exist in this container, so the shell's decision
// logic lives in pure modules and is verified here, and its wiring runs against
// a fake device.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  ageText,
  conflictsWithSaved,
  deckBadges,
  DECKS_KEY,
  loadDecks,
  NATIVE_ERROR_MESSAGES,
  readCompanionCode,
  recordDeck,
  seenAfter,
  SELECTED_DECK_KEY,
  SUMMARY_INTERVAL_MS,
} from "../desktop/mobile-shell/src/paired-hosts.ts";
import { openHost, openStore } from "../desktop/mobile-shell/src/platform.ts";
import { INBOX_KEY } from "../desktop/mobile-shell/src/approval-inbox.ts";
import { adoptPairing, APPROVAL_KEY } from "../desktop/mobile-shell/src/approval-pairing.ts";
import { MemoryStore } from "../desktop/mobile-shell/src/storage.ts";
import { COMPANION_MAX_DECKS } from "../desktop/src/shared/companion-pairing.ts";
import { decodeInbound, encodePairingPayload } from "../notify/ntfy-protocol.ts";
import { extractBracedBody, extractParenBody } from "./_braced-body.ts";

const FP = "a".repeat(64);
const T0 = 1_700_000_000_000;
const TOKEN = "t".repeat(32);
const ORIGIN = "https://10.0.0.20:8443";
const APPROVALS_QR = encodePairingPayload({
  server: "https://ntfy.example",
  topic_notif: "n".repeat(48),
  topic_replies: "r".repeat(48),
  token: "tk_secret",
  code: "code-1",
});

type Label = { project: string; host: string };

function code(deckId: string, origin = ORIGIN, armEpoch = "arm1", label?: Label): string {
  return JSON.stringify({
    mode: "companion",
    v: 2,
    deckId,
    armEpoch,
    endpoints: [{ origin, serverCertFingerprint: FP }],
    token: TOKEN,
    ...(label ? { label } : {}),
  });
}

function qrOf(deckId: string, origin = ORIGIN, armEpoch = "arm1", label?: Label) {
  const read = readCompanionCode(code(deckId, origin, armEpoch, label));
  if (!read.ok) throw new Error(read.reason);
  return read.qr;
}

/** Preferences of a phone paired with `count` Decks, `deck-0` the oldest; the last one is selected. */
function savedDecks(count: number): Record<string, string> {
  const store = new MemoryStore();
  for (let i = 0; i < count; i++) recordDeck(store, qrOf(`deck-${i}`, `https://10.0.0.${20 + i}:8443`), T0 + i);
  return { [DECKS_KEY]: store.get(DECKS_KEY)!, [SELECTED_DECK_KEY]: store.get(SELECTED_DECK_KEY)! };
}

const registry = (prefs: Record<string, string>) => loadDecks(new MemoryStore(prefs));
const deckIds = (prefs: Record<string, string>) => registry(prefs).decks.map((d) => d.deckId);

/** What a Capacitor plugin rejects with. */
const rejection = (errorCode: string) => Object.assign(new Error(`companion: ${errorCode}`), { code: errorCode });

describe("a scanned companion code (hostile: bytes off a camera)", () => {
  test("a code pointing outside the private network is refused, names that look private included", () => {
    for (const origin of [
      "https://8.8.8.8:8443",
      "https://evil.example.com",
      "https://10.evil.com:8443",
      "https://192.168.evil.com:8443",
      "https://127.0.0.1.nip.io:8443",
      "https://deck.local:8443",
      "https://100.128.0.1:8443",
      "https://[2001:db8::1]:8443",
    ]) {
      expect(readCompanionCode(code("d", origin)), origin).toEqual({ ok: false, reason: "not-private" });
    }
    for (const origin of [
      "https://10.0.0.20:8443",
      "https://192.168.1.20:8443",
      "https://172.16.0.1:8443",
      "https://100.101.102.103:8443",
      "https://[fd12:3456::1]:8443",
      "https://[fe80::1]:8443",
    ]) {
      expect(readCompanionCode(code("d", origin)).ok, origin).toBe(true);
    }
  });

  test("only an origin written the canonical way reaches the private-address judgement", () => {
    const table: Record<string, "ok" | "invalid" | "not-private"> = {
      "010.0.0.1": "invalid",
      "10.00.0.1": "invalid",
      "012.0.0.1": "invalid",
      "0x0a.0.0.1": "invalid",
      "167772161": "invalid",
      "10.1": "invalid",
      "10.0.0.1.": "invalid",
      "[::ffff:10.0.0.1]": "invalid",
      "[::ffff:a00:1]": "not-private",
      "[FD12:3456::1]": "invalid",
      "DECK.local": "invalid",
      "172.15.255.255": "not-private",
      "172.16.0.1": "ok",
      "172.31.255.255": "ok",
      "172.32.0.1": "not-private",
      "100.63.255.255": "not-private",
      "100.64.0.1": "ok",
      "100.127.255.255": "ok",
      "100.128.0.1": "not-private",
    };
    const judged = Object.keys(table).map((host) => {
      const read = readCompanionCode(code("d", `https://${host}:8443`));
      return [host, read.ok ? "ok" : read.reason];
    });
    expect(Object.fromEntries(judged)).toEqual(table);
  });

  test("a URL code reads as an outdated Deck, anything else as not a code", () => {
    expect(readCompanionCode(" https://10.0.0.20:8443/#t=tok ")).toEqual({ ok: false, reason: "outdated" });
    expect(readCompanionCode("hello")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("the Deck registry", () => {
  test("an entry is a deckId: a shared address makes two Decks, a new arm replaces one", () => {
    const store = new MemoryStore();
    recordDeck(store, qrOf("desk"), T0);
    recordDeck(store, qrOf("laptop"), T0 + 1);
    recordDeck(store, qrOf("desk", ORIGIN, "arm2"), T0 + 5);
    const { decks, selected } = loadDecks(store);
    expect(decks.map((d) => [d.deckId, d.armEpoch, d.addedAt])).toEqual([
      ["desk", "arm2", T0],
      ["laptop", "arm1", T0 + 1],
    ]);
    expect(selected).toBe("desk");
  });

  test("a Deck named as dropped by its own pairing stays", () => {
    const store = new MemoryStore();
    recordDeck(store, qrOf("desk"), T0);
    expect(recordDeck(store, qrOf("desk", ORIGIN, "arm2"), T0 + 1, "desk")).toBeNull();
    expect(loadDecks(store).decks.map((d) => [d.deckId, d.armEpoch, d.addedAt])).toEqual([["desk", "arm2", T0]]);
  });

  test("only the same arm showing other endpoints conflicts with what is saved", () => {
    const store = new MemoryStore();
    recordDeck(store, qrOf("desk"), T0);
    const state = loadDecks(store);
    expect(conflictsWithSaved(state, qrOf("desk", "https://10.0.0.99:8443"))).toBe(true);
    expect(conflictsWithSaved(state, qrOf("desk", "https://10.0.0.99:8443", "arm2"))).toBe(false);
    expect(conflictsWithSaved(state, qrOf("other", "https://10.0.0.99:8443"))).toBe(false);
  });

  test("a corrupted preference degrades to 'nothing paired', never to a crash", () => {
    for (const raw of ["{not json", JSON.stringify([null, 42, { deckId: "d" }])]) {
      expect(loadDecks(new MemoryStore({ [DECKS_KEY]: raw, [SELECTED_DECK_KEY]: "d" }))).toEqual({
        decks: [],
        selected: "",
      });
    }
  });
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
let instance = 0;

type Clickable = { className: string; textContent: string; onclick?: () => void; children?: Clickable[] };

/** Boots the real shell against a fake device, the native plugin handing each pending id over once. */
async function onDevice(
  prefs: Record<string, string>,
  pending: string,
  run: (device: {
    opened: unknown[];
    tap: (id: string) => Promise<void>;
    press: (label: string) => Promise<void>;
    fire: (event: string) => void;
    shown: () => string;
    labels: () => string[];
    /** Every text on screen, in order. */
    texts: () => string[];
    /** Hides or shows the page, as Android does when the app leaves or returns to the foreground. */
    setHidden: (hidden: boolean) => Promise<void>;
    location: { href: string };
  }) => void | Promise<void>,
  options: {
    failure?: Error;
    browser?: boolean;
    /** Extra native fakes; `fire` dispatches a window event the shell registered for, as the Android side does. */
    native?: (fire: (event: string) => void) => { shell?: object; plugins?: object };
    timers?: {
      set: (callback: () => void, delay: number) => unknown;
      clear: (timer: unknown) => void;
    };
  } = {}
): Promise<void> {
  const { failure } = options;
  // One module instance per boot: the shell keeps its screen state at module level.
  // No type cast on the specifier: the partition scanner reads its fixed head.
  const { boot } = (await import(
    `../desktop/mobile-shell/src/app.ts?instance=${++instance}`
  )) as typeof import("../desktop/mobile-shell/src/app.ts");
  const node = () => ({
    className: "",
    textContent: "",
    onclick: undefined as (() => void) | undefined,
    children: [] as Clickable[],
    append(...added: Clickable[]) {
      this.children.push(...added);
    },
    replaceChildren() {
      this.children = [];
    },
  });
  const nodes: Record<string, ReturnType<typeof node>> = { tabs: node(), view: node() };
  const listeners: Record<string, () => void> = {};
  const fire = (event: string) => listeners[event]?.();
  const extra = options.native?.(fire) ?? {};
  const opened: unknown[] = [];
  const location = { href: "" };
  const g = globalThis as { window?: unknown; document?: unknown };
  const saved = { window: g.window, document: g.document };
  const documentListeners: Record<string, () => void> = {};
  const page = {
    hidden: false,
    getElementById: (id: string) => nodes[id],
    createElement: node,
    addEventListener: (name: string, listener: () => void) => {
      documentListeners[name] = listener;
    },
  };
  g.document = page;
  const shell = {
    deviceName: async () => ({ name: "phone" }),
    // An answer that never comes: a screen under test shows no badge unless its test supplies one.
    deckSummary: () => new Promise(() => {}),
    openHost: async (o: unknown) => void opened.push(o),
    takeApprovalId: async () => {
      if (failure) throw failure;
      const approvalId = pending;
      pending = "";
      return { approvalId };
    },
    ...extra.shell,
  };
  g.window = {
    location,
    addEventListener: (name: string, listener: () => void) => {
      listeners[name] = listener;
    },
    Capacitor: {
      Plugins: {
        Preferences: {
          get: async ({ key }: { key: string }) => ({ value: prefs[key] ?? null }),
          set: async ({ key, value }: { key: string; value: string }) => void (prefs[key] = value),
          remove: async ({ key }: { key: string }) => void delete prefs[key],
        },
        ...(options.browser ? {} : { ParastatesShell: shell }),
        ...extra.plugins,
      },
    },
  };
  const flatten = (list: Clickable[]): Clickable[] => list.flatMap((c) => [c, ...flatten(c.children ?? [])]);
  const screen = () => flatten([...nodes.tabs!.children, ...nodes.view!.children]);
  let dispose: (() => void) | undefined;
  try {
    dispose = await boot({ timers: options.timers });
    await settle();
    await run({
      opened,
      location,
      tap: async (id) => {
        pending = id;
        listeners["parastatesApproval"]!();
        await settle();
      },
      press: async (label) => {
        const target = screen().find((c) => c.textContent === label);
        expect(target?.onclick, `the screen offers a "${label}" button`).toBeDefined();
        target!.onclick!();
        await settle();
      },
      fire,
      shown: () =>
        nodes.view!.children
          .filter((c) => c.className === "notice")
          .map((c) => c.textContent)
          .join(),
      labels: () => screen().filter((c) => c.onclick).map((c) => c.textContent),
      texts: () => screen().map((c) => c.textContent).filter(Boolean),
      setHidden: async (hidden) => {
        page.hidden = hidden;
        documentListeners["visibilitychange"]?.();
        await settle();
      },
    });
  } finally {
    dispose?.();
    g.window = saved.window;
    g.document = saved.document;
  }
}

/** What the native pairing resolves once the Deck admitted this phone. */
const admitted = (deckId = "desk", armEpoch = "arm1") => ({ deckId, armEpoch });

/** A camera that reads `raw`, and the native calls a test wants to observe. */
const scanning = (raw: string, shell: object) => () => ({
  shell,
  plugins: { CapacitorBarcodeScanner: { scanBarcode: async () => ({ ScanResult: raw }) } },
});

describe("pairing from the shell", () => {
  test("hands the Deck to the native screen and saves it only once admitted", async () => {
    const prefs: Record<string, string> = {};
    const calls: unknown[] = [];
    let answer: (error?: Error) => void = () => {};
    const pairDeck = (o: unknown) => {
      calls.push(o);
      return new Promise<object>((resolve, reject) => {
        answer = (error) => (error ? reject(error) : resolve(admitted()));
      });
    };
    await onDevice(
      prefs,
      "",
      async ({ press, shown }) => {
        await press("Scan a Deck QR");
        await press("Scan a Deck QR");
        expect(calls, "a second tap while pairing starts no second pairing").toEqual([
          {
            deckId: "desk",
            armEpoch: "arm1",
            endpoints: [{ origin: ORIGIN, serverCertFingerprint: FP }],
            token: TOKEN,
          },
        ]);
        expect(deckIds(prefs)).toEqual([]);

        answer(rejection("cancelled"));
        await settle();
        expect(deckIds(prefs)).toEqual([]);
        expect(shown()).toBe("");

        await press("Scan a Deck QR");
        answer(rejection("bad-token"));
        await settle();
        expect(deckIds(prefs)).toEqual([]);
        expect(shown()).toBe(NATIVE_ERROR_MESSAGES["bad-token"]!);

        await press("Scan a Deck QR");
        answer(rejection("brand-new-code"));
        await settle();
        expect(shown()).toContain("brand-new-code");

        await press("Scan a Deck QR");
        answer();
        await settle();
        expect(deckIds(prefs)).toEqual(["desk"]);
        expect(shown()).toBe("");
      },
      { native: scanning(code("desk"), { pairDeck }) }
    );
  });

  test("the scanner is asked for QR codes only", async () => {
    const asked: unknown[] = [];
    const scanner = {
      scanBarcode: async (o: unknown) => {
        asked.push(o);
        return { ScanResult: code("desk") };
      },
    };
    await onDevice(
      {},
      "",
      async ({ press }) => {
        await press("Scan a Deck QR");
        // 0 is OSBARCScannerHint.QR_CODE; 17 is UNKNOWN, which also returns UPC_E and CODABAR
        // for the modules of a QR.
        expect(asked, "the hint handed to the plugin is the QR_CODE ordinal").toEqual([{ hint: 0 }]);
      },
      {
        native: () => ({
          shell: { pairDeck: async () => admitted() },
          plugins: { CapacitorBarcodeScanner: scanner },
        }),
      }
    );
  });

  test("a code with two endpoints pairs once, whole and in order, and opens by deckId and armEpoch alone", async () => {
    const endpoints = [
      { origin: ORIGIN, serverCertFingerprint: FP },
      { origin: "https://100.64.0.7:9443", serverCertFingerprint: "c".repeat(64) },
    ];
    const prefs: Record<string, string> = {};
    const calls: unknown[] = [];
    const credential = "s".repeat(32);
    await onDevice(
      prefs,
      "",
      async ({ press, opened }) => {
        await press("Scan a Deck QR");
        expect(calls).toEqual([{ deckId: "desk", armEpoch: "arm1", endpoints, token: TOKEN }]);
        expect(registry(prefs).decks.map((d) => [d.deckId, d.endpoints])).toEqual([["desk", endpoints]]);
        expect(JSON.stringify(prefs), "nothing the answer adds is kept").not.toContain(credential);
        await press("Open");
        expect(opened).toEqual([{ deckId: "desk", armEpoch: "arm1" }]);
      },
      {
        native: scanning(
          JSON.stringify({ mode: "companion", v: 2, deckId: "desk", armEpoch: "arm1", endpoints, token: TOKEN }),
          { pairDeck: async (o: unknown) => (calls.push(o), { ...admitted(), credential }) }
        ),
      }
    );
  });

  test("the pairing token never reaches the phone's storage", async () => {
    const prefs: Record<string, string> = {};
    await onDevice(
      prefs,
      "",
      async ({ press }) => {
        await press("Scan a Deck QR");
        expect(deckIds(prefs)).toEqual(["desk"]);
        expect(JSON.stringify(prefs)).not.toContain(TOKEN);
      },
      { native: scanning(code("desk"), { pairDeck: async () => admitted() }) }
    );
  });

  test("an answer naming another Deck or arm saves nothing", async () => {
    for (const answer of [{}, admitted("other"), admitted("desk", "arm2")]) {
      const prefs: Record<string, string> = {};
      await onDevice(
        prefs,
        "",
        async ({ press, shown }) => {
          await press("Scan a Deck QR");
          expect(deckIds(prefs), JSON.stringify(answer)).toEqual([]);
          expect(shown()).toBe(NATIVE_ERROR_MESSAGES.mismatch!);
        },
        { native: scanning(code("desk"), { pairDeck: async () => answer }) }
      );
    }
  });

  test("only the Deck the phone says it dropped leaves a full list", async () => {
    const cases: Array<{ evictedDeckId?: string; gone: string[]; says: string }> = [
      { evictedDeckId: "deck-3", gone: ["deck-3"], says: "10.0.0.23:8443" },
      { evictedDeckId: "unknown", gone: [], says: "more Decks than the phone keeps" },
      { evictedDeckId: "new", gone: [], says: "more Decks than the phone keeps" },
      { gone: [], says: "more Decks than the phone keeps" },
    ];
    for (const { evictedDeckId, gone, says } of cases) {
      const prefs = savedDecks(COMPANION_MAX_DECKS);
      const before = deckIds(prefs);
      const forgotten: unknown[] = [];
      const shell = {
        pairDeck: async () => ({ ...admitted("new"), ...(evictedDeckId ? { evictedDeckId } : {}) }),
        forgetDeck: async (o: unknown) => void forgotten.push(o),
      };
      await onDevice(
        prefs,
        "",
        async ({ press, shown }) => {
          await press("Scan a Deck QR");
          expect(deckIds(prefs), String(evictedDeckId)).toEqual([...before.filter((id) => !gone.includes(id)), "new"]);
          expect(shown()).toContain(says);
          expect(forgotten, "the native side already dropped it").toEqual([]);
        },
        { native: scanning(code("new", "https://10.0.0.99:8443"), shell) }
      );
    }
  });

  test("a code conflicting with the saved Deck never reaches the native screen", async () => {
    let calls = 0;
    await onDevice(
      savedDecks(1),
      "",
      async ({ press, shown }) => {
        await press("Scan a Deck QR");
        expect(calls).toBe(0);
        expect(shown()).toContain("does not match");
      },
      { native: scanning(code("deck-0", "https://10.0.0.99:8443"), { pairDeck: async () => void calls++ }) }
    );
  });
});

describe("the name a Deck is listed by", () => {
  const LABEL = { project: "koryphaios", host: "DESKTOP-1" };

  test("is kept from the code, replaced at each pairing, and never decides which Deck it is", () => {
    const store = new MemoryStore();
    recordDeck(store, qrOf("desk", ORIGIN, "arm1", LABEL), T0);
    recordDeck(store, qrOf("laptop", ORIGIN, "arm1", LABEL), T0 + 1);
    const labelsByDeck = () => loadDecks(store).decks.map((d) => [d.deckId, d.label?.project]);
    expect(labelsByDeck()).toEqual([
      ["desk", "koryphaios"],
      ["laptop", "koryphaios"],
    ]);
    expect(conflictsWithSaved(loadDecks(store), qrOf("desk", ORIGIN, "arm1", { project: "other", host: "h" }))).toBe(false);

    recordDeck(store, qrOf("desk", ORIGIN, "arm2", { project: "renamed", host: "h" }), T0 + 2);
    recordDeck(store, qrOf("laptop", ORIGIN, "arm2"), T0 + 3);
    expect(labelsByDeck()).toEqual([
      ["desk", "renamed"],
      ["laptop", undefined],
    ]);
  });

  test("is the project over the host and address, or the address alone", async () => {
    const store = new MemoryStore();
    recordDeck(store, qrOf("desk", "https://10.0.0.20:8443", "arm1", LABEL), T0);
    recordDeck(store, qrOf("laptop", "https://10.0.0.30:8443", "arm1", { ...LABEL, host: "PORTABLE" }), T0 + 1);
    recordDeck(store, qrOf("unnamed", "https://10.0.0.40:8443"), T0 + 2);
    const prefs = { [DECKS_KEY]: store.get(DECKS_KEY)!, [SELECTED_DECK_KEY]: store.get(SELECTED_DECK_KEY)! };
    await onDevice(prefs, "", ({ texts }) => {
      const rows = texts().filter((t) => !t.startsWith("Paired "));
      expect(rows.join("|")).toContain(
        [
          "koryphaios|DESKTOP-1 · 10.0.0.20:8443|Open|Forget",
          "koryphaios|PORTABLE · 10.0.0.30:8443|Open|Forget",
          "10.0.0.40:8443|Open|Forget",
        ].join("|")
      );
    });
  });

  test("a stored name no Deck could have written is cleaned or ignored, the entry stays", async () => {
    const entry = (deckId: string, label: unknown) => ({
      deckId,
      armEpoch: "arm1",
      endpoints: [{ origin: ORIGIN, serverCertFingerprint: FP }],
      addedAt: T0,
      label,
    });
    const prefs = {
      [DECKS_KEY]: JSON.stringify([
        entry("a", { project: 7, host: "h" }),
        entry("b", "koryphaios"),
        entry("c", { project: "evil‮project", host: "h\u0000" }),
      ]),
    };
    await onDevice(prefs, "", ({ texts }) => {
      const rows = texts().filter((t) => !t.startsWith("Paired "));
      expect(rows.join("|")).toContain(
        [
          "10.0.0.20:8443|Open|Forget",
          "10.0.0.20:8443|Open|Forget",
          "evilproject|h · 10.0.0.20:8443|Open|Forget",
        ].join("|")
      );
    });
  });
});

describe("a paired Deck", () => {
  test("is opened by deckId and armEpoch alone", async () => {
    await onDevice(savedDecks(1), "", async ({ opened, press }) => {
      await press("Open");
      expect(opened).toEqual([{ deckId: "deck-0", armEpoch: "arm1" }]);
    });
  });

  test("is forgotten only when the native side dropped it", async () => {
    const prefs = savedDecks(1);
    let fails = true;
    const forgetDeck = async () => {
      if (fails) throw rejection("unexpected");
    };
    await onDevice(
      prefs,
      "",
      async ({ press, shown }) => {
        await press("Forget");
        expect(deckIds(prefs)).toEqual(["deck-0"]);
        expect(shown()).toContain("Could not forget");
        fails = false;
        await press("Forget");
        expect(deckIds(prefs)).toEqual([]);
      },
      { native: () => ({ shell: { forgetDeck } }) }
    );
  });

  test("the key is deleted only on the second confirmation, and the list with it only on success", async () => {
    const prefs = savedDecks(2);
    let resets = 0;
    let fails = true;
    const resetDeviceKey = async () => {
      resets++;
      if (fails) throw rejection("identity");
    };
    await onDevice(
      prefs,
      "",
      async ({ press, shown }) => {
        await press("Reset this phone's key");
        expect(resets).toBe(0);
        await press("Cancel");
        expect(resets).toBe(0);

        await press("Reset this phone's key");
        await press("Delete the key");
        expect(resets).toBe(1);
        expect(deckIds(prefs)).toHaveLength(2);
        expect(shown()).toContain("Could not delete the key");

        fails = false;
        await press("Reset this phone's key");
        await press("Delete the key");
        expect(deckIds(prefs)).toEqual([]);
      },
      { native: () => ({ shell: { resetDeviceKey } }) }
    );
  });

  test("a browser offers no Deck action and never navigates", async () => {
    await onDevice(
      savedDecks(1),
      "",
      async ({ labels, location }) => {
        expect(labels()).toEqual(["Companion", "Approvals"]);
        await expect(openHost({ deckId: "deck-0", armEpoch: "arm1" })).rejects.toThrow();
        expect(location.href).toBe("");
      },
      { browser: true }
    );
  });
});

type Counters = { working?: number; idle?: number; unknown?: number; background?: number; waiting?: number; unread?: number };

/** What the native side answers for a Deck with these counters, the session word being its own classification. */
function readingOf(session: "active" | "inactiveShell" | "inactive", counters: Counters = {}) {
  return { state: "reading" as const, working: 0, idle: 0, unknown: 0, background: 0, waiting: 0, unread: 0, ...counters, session };
}

/** A clock that runs only when told: `pending` lists what is armed, `runNext` fires the oldest of a delay. */
function fakeTimers() {
  const live = new Map<number, { callback: () => void; delay: number }>();
  let next = 0;
  return {
    set: (callback: () => void, delay: number) => {
      live.set(++next, { callback, delay });
      return next;
    },
    clear: (timer: unknown) => void live.delete(timer as number),
    pending: (delay: number) => [...live.values()].filter((t) => t.delay === delay).length,
    runNext: async (delay: number) => {
      const [id, timer] = [...live.entries()].find(([, t]) => t.delay === delay)!;
      live.delete(id);
      timer.callback();
      await settle();
    },
  };
}

describe("the state of each paired Deck", () => {
  const asks = (answers: Record<string, unknown[]>, calls: string[] = []) => ({
    calls,
    native: () => ({
      shell: {
        deckSummary: async (o: { deckId: string; armEpoch: string }) => {
          calls.push(`${o.deckId}:${o.armEpoch}`);
          const queue = answers[o.deckId]!;
          return queue.length > 1 ? queue.shift() : queue[0];
        },
      },
    }),
  });

  test("a working tile makes the Deck active, and its mail is waiting plus unread", async () => {
    const { native } = asks({ "deck-0": [readingOf("active", { working: 1, waiting: 1, unread: 2 })] });
    await onDevice(savedDecks(1), "", ({ texts }) => {
      expect(texts()).toEqual(expect.arrayContaining(["active", "Inbox 3"]));
    }, { native });
  });

  test("with nothing working, a shell behind a tile is its own state and plain idle is inactive", async () => {
    const { native } = asks({
      "deck-0": [readingOf("inactiveShell", { idle: 1, background: 1 })],
      "deck-1": [readingOf("inactive", { idle: 2 })],
    });
    await onDevice(savedDecks(2), "", ({ texts }) => {
      expect(texts()).toEqual(expect.arrayContaining(["inactive, a shell is running", "inactive"]));
      expect(texts()).not.toContain("active");
    }, { native });
  });

  test("the mail badge is absent at zero", async () => {
    const { native } = asks({ "deck-0": [readingOf("inactive")] });
    await onDevice(savedDecks(1), "", ({ texts }) => {
      expect(texts()).toContain("inactive");
      expect(texts().filter((t) => t.startsWith("Inbox"))).toEqual([]);
    }, { native });
  });

  test("an unreachable Deck keeps its last reading, dated, and is never shown as inactive", async () => {
    const timers = fakeTimers();
    const { native } = asks({ "deck-0": [readingOf("active", { working: 1, waiting: 1 }), { state: "unreachable" }] });
    await onDevice(
      savedDecks(1),
      "",
      async ({ texts }) => {
        expect(texts()).toEqual(expect.arrayContaining(["active", "Inbox 1"]));
        await timers.runNext(SUMMARY_INTERVAL_MS);
        expect(texts()).toEqual(expect.arrayContaining(["unreachable", "Inbox 1"]));
        expect(texts().some((t) => t.startsWith("last seen active, "))).toBe(true);
        expect(texts()).not.toContain("inactive");
        expect(texts()).not.toContain("active");
      },
      { native, timers }
    );
  });

  test("a Deck never reached is unreachable with nothing to date", async () => {
    const { native } = asks({ "deck-0": [{ state: "unreachable" }] });
    await onDevice(savedDecks(1), "", ({ texts }) => {
      expect(texts()).toContain("unreachable");
      expect(texts().some((t) => t.startsWith("last seen"))).toBe(false);
    }, { native });
  });

  test("a changed certificate and a lost pairing are named, and show no mail", async () => {
    const { native } = asks({ "deck-0": [{ state: "certChanged" }], "deck-1": [{ state: "notPaired" }] });
    await onDevice(savedDecks(2), "", ({ texts }) => {
      expect(texts()).toEqual(expect.arrayContaining(["certificate changed", "no longer paired"]));
      expect(texts().filter((t) => t.startsWith("Inbox"))).toEqual([]);
    }, { native });
  });

  test("each Deck is asked by its id and epoch alone, again every interval while the screen is on show", async () => {
    const timers = fakeTimers();
    const { native, calls } = asks({ "deck-0": [readingOf("inactive")], "deck-1": [readingOf("inactive")] });
    await onDevice(
      savedDecks(2),
      "",
      async () => {
        expect(calls.sort()).toEqual(["deck-0:arm1", "deck-1:arm1"]);
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
        await timers.runNext(SUMMARY_INTERVAL_MS);
        expect(calls).toHaveLength(4);
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
      },
      { native, timers }
    );
  });

  test("nothing is asked once the page is hidden, and everything at once on its return", async () => {
    const timers = fakeTimers();
    const { native, calls } = asks({ "deck-0": [readingOf("inactive")] });
    await onDevice(
      savedDecks(1),
      "",
      async ({ setHidden }) => {
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
        await setHidden(true);
        expect(timers.pending(SUMMARY_INTERVAL_MS), "no timer stays armed while hidden").toBe(0);
        const before = calls.length;
        await setHidden(true);
        expect(calls).toHaveLength(before);
        await setHidden(false);
        expect(calls, "returning to the foreground asks again without waiting").toHaveLength(before + 1);
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
      },
      { native, timers }
    );
  });

  test("nothing is asked while the Approvals tab is on show", async () => {
    const timers = fakeTimers();
    const { native, calls } = asks({ "deck-0": [readingOf("inactive")] });
    await onDevice(
      savedDecks(1),
      "",
      async ({ press }) => {
        await press("Approvals");
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(0);
        const before = calls.length;
        await press("Companion");
        expect(calls).toHaveLength(before + 1);
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
      },
      { native, timers }
    );
  });

  test("a native call that throws leaves the Deck unreachable and its last reading kept", async () => {
    const timers = fakeTimers();
    let failing = false;
    const shell = {
      deckSummary: async () => {
        if (failing) throw rejection("unexpected");
        return readingOf("active", { working: 1 });
      },
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      await onDevice(
        savedDecks(1),
        "",
        async ({ texts }) => {
          expect(texts()).toContain("active");
          failing = true;
          await timers.runNext(SUMMARY_INTERVAL_MS);
          expect(texts()).toContain("unreachable");
          expect(texts().some((t) => t.startsWith("last seen active, "))).toBe(true);
        },
        { native: () => ({ shell }), timers }
      );
    } finally {
      console.warn = warn;
    }
  });

  test("closing the shell leaves no timer armed", async () => {
    const timers = fakeTimers();
    const { native } = asks({ "deck-0": [readingOf("inactive")] });
    await onDevice(savedDecks(1), "", () => {
      expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
    }, { native, timers });
    expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(0);
  });

  test("an answer that lands after the page was hidden arms nothing", async () => {
    const timers = fakeTimers();
    let land: (answer: unknown) => void = () => {};
    const shell = { deckSummary: () => new Promise((resolve) => (land = resolve)) };
    await onDevice(
      savedDecks(1),
      "",
      async ({ setHidden, texts }) => {
        await setHidden(true);
        land(readingOf("active", { working: 1 }));
        await settle();
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(0);
        expect(texts(), "the late answer changed nothing on screen").not.toContain("active");
      },
      { native: () => ({ shell }), timers }
    );
  });

  /** A native `deckSummary` answering each call from `answer`, which may return a promise nobody settles. */
  const answeredBy = (answer: (deckId: string, armEpoch: string, call: number) => unknown) => {
    const counts: Record<string, number> = {};
    return async (o: { deckId: string; armEpoch: string }) => {
      const key = `${o.deckId}:${o.armEpoch}`;
      counts[key] = (counts[key] ?? 0) + 1;
      return answer(o.deckId, o.armEpoch, counts[key]!);
    };
  };
  const never = () => new Promise(() => {});

  test("a Deck that never answers delays no other Deck's badge nor the next round", async () => {
    const timers = fakeTimers();
    const calls: string[] = [];
    const deckSummary = answeredBy((deckId) => {
      calls.push(deckId);
      return deckId === "deck-0" ? never() : readingOf("active", { working: 1, unread: 2 });
    });
    await onDevice(
      savedDecks(2),
      "",
      async ({ texts }) => {
        expect(texts()).toEqual(expect.arrayContaining(["active", "Inbox 2"]));
        expect(timers.pending(SUMMARY_INTERVAL_MS), "the round is armed whatever one Deck does").toBe(1);
        await timers.runNext(SUMMARY_INTERVAL_MS);
        expect(calls.filter((c) => c === "deck-1")).toHaveLength(2);
        expect(calls.filter((c) => c === "deck-0")).toHaveLength(2);
      },
      { native: () => ({ shell: { deckSummary } }), timers }
    );
  });

  test("an answer landing after its Deck was forgotten shows nowhere, not even when the Deck is paired again", async () => {
    const timers = fakeTimers();
    let land: (answer: unknown) => void = () => {};
    const deckSummary = answeredBy((_deckId, _epoch, call) =>
      call === 1 ? new Promise((resolve) => (land = resolve)) : never()
    );
    const shell = { deckSummary, forgetDeck: async () => {}, pairDeck: async () => admitted("deck-0", "arm1") };
    await onDevice(
      savedDecks(1),
      "",
      async ({ press, texts }) => {
        await press("Forget");
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(0);
        await press("Scan a Deck QR");
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
        land(readingOf("active", { working: 1, waiting: 1 }));
        await settle();
        expect(texts(), "the answer of the forgotten pairing was not shown").not.toContain("active");
        expect(texts().filter((t) => t.startsWith("Inbox"))).toEqual([]);
        expect(timers.pending(SUMMARY_INTERVAL_MS), "it armed nothing").toBe(1);
      },
      { native: scanning(code("deck-0", "https://10.0.0.20:8443", "arm1"), shell), timers }
    );
  });

  test("a Deck forgotten keeps no reading for when it is paired again", async () => {
    const deckSummary = answeredBy((_deckId, _epoch, call) => (call === 1 ? readingOf("active", { working: 1, unread: 2 }) : never()));
    const shell = { deckSummary, forgetDeck: async () => {}, pairDeck: async () => admitted("deck-0", "arm1") };
    await onDevice(
      savedDecks(1),
      "",
      async ({ press, texts }) => {
        expect(texts()).toEqual(expect.arrayContaining(["active", "Inbox 2"]));
        await press("Forget");
        await press("Scan a Deck QR");
        expect(texts(), "the Deck is back and nothing is known of it yet").not.toContain("active");
        expect(texts().filter((t) => t.startsWith("Inbox"))).toEqual([]);
      },
      { native: scanning(code("deck-0", "https://10.0.0.20:8443", "arm1"), shell) }
    );
  });

  test("the reading of a pairing is not shown for the same Deck paired again under another epoch", async () => {
    const deckSummary = answeredBy((_deckId, epoch) => (epoch === "arm1" ? readingOf("active", { working: 1, unread: 5 }) : never()));
    const shell = { deckSummary, pairDeck: async () => admitted("deck-0", "arm2") };
    await onDevice(
      savedDecks(1),
      "",
      async ({ press, texts }) => {
        expect(texts()).toContain("active");
        await press("Scan a Deck QR");
        expect(texts(), "the new pairing has not been heard yet").not.toContain("active");
        expect(texts().filter((t) => t.startsWith("Inbox"))).toEqual([]);
      },
      { native: scanning(code("deck-0", "https://10.0.0.20:8443", "arm2"), shell) }
    );
  });

  test("an answer to the old pairing landing after a new epoch was heard changes nothing", async () => {
    const timers = fakeTimers();
    let land: (answer: unknown) => void = () => {};
    const deckSummary = answeredBy((_deckId, epoch) =>
      epoch === "arm1" ? new Promise((resolve) => (land = resolve)) : readingOf("inactive")
    );
    const shell = { deckSummary, pairDeck: async () => admitted("deck-0", "arm2") };
    await onDevice(
      savedDecks(1),
      "",
      async ({ press, texts }) => {
        await press("Scan a Deck QR");
        expect(texts()).toContain("inactive");
        land(readingOf("active", { working: 1, unread: 5 }));
        await settle();
        expect(texts()).toContain("inactive");
        expect(texts()).not.toContain("active");
        expect(texts().filter((t) => t.startsWith("Inbox"))).toEqual([]);
        expect(timers.pending(SUMMARY_INTERVAL_MS)).toBe(1);
      },
      { native: scanning(code("deck-0", "https://10.0.0.20:8443", "arm2"), shell), timers }
    );
  });

  test("an unreachable answer keeps the last reading and any other replaces what was known", () => {
    const first = seenAfter(undefined, readingOf("active", { working: 2, waiting: 1 }), T0);
    const lost = seenAfter(first, { state: "unreachable" }, T0 + 60_000);
    expect(lost).toEqual({ health: "unreachable", last: first.last });
    expect(seenAfter(lost, { state: "certChanged" }, T0 + 90_000).last).toBeNull();
    expect(seenAfter(lost, { state: "notPaired" }, T0 + 90_000).last).toBeNull();
    const back = seenAfter(lost, readingOf("inactive"), T0 + 120_000);
    expect(back.last).toEqual({ reading: { session: "inactive", waiting: 0, unread: 0 }, at: T0 + 120_000 });
  });

  test("a stale reading is dated and a fresh one is not", () => {
    const first = seenAfter(undefined, readingOf("inactiveShell", { background: 1, unread: 4 }), T0);
    expect(deckBadges(first, T0 + 5_000)).toEqual({ session: { kind: "shell", text: "inactive, a shell is running" }, mail: "Inbox 4", since: "" });
    const lost = seenAfter(first, { state: "unreachable" }, T0 + 1000);
    expect(deckBadges(lost, T0 + 180_000)).toEqual({
      session: { kind: "unreachable", text: "unreachable" },
      mail: "Inbox 4",
      since: "last seen inactive, a shell is running, 3 min ago",
    });
    expect(deckBadges(undefined, T0)).toEqual({ session: null, mail: null, since: "" });
  });

  test("an age is told in the coarsest unit that is not zero", () => {
    expect(ageText(0)).toBe("just now");
    expect(ageText(59_999)).toBe("just now");
    expect(ageText(60_000)).toBe("1 min ago");
    expect(ageText(59 * 60_000)).toBe("59 min ago");
    expect(ageText(3 * 3_600_000)).toBe("3 h ago");
  });
});

/** Preferences over `prefs`, recording writes, where `broken()` names the call that fails. */
function preferences(prefs: Record<string, string>, broken: () => string = () => "") {
  const removed: string[] = [];
  const written: string[] = [];
  const fail = (call: string) => {
    if (broken() === call) throw new Error("storage down");
  };
  const Preferences = {
    get: async ({ key }: { key: string }) => {
      fail(`get ${key}`);
      return { value: prefs[key] ?? null };
    },
    set: async ({ key, value }: { key: string; value: string }) => {
      written.push(key);
      prefs[key] = value;
    },
    remove: async ({ key }: { key: string }) => {
      fail(`remove ${key}`);
      removed.push(key);
      written.push(key);
      delete prefs[key];
    },
  };
  return { removed, written, native: () => ({ plugins: { Preferences } }) };
}

describe("a storage read that fails is not an absence", () => {
  test("the feature it belongs to stays off and writes nothing there until Retry reads it", async () => {
    const approvals = new MemoryStore();
    adoptPairing(approvals, APPROVALS_QR, T0, "phone");
    const realWarn = console.warn;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
    try {
      for (const [key, feature] of [
        [DECKS_KEY, "Companion"],
        [SELECTED_DECK_KEY, "Companion"],
        [APPROVAL_KEY, "Approvals"],
        [INBOX_KEY, "Approvals"],
      ] as const) {
        const warnings: string[] = [];
        console.warn = (message: unknown) => void warnings.push(String(message));
        const prefs: Record<string, string> = {
          ...savedDecks(2),
          [APPROVAL_KEY]: approvals.get(APPROVAL_KEY)!,
          [INBOX_KEY]: "[]",
        };
        const before: Record<string, string> = { ...prefs };
        const other = feature === "Companion" ? "Approvals" : "Companion";
        let broken = `get ${key}`;
        let started = 0;
        const { written, native } = preferences(prefs, () => broken);
        const shell = { startApprovalService: async () => void started++, stopApprovalService: async () => {} };
        await onDevice(
          prefs,
          "approval-1",
          async ({ opened, labels, shown, press, tap }) => {
            expect(warnings.join(), "the failed read is traced with its key").toContain(key);

            await press(other);
            expect(labels(), key).toContain(other === "Approvals" ? "Unpair" : "Scan a Deck QR");

            await press(feature);
            expect(shown(), key).toContain("could not be read");
            expect(labels(), key).toEqual(["Companion", "Approvals", "Retry"]);
            if (feature === "Companion") {
              await tap("approval-2");
              expect(opened, "nothing opens while the list is unknown").toEqual([]);
            } else {
              expect(started, "no listening while the pairing is unknown").toBe(0);
            }

            await press("Retry");
            expect(labels(), "a second failure leaves it off").toContain("Retry");
            expect(written.filter((k) => k === key)).toEqual([]);

            broken = "";
            await press("Retry");
            expect(shown(), key).not.toContain("could not be read");
            expect(labels(), key).toContain(feature === "Companion" ? "Open" : "Unpair");
            expect(prefs[key]).toBe(before[key]!);
            expect(started).toBe(1);
          },
          { native: () => ({ shell, ...native() }) }
        );
      }
    } finally {
      console.warn = realWarn;
      globalThis.fetch = realFetch;
    }
  });

  test("the key takes no write until it is read, and an absent key takes them at once", async () => {
    const prefs = savedDecks(1);
    let broken = `get ${DECKS_KEY}`;
    const { written, native } = preferences(prefs, () => broken);
    const g = globalThis as { window?: unknown };
    const saved = g.window;
    const realWarn = console.warn;
    console.warn = () => undefined;
    g.window = { Capacitor: { Plugins: native().plugins } };
    try {
      const store = await openStore(() => undefined);
      store.set(DECKS_KEY, "[]");
      store.remove(DECKS_KEY);
      store.set(INBOX_KEY, "[]");
      expect(written).toEqual([INBOX_KEY]);

      broken = "";
      await store.load(store.unread);
      expect(store.get(DECKS_KEY)).toBe(prefs[DECKS_KEY]!);
      store.remove(DECKS_KEY);
      expect(written).toEqual([INBOX_KEY, DECKS_KEY]);
    } finally {
      g.window = saved;
      console.warn = realWarn;
    }
  });
});

describe("a phone upgraded from the URL pairing", () => {
  test("loses the old keys and every secret in them, is told once, and keeps approvals", async () => {
    const approvals = new MemoryStore();
    adoptPairing(approvals, APPROVALS_QR, T0, "phone");
    const approvalPairing = approvals.get(APPROVAL_KEY)!;
    const prefs: Record<string, string> = {
      "koryphaios.companion.hosts": JSON.stringify([
        { url: ORIGIN, credential: "cred-1" },
        { url: "https://10.0.0.30:8443", credential: "cred-2" },
      ]),
      "koryphaios.companion.selected": ORIGIN,
      "koryphaios.companion.lastcred": JSON.stringify({ url: ORIGIN, credential: "cred-3" }),
      "koryphaios.companion.lastpin": JSON.stringify({ url: ORIGIN, fingerprint: FP }),
      [APPROVAL_KEY]: approvalPairing,
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
    try {
      const shell = { startApprovalService: async () => {} };
      await onDevice(
        prefs,
        "",
        ({ shown }) => {
          expect(shown()).toContain("2 saved Deck(s)");
          expect(prefs).toEqual({ [APPROVAL_KEY]: approvalPairing });
        },
        { native: () => ({ shell }) }
      );
      await onDevice(prefs, "", ({ shown }) => expect(shown()).toBe(""), { native: () => ({ shell }) });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  const V1 = [
    "koryphaios.companion.hosts",
    "koryphaios.companion.selected",
    "koryphaios.companion.lastcred",
    "koryphaios.companion.lastpin",
  ];

  test("every old key is removed, including those that hold nothing", async () => {
    const prefs: Record<string, string> = {};
    const { removed, native } = preferences(prefs);
    await onDevice(
      prefs,
      "",
      ({ shown }) => {
        expect(removed).toEqual(V1);
        expect(shown()).toBe("");
      },
      { native }
    );
  });

  test("any trace of the old pairing is announced at one start only", async () => {
    for (const left of [
      { "koryphaios.companion.lastcred": JSON.stringify({ url: ORIGIN, credential: "cred-3" }) },
      { "koryphaios.companion.lastpin": JSON.stringify({ url: ORIGIN, fingerprint: FP }) },
      { "koryphaios.companion.hosts": '{"credential":"cred-1' },
      { "koryphaios.companion.hosts": "[]" },
    ] as Record<string, string>[]) {
      const prefs = { ...left };
      await onDevice(prefs, "", ({ shown }) => {
        expect(shown(), Object.keys(left)[0]).toContain("the old pairing was removed");
        expect(prefs).toEqual({});
      });
      await onDevice(prefs, "", ({ shown }) => expect(shown()).toBe(""));
    }
  });

  test("Companion stays off while an old key cannot be read or erased, until a retry clears it", async () => {
    const realWarn = console.warn;
    try {
      for (const key of V1) {
        for (const operation of ["get", "remove"]) {
          const call = `${operation} ${key}`;
          const warnings: string[] = [];
          console.warn = (message: unknown) => void warnings.push(String(message));
          const prefs: Record<string, string> = { ...savedDecks(1), [key]: "[]" };
          let broken = call;
          const { native } = preferences(prefs, () => broken);
          await onDevice(
            prefs,
            "approval-1",
            async ({ opened, labels, shown, press, tap }) => {
              expect(shown(), call).toContain("could not be erased");
              expect(warnings.join(), "the failure is traced with its key").toContain(key);
              expect(labels(), call).toEqual(["Companion", "Approvals", "Retry"]);
              await tap("approval-2");
              expect(opened, "nothing opens while blocked").toEqual([]);

              broken = "";
              await press("Retry");
              expect(prefs[key]).toBeUndefined();
              expect(labels()).toContain("Scan a Deck QR");
              expect(shown()).not.toContain("could not be erased");
              expect(shown()).toContain("Deck pairing changed");
            },
            { native }
          );
        }
      }
    } finally {
      console.warn = realWarn;
    }
  });

  test("a later write the phone refuses is shown", async () => {
    const prefs = savedDecks(2);
    const { native } = preferences(prefs);
    const Preferences = {
      ...native().plugins.Preferences,
      set: async () => {
        throw new Error("disk full");
      },
    };
    await onDevice(
      prefs,
      "",
      async ({ press, shown }) => {
        await press("Open");
        expect(shown()).toContain('Could not update "koryphaios.companion.deck"');
      },
      { native: () => ({ plugins: { Preferences } }) }
    );
  });
});

describe("answering a choice from the approvals list", () => {
  test("draws one button per choice instead of Approve or Reject, and publishes the tapped position", async () => {
    const approvals = new MemoryStore();
    adoptPairing(approvals, APPROVALS_QR, T0, "phone");
    const row = { id: "appr-1", title: "Colour", body: "Pick", hasButtons: false, choices: ["Red", "<img src=x>"], receivedAt: Date.now() };
    const prefs = { [APPROVAL_KEY]: approvals.get(APPROVAL_KEY)!, [INBOX_KEY]: JSON.stringify([row]) };
    const published: string[] = [];
    const realFetch = globalThis.fetch;
    const graceTimer = { testTimer: true };
    const cleared: unknown[] = [];
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Promise(() => {});
      published.push(String(init.body));
      return Promise.resolve(new Response("{}"));
    }) as unknown as typeof fetch;
    try {
      await onDevice(
        prefs,
        "",
        async ({ press, labels, texts }) => {
          await press("Approvals");
          expect(labels()).toEqual(expect.arrayContaining(["Red", "<img src=x>", "Send"]));
          expect(labels()).not.toContain("Approve");
          await press("<img src=x>");
          expect(published.map((body) => decodeInbound(body))).toEqual([
            expect.objectContaining({ approvalId: "appr-1", kind: "option", index: 1 }),
          ]);
          expect(texts()).toContain("Answer sent, waiting for the Deck…");
        },
        {
          native: () => ({ shell: { startApprovalService: async () => {} } }),
          timers: {
            set: () => graceTimer,
            clear: (timer) => void cleared.push(timer),
          },
        }
      );
      expect(cleared.at(-1), "the shell's answer-grace timer is cleared before its test DOM is restored").toBe(graceTimer);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("a tapped notification opens its request on the selected Deck", () => {
  const ID = "0bc8cbab-3a77-440d-b5ea-d1bc649e2907";
  const target = { deckId: "deck-1", armEpoch: "arm1" };

  test("at launch, then again while the app is already open", async () => {
    await onDevice(savedDecks(2), ID, async ({ opened, tap }) => {
      expect(opened).toEqual([{ ...target, approvalId: ID }]);
      await tap("second-request");
      expect(opened).toEqual([
        { ...target, approvalId: ID },
        { ...target, approvalId: "second-request" },
      ]);
    });
  });

  test("an id from an Intent that the Deck would refuse opens nothing", async () => {
    await onDevice(savedDecks(2), "a&t=forged", async ({ opened, tap, shown }) => {
      await tap("x".repeat(65));
      expect(opened).toEqual([]);
      expect(shown()).toBe("");
    });
  });

  test("with no paired Deck nothing opens and nothing is reported", async () => {
    await onDevice({}, ID, ({ opened, shown }) => {
      expect(opened).toEqual([]);
      expect(shown()).toBe("");
    });
  });

  test("a native failure is shown in the shell", async () => {
    await onDevice(
      savedDecks(2),
      ID,
      ({ shown }) => {
        expect(shown()).toContain("bridge down");
      },
      { failure: new Error("bridge down") }
    );
  });

  describe("a listening service Android refused to start", () => {
    const REFUSED = "refused to start background listening";

    async function withFetch(fake: typeof fetch, body: () => Promise<void>): Promise<void> {
      const real = globalThis.fetch;
      globalThis.fetch = fake;
      try {
        await body();
      } finally {
        globalThis.fetch = real;
      }
    }
    const neverAnswers = (() => new Promise(() => {})) as unknown as typeof fetch;

    test("is shown when the refusal comes while the shell starts the service at launch", async () => {
      const store = new MemoryStore();
      adoptPairing(store, APPROVALS_QR, T0, "phone");
      await withFetch(neverAnswers, () =>
        onDevice(
          { [APPROVAL_KEY]: store.get(APPROVAL_KEY)! },
          "",
          ({ shown }) => {
            expect(shown()).toContain(REFUSED);
          },
          { native: (fire) => ({ shell: { startApprovalService: async () => fire("parastatesServiceRefused") } }) }
        )
      );
    });

    test("stays shown when it lands while the pairing is being sent, and a later attempt starts clean", async () => {
      await onDevice(
        {},
        "",
        async ({ press, fire, shown }) => {
          let refusing = true;
          const fake = (async (_url: string, init?: { method?: string }) => {
            if (init?.method !== "POST") return new Promise(() => {});
            if (refusing) fire("parastatesServiceRefused");
            return { ok: true };
          }) as unknown as typeof fetch;
          await withFetch(fake, async () => {
            await press("Approvals");
            await press("Scan the approvals QR");
            expect(shown()).toContain(REFUSED);
            expect(shown(), "a successful publish must not wipe the refusal").not.toContain("Pairing sent");
            refusing = false;
            await press("Unpair");
            await press("Scan the approvals QR");
            expect(shown(), "the refusal of one attempt must not silence the next one's success").toContain(
              "Pairing sent"
            );
          });
        },
        {
          native: scanning(APPROVALS_QR, {
            startApprovalService: async () => {},
            stopApprovalService: async () => {},
          }),
        }
      );
    });
  });
});

// A source scan: bun cannot import the Kotlin and the test run does not compile
// it, so a rename on one side would otherwise be silent.
describe("the Android side, read as text", () => {
  const read = (path: string) => readFileSync(new URL(`../desktop/mobile-shell/${path}`, import.meta.url), "utf8");
  // Commented-out code must not satisfy a scan.
  const kotlin = (name: string) =>
    read(`android/app/src/main/java/io/koryphaios/parastates/${name}.kt`).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const plugin = kotlin("ParastatesShellPlugin");
  const platform = read("src/platform.ts");

  function only(source: string, anchor: RegExp): string {
    const found = [...source.matchAll(anchor)];
    expect(found).toHaveLength(1);
    return found[0]![1]!;
  }

  function bodyAfter(source: string, marker: string): string {
    const at = source.indexOf(marker);
    expect(at, `${marker} must exist`).toBeGreaterThan(-1);
    return extractBracedBody(source, source.indexOf("{", at));
  }

  test("every plugin method the shell declares exists", () => {
    const declared = [...bodyAfter(platform, "ParastatesShell?: {").matchAll(/^\s+(\w+)\(/gm)].map((m) => m[1]!);
    const exposed = [...bodyAfter(plugin, "class ParastatesShellPlugin").matchAll(/@PluginMethod\s+fun (\w+)\(/g)].map(
      (m) => m[1]!
    );
    expect(declared).toContain("pairDeck");
    for (const method of declared) expect(exposed, `ParastatesShellPlugin must expose ${method}`).toContain(method);
  });

  test("the messages cover the native failure codes, no more and no fewer", () => {
    const body = bodyAfter(kotlin("CompanionEnrollment"), "enum class EnrollmentFailure");
    const names = body.match(/\b[A-Z][A-Z_]+\b/g) ?? [];
    expect(names).toContain("SERVER_PIN");
    const codes = names.map((name) => name.toLowerCase().replaceAll("_", "-"));
    // The pairing screen and the plugin add these to the enum's.
    codes.push("cancelled", "expired", "rejected", "not-admitted", "unsupported-webview");
    expect(Object.keys(NATIVE_ERROR_MESSAGES).sort()).toEqual(codes.sort());
  });

  test("the key the plugin resolves is the one the shell reads", () => {
    expect(only(plugin, /JSObject\(\)\.put\("(\w+)", approvalId\)/g)).toBe(
      only(platform, /return res\?\.(\w+) \?\? "";/g)
    );
  });

  const listenedBy = (fn: string) =>
    only(platform, new RegExp(`export function ${fn}\\(listener: \\(\\) => void\\): void \\{\\s*window\\.addEventListener\\("(\\w+)", listener\\)`, "g"));

  test("the event the activity fires is the one the shell listens for", () => {
    expect(only(kotlin("MainActivity"), /triggerWindowJSEvent\("(\w+)"\)/g)).toBe(listenedBy("onApprovalTap"));
  });

  test("the event the plugin fires on a refused service is the one the shell listens for", () => {
    expect(only(plugin, /triggerWindowJSEvent\("(\w+)"\)/g)).toBe(listenedBy("onApprovalServiceRefused"));
  });

  test("the plugin tells the shell about a refusal only through the service's callback, and drops it on destroy", () => {
    expect(
      bodyAfter(plugin, "override fun load()"),
      "without this assignment in load() the service refusal never reaches the WebView"
    ).toMatch(/ApprovalService\.onForegroundRefused = \{\s*bridge\.triggerWindowJSEvent\(/);
    expect(
      bodyAfter(plugin, "override fun handleOnDestroy()"),
      "a callback kept after destroy would call a dead bridge"
    ).toContain("ApprovalService.onForegroundRefused = null");
  });

  test("the activity a notification tap lands on is not exported", () => {
    const manifest = read("android/app/src/main/AndroidManifest.xml");
    const block = only(manifest, /(<activity\s+android:name="\.ApprovalTapActivity"[^>]*>)/g);
    expect(block, "any app could hand the shell an approval id through an exported ApprovalTapActivity").toContain(
      'android:exported="false"'
    );
  });

  test("the notification targets that activity with an immutable PendingIntent", () => {
    const service = kotlin("ApprovalService");
    const opening = "PendingIntent.getActivity(";
    expect(service.split(opening), "one PendingIntent opens the app from a notification").toHaveLength(2);
    const args = extractParenBody(service, service.indexOf(opening) + opening.length - 1, true);
    expect(args, "the approval id must enter through the non-exported activity").toContain(
      "Intent(this, ApprovalTapActivity::class.java)"
    );
    expect(args, "a mutable PendingIntent lets its holder rewrite the approval id").toContain(
      "PendingIntent.FLAG_IMMUTABLE"
    );
  });

  const CONNECTED_DEVICE_PREREQUISITES = [
    "BLUETOOTH_ADVERTISE",
    "BLUETOOTH_CONNECT",
    "BLUETOOTH_SCAN",
    "CHANGE_NETWORK_STATE",
    "CHANGE_WIFI_STATE",
    "CHANGE_WIFI_MULTICAST_STATE",
    "NFC",
    "TRANSMIT_IR",
    "UWB_RANGING",
    "RANGING",
  ];

  test("a connectedDevice service declares one of the permissions Android requires for that type", () => {
    const manifest = read("android/app/src/main/AndroidManifest.xml").replace(/<!--[\s\S]*?-->/g, "");
    expect(manifest, "the fixture must still declare a connectedDevice service").toMatch(
      /android:foregroundServiceType="connectedDevice"/
    );
    const declared = [...manifest.matchAll(/<uses-permission\s+android:name="android\.permission\.(\w+)"/g)].map(
      (m) => m[1]!
    );
    expect(
      declared.some((name) => CONNECTED_DEVICE_PREREQUISITES.includes(name)),
      "startForeground throws SecurityException for connectedDevice without one of these permissions"
    ).toBe(true);
  });

  test("a refused startForeground stops the service before the listener thread exists", () => {
    const service = kotlin("ApprovalService");
    const start = bodyAfter(service, "override fun onStartCommand(");
    const worker = start.indexOf("thread(");
    expect(worker).toBeGreaterThan(-1);
    expect(start.indexOf("try {"), "startForeground must be guarded before the worker thread starts").toBeGreaterThan(-1);
    expect(start.indexOf("try {")).toBeLessThan(worker);
    expect(start.split("startForeground(")).toHaveLength(2);
    expect(bodyAfter(start, "try {"), "the only startForeground call must sit inside the try").toContain("startForeground(");
    for (const exception of ["SecurityException", "IllegalStateException"]) {
      const handler = bodyAfter(start, `catch (e: ${exception})`);
      expect(handler, `${exception} must end in the refusal helper, not rethrow`).toContain("return refuseForeground(e)");
      expect(start.indexOf(`catch (e: ${exception})`)).toBeLessThan(worker);
    }
    const refusal = bodyAfter(service, "private fun refuseForeground(");
    const steps = ["Log.e(", "onForegroundRefused?.invoke()", "stopSelf()", "return START_NOT_STICKY"].map((step) =>
      refusal.indexOf(step)
    );
    expect(steps, "refusal must trace, tell the shell, stop the service, then not be redelivered").not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  test("the exported activity reads nothing from its Intent", () => {
    expect(
      kotlin("MainActivity"),
      "MainActivity is exported: an approval id read from its Intent can come from any app"
    ).not.toMatch(/\bget\w*Extras?\b|\bextras\b/);
  });
});
