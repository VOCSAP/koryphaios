// The seam between the shell's logic and the device.
//
// Everything native is reached through this file. The Android SDK is not present
// in the CI/dev container, so what a plain browser can do has a fallback here.
// What it cannot (holding the device key for a Deck, a foreground service
// surviving Doze) is a capability the app reads, and degraded gracefully.

import type { CompanionQrEndpoint } from "../../src/shared/companion-pairing.ts";
import { countV1Hosts, DECKS_KEY, SELECTED_DECK_KEY, V1_HOSTS_KEY, V1_KEYS } from "./paired-hosts.ts";
import type { KeyValueStore } from "./storage.ts";
import { MemoryStore } from "./storage.ts";

/** What a scanned code says about the Deck to enrol at. */
export interface PairDeckRequest {
  deckId: string;
  armEpoch: string;
  endpoints: CompanionQrEndpoint[];
  token: string;
}

/** The Deck that admitted this phone, and the one the phone dropped to make room for it. */
export interface PairDeckAnswer {
  deckId: string;
  armEpoch: string;
  evictedDeckId?: string;
}

/** What the native side learned of an admitted Deck; counters come with a reading only. */
export type DeckSummaryAnswer =
  | {
      state: "reading";
      session: "active" | "inactiveShell" | "inactive";
      working: number;
      idle: number;
      unknown: number;
      background: number;
      waiting: number;
      unread: number;
    }
  | { state: "unreachable" | "certChanged" | "notPaired" };

interface CapacitorPlugins {
  Preferences?: {
    get(o: { key: string }): Promise<{ value: string | null }>;
    set(o: { key: string; value: string }): Promise<void>;
    remove(o: { key: string }): Promise<void>;
  };
  /**
   * `@capacitor/barcode-scanner`.
   *
   * The name matters and is not the package name: the plugin calls
   * `registerPlugin("CapacitorBarcodeScanner", …)`, so that — not
   * `BarcodeScanner` — is the key it lands under in the registry. Getting it
   * wrong is silent: the lookup returns `undefined` and `scanQr` falls back to
   * `prompt()` forever, on a device as in a browser.
   */
  CapacitorBarcodeScanner?: {
    scanBarcode(o: { hint: number }): Promise<{ ScanResult?: string }>;
  };
  /** Our own plugin, ParastatesShellPlugin. Absent in a browser. */
  ParastatesShell?: {
    startApprovalService(o: { server: string; topic: string; token: string }): Promise<void>;
    stopApprovalService(): Promise<void>;
    pairDeck(o: PairDeckRequest): Promise<PairDeckAnswer>;
    openHost(o: { deckId: string; armEpoch: string; approvalId?: string }): Promise<void>;
    deckSummary(o: { deckId: string; armEpoch: string }): Promise<DeckSummaryAnswer>;
    forgetDeck(o: { deckId: string }): Promise<void>;
    resetDeviceKey(): Promise<void>;
    deviceName(): Promise<{ name: string }>;
    takeApprovalId(): Promise<{ approvalId: string }>;
  };
}

declare global {
  interface Window {
    Capacitor?: { Plugins?: CapacitorPlugins };
  }
}

function plugins(): CapacitorPlugins {
  return (typeof window !== "undefined" && window.Capacitor?.Plugins) || {};
}

/**
 * A synchronous store backed by an async one.
 *
 * Capacitor Preferences is promise-based, so the app hydrates once at start-up
 * and writes through afterwards. Keeping the seam synchronous is what lets the
 * state modules be plain functions over a snapshot instead of a chain of
 * awaits — and what makes them testable with a Map.
 *
 * A key whose read failed is not an absent key: it takes no write until it has
 * been read, or the first write would replace what the device still holds.
 */
export class WriteThroughStore implements KeyValueStore {
  private readonly memory = new MemoryStore();
  /** Keys whose value on the device is unknown. */
  readonly unread = new Set<string>();

  constructor(
    private readonly read: (key: string) => Promise<string | null>,
    private readonly flush: (key: string, value: string | null) => void
  ) {}

  async load(keys: Iterable<string>): Promise<void> {
    for (const key of [...keys]) {
      try {
        const value = await this.read(key);
        if (value !== null) this.memory.set(key, value);
        this.unread.delete(key);
      } catch (e) {
        this.unread.add(key);
        console.warn(`parastates: could not read "${key}"`, e);
      }
    }
  }

  get(key: string): string | null {
    return this.memory.get(key);
  }

  set(key: string, value: string): void {
    if (this.unread.has(key)) return;
    this.memory.set(key, value);
    this.flush(key, value);
  }

  remove(key: string): void {
    if (this.unread.has(key)) return;
    this.memory.remove(key);
    this.flush(key, null);
  }
}

const KNOWN_KEYS = [
  DECKS_KEY,
  SELECTED_DECK_KEY,
  "koryphaios.approvals.pairing",
  "koryphaios.approvals.inbox",
];

/** Hydrate the store: Capacitor Preferences on device, localStorage in a browser. */
export async function openStore(onWriteError: (key: string) => void): Promise<WriteThroughStore> {
  const storage = rawStorage();
  const store = storage
    ? new WriteThroughStore(storage.get, (key, value) => {
        void (value === null ? storage.remove(key) : storage.set(key, value)).catch(() => onWriteError(key));
      })
    : new WriteThroughStore(
        async () => null,
        () => undefined
      );
  await store.load(KNOWN_KEYS);
  return store;
}

/** The device's storage itself, where a failure rejects instead of being absorbed. */
function rawStorage(): {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
} | null {
  const prefs = plugins().Preferences;
  if (prefs) {
    return {
      get: async (key) => (await prefs.get({ key })).value,
      set: (key, value) => prefs.set({ key, value }),
      remove: (key) => prefs.remove({ key }),
    };
  }
  if (typeof localStorage === "undefined") return null;
  return {
    get: async (key) => localStorage.getItem(key),
    set: async (key, value) => localStorage.setItem(key, value),
    remove: async (key) => localStorage.removeItem(key),
  };
}

export interface V1Erasure {
  /** At least one v1 key held a value, or could not be read to tell. */
  found: boolean;
  /** Decks the v1 list named, or null when that is not known. */
  hosts: number | null;
  /** A key could not be read or removed: a secret may remain. */
  failed: boolean;
}

/**
 * Erase the URL pairing. Its values are secrets, so every key is removed and
 * awaited, whether or not it could be seen.
 */
export async function eraseV1Pairing(): Promise<V1Erasure> {
  const storage = rawStorage();
  const erasure: V1Erasure = { found: false, hosts: null, failed: false };
  if (!storage) return erasure;
  for (const key of V1_KEYS) {
    try {
      const value = await storage.get(key);
      if (value !== null) erasure.found = true;
      if (key === V1_HOSTS_KEY) erasure.hosts = countV1Hosts(value);
    } catch (e) {
      erasure.failed = true;
      // It may have held the old pairing, and the removal below loses the evidence.
      erasure.found = true;
      console.warn(`companion: could not read "${key}"`, e);
    }
    try {
      await storage.remove(key);
    } catch (e) {
      erasure.failed = true;
      console.warn(`companion: could not erase "${key}"`, e);
    }
  }
  return erasure;
}

/**
 * Inlined rather than imported from the plugin, whose enum would pull
 * html5-qrcode (its web implementation) into an otherwise 15 KB bundle.
 * The hint crosses to Kotlin as an ordinal into OSBARCScannerHint, an enum of a
 * prebuilt AAR: 0 is QR_CODE, 17 is UNKNOWN, which also decodes the 1D formats
 * (UPC_E, CODABAR) that a QR's modules get misread as. A wrong ordinal selects
 * another format and the QR never scans, on device only: re-verify the ordinal
 * when the plugin version changes. 0 is falsy: never route it through
 * `hint || default`.
 */
const BARCODE_HINT_QR_CODE = 0;

/**
 * Scan a QR. Falls back to a prompt so both pairing flows can be walked
 * through in a browser with no camera.
 */
export async function scanQr(message: string): Promise<string | null> {
  const scanner = plugins().CapacitorBarcodeScanner;
  if (scanner) {
    try {
      const res = await scanner.scanBarcode({ hint: BARCODE_HINT_QR_CODE });
      return res?.ScanResult ?? null;
    } catch {
      // A cancelled scan is not an error worth surfacing.
      return null;
    }
  }
  return typeof prompt === "function" ? prompt(message) : null;
}

export async function deviceName(): Promise<string> {
  try {
    const name = await plugins().ParastatesShell?.deviceName();
    if (name?.name) return name.name;
  } catch {
    /* fall through */
  }
  return "phone";
}

/**
 * The approval a notification tap asked for, "" when there is none.
 *
 * The native side hands it over once, and only while the app is unlocked. The
 * value comes from an Intent any app can send, so the caller validates it.
 */
export async function takeApprovalId(): Promise<string> {
  const res = await plugins().ParastatesShell?.takeApprovalId();
  return res?.approvalId ?? "";
}

/** Called when the native side has an approval to hand over to a running shell. */
export function onApprovalTap(listener: () => void): void {
  window.addEventListener("parastatesApproval", listener);
}

/** Called when Android refused to start the listening service after `startApprovalService` returned. */
export function onApprovalServiceRefused(listener: () => void): void {
  window.addEventListener("parastatesServiceRefused", listener);
}

/**
 * Ask the native side to keep listening while the screen is off.
 *
 * This is the piece a browser cannot have: Doze suspends network access and
 * ignores wakelocks, so passive listening needs a foreground service with a
 * declared type. `dataSync` is capped at 6 h/24 h since Android 15, hence the
 * service declares `connectedDevice`. When the plugin is
 * absent the app still works — in the foreground only, which is the honest
 * degradation rather than a silent one.
 */
export async function startApprovalService(o: {
  server: string;
  topic: string;
  token: string;
}): Promise<boolean> {
  const shell = plugins().ParastatesShell;
  if (!shell) return false;
  try {
    await shell.startApprovalService(o);
    return true;
  } catch {
    return false;
  }
}

export async function stopApprovalService(): Promise<void> {
  try {
    await plugins().ParastatesShell?.stopApprovalService();
  } catch {
    /* nothing to stop */
  }
}

/** A Deck only admits a device key, which a plain browser cannot hold. */
export function hasNativeShell(): boolean {
  return plugins().ParastatesShell !== undefined;
}

/** Runs the native pairing screen; rejects with a `code` unless the Deck admitted this phone. */
export async function pairDeck(o: PairDeckRequest): Promise<PairDeckAnswer> {
  return plugins().ParastatesShell!.pairDeck(o);
}

/**
 * Show an admitted Deck. Resolves once the viewer is launched: what goes wrong
 * after that (certificate, unreachable Deck) is not reported back.
 */
export async function openHost(o: { deckId: string; armEpoch: string; approvalId?: string }): Promise<void> {
  await plugins().ParastatesShell!.openHost(o);
}

/** Asks an admitted Deck how it is doing, through the native key; the page never sees a credential. */
export async function deckSummary(o: { deckId: string; armEpoch: string }): Promise<DeckSummaryAnswer> {
  return plugins().ParastatesShell!.deckSummary(o);
}

export async function forgetDeck(deckId: string): Promise<void> {
  await plugins().ParastatesShell!.forgetDeck({ deckId });
}

/** Deletes the device key and every admission: each Deck has to be paired again. */
export async function resetDeviceKey(): Promise<void> {
  await plugins().ParastatesShell!.resetDeviceKey();
}
