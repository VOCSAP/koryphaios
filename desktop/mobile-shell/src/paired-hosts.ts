// COMPANION: the Decks that admitted this phone, kept apart from the approvals
// pairing (broker+ntfy) so losing one never costs the operator the other.
// An entry is the public description of a Deck: its id, its arm and where it
// answers. The pairing token is never stored, and what a Deck grants stays on
// the native side.

import { isPrivateHost } from "../../../shared/net.ts";
import {
  companionQrLabel,
  parseCompanionQrV2Json,
  upsertCompanionDeck,
  type CompanionDeckDescriptor,
  type CompanionQrLabel,
  type CompanionQrV2,
} from "../../src/shared/companion-pairing.ts";
import type { DeckSummaryAnswer } from "./platform.ts";
import { readJson, writeJson, type KeyValueStore } from "./storage.ts";

export const DECKS_KEY = "koryphaios.companion.decks";
export const SELECTED_DECK_KEY = "koryphaios.companion.deck";

/** Keys of the URL pairing, which no Deck accepts. They hold secrets, so they are erased. */
export const V1_HOSTS_KEY = "koryphaios.companion.hosts";
export const V1_KEYS = [
  V1_HOSTS_KEY,
  "koryphaios.companion.selected",
  "koryphaios.companion.lastcred",
  "koryphaios.companion.lastpin",
] as const;

export interface PairedDeck extends CompanionDeckDescriptor {
  /** Display only: the descriptor alone says which Deck this is. */
  label?: CompanionQrLabel;
  addedAt: number;
}

export interface DecksState {
  decks: PairedDeck[];
  /** deckId of the selected entry, or "" when none. */
  selected: string;
}

function isPairedDeck(x: unknown): x is PairedDeck {
  if (!x || typeof x !== "object") return false;
  const d = x as Partial<PairedDeck>;
  const origin = Array.isArray(d.endpoints) ? d.endpoints[0]?.origin : undefined;
  return (
    typeof d.deckId === "string" &&
    typeof d.armEpoch === "string" &&
    typeof d.addedAt === "number" &&
    typeof origin === "string" &&
    URL.canParse(origin)
  );
}

export function loadDecks(store: KeyValueStore): DecksState {
  const raw = readJson<unknown>(store, DECKS_KEY, []);
  const decks = Array.isArray(raw) ? raw.filter(isPairedDeck) : [];
  const selected = store.get(SELECTED_DECK_KEY) ?? "";
  return {
    decks,
    selected: decks.some((d) => d.deckId === selected) ? selected : (decks[0]?.deckId ?? ""),
  };
}

function persist(store: KeyValueStore, state: DecksState): DecksState {
  writeJson(store, DECKS_KEY, state.decks);
  store.set(SELECTED_DECK_KEY, state.selected);
  return state;
}

export function selectedDeck(state: DecksState): PairedDeck | null {
  return state.decks.find((d) => d.deckId === state.selected) ?? null;
}

export function selectDeck(store: KeyValueStore, deckId: string): DecksState {
  const state = loadDecks(store);
  if (!state.decks.some((d) => d.deckId === deckId)) return state;
  return persist(store, { decks: state.decks, selected: deckId });
}

export function removeDeck(store: KeyValueStore, deckId: string): DecksState {
  const state = loadDecks(store);
  const decks = state.decks.filter((d) => d.deckId !== deckId);
  const selected = state.selected === deckId ? (decks[0]?.deckId ?? "") : state.selected;
  return persist(store, { decks, selected });
}

export function clearDecks(store: KeyValueStore): void {
  store.remove(DECKS_KEY);
  store.remove(SELECTED_DECK_KEY);
}

const addressOf = (deck: PairedDeck): string => new URL(deck.endpoints[0]!.origin).host;

/** The stored label as a Deck could have written it, or undefined. */
function shownLabel(deck: PairedDeck): CompanionQrLabel | undefined {
  const { project, host } = (deck.label ?? {}) as Partial<Record<keyof CompanionQrLabel, unknown>>;
  return typeof project === "string" && typeof host === "string" ? companionQrLabel(project, host) : undefined;
}

/** The name an entry is listed by: its project, or its address when the code named none. */
export function deckLabel(deck: PairedDeck): string {
  return shownLabel(deck)?.project ?? addressOf(deck);
}

/** The machine and address under a project name; "" when the name is already the address. */
export function deckWhere(deck: PairedDeck): string {
  const label = shownLabel(deck);
  return label ? `${label.host} · ${addressOf(deck)}` : "";
}

// isPrivateHost also accepts local names, and any host on the LAN can answer for
// a .local one: a scanned code is judged on an IP literal only.
function isPrivateIpOrigin(origin: string): boolean {
  const host = new URL(origin).hostname;
  const literal = host.startsWith("[") || /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
  return literal && isPrivateHost(host);
}

export type CompanionCode =
  | { ok: true; qr: CompanionQrV2 }
  | { ok: false; reason: "outdated" | "invalid" | "not-private" };

/**
 * HOSTILE INPUT: bytes off a camera, and whoever printed them decides which
 * server confirms this phone. Only a private address is ever handed on.
 */
export function readCompanionCode(raw: string): CompanionCode {
  const text = raw.trim();
  // A Deck older than the v2 code shows a URL carrying its token.
  if (text.startsWith("https://")) return { ok: false, reason: "outdated" };
  const parsed = parseCompanionQrV2Json(text);
  if (!parsed.ok) return { ok: false, reason: "invalid" };
  if (!parsed.qr.endpoints.every((e) => isPrivateIpOrigin(e.origin))) return { ok: false, reason: "not-private" };
  return { ok: true, qr: parsed.qr };
}

/** One arm shows one code, so the same arm with other endpoints is not the Deck that was saved. */
export function conflictsWithSaved(state: DecksState, qr: CompanionQrV2): boolean {
  const known = state.decks.filter((d) => d.deckId === qr.deckId);
  return known.length > 0 && upsertCompanionDeck(known, qr) === null;
}

/**
 * Save a Deck that just admitted this phone. The native side alone decides what
 * it dropped to make room: only that entry goes, and it is returned. The caller
 * has ruled out [conflictsWithSaved].
 */
export function recordDeck(
  store: KeyValueStore,
  qr: CompanionQrV2,
  now: number,
  evictedDeckId?: string
): PairedDeck | null {
  const { decks } = loadDecks(store);
  const known = decks.find((d) => d.deckId === qr.deckId);
  const evicted = decks.find((d) => d.deckId === evictedDeckId && d.deckId !== qr.deckId) ?? null;
  const kept = decks.filter((d) => d !== evicted);
  const next = upsertCompanionDeck(kept, qr, kept.length + 1)!;
  persist(store, {
    decks: next.map((d) =>
      d.deckId === qr.deckId ? { ...d, label: qr.label, addedAt: known?.addedAt ?? now } : (d as PairedDeck)
    ),
    selected: qr.deckId,
  });
  return evicted;
}

/** Decks named by a stored v1 list, or null when it does not read as a list. */
export function countV1Hosts(raw: string | null): number | null {
  if (raw === null) return null;
  try {
    const hosts: unknown = JSON.parse(raw);
    return Array.isArray(hosts) ? hosts.length : null;
  } catch {
    // The key is erased either way, only the count is lost. The parse error
    // quotes the stored text, secrets included, so it is not logged.
    return null;
  }
}

const exchangeFailed = (code: string) =>
  `The Deck and this phone could not complete the exchange (${code}). Update both, then scan again.`;

/**
 * Text for every code the native side rejects with. `cancelled` is the
 * operator's own gesture and says nothing.
 */
export const NATIVE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  cancelled: "",
  expired: "The Deck did not confirm in time. Show a new code on the Deck and scan it.",
  rejected: "The Deck rejected this phone.",
  "not-admitted": "This Deck no longer admits this phone. Scan its code again.",
  "bad-token": "This code was already used or has expired. Scan the code the Deck shows now.",
  "not-armed": "The Deck is not accepting pairing. Reopen its Companion dialog and scan again.",
  locked: "Too many attempts. Wait a few minutes before trying again.",
  busy: "The Deck is busy with other attempts. Try again shortly.",
  full: "The Deck has too many pairings waiting. Try again shortly.",
  "server-pin": "The certificate at that address is not the one in the code. Nothing was sent.",
  identity: "This phone's key cannot be used. Reset it below, then pair each Deck again.",
  network: "Could not reach the Deck. Check that both are on the same network.",
  "forbidden-address": "The Deck refuses connections from this phone's address.",
  "unsupported-webview": "Android System WebView is too old to show a Deck. Update it.",
  "bad-request": exchangeFailed("bad-request"),
  "bad-identity": exchangeFailed("bad-identity"),
  "no-client-certificate": exchangeFailed("no-client-certificate"),
  "too-large": exchangeFailed("too-large"),
  internal: exchangeFailed("internal"),
  mismatch: exchangeFailed("mismatch"),
  malformed: exchangeFailed("malformed"),
  "unexpected-status": exchangeFailed("unexpected-status"),
  unexpected: exchangeFailed("unexpected"),
};

/** How often a visible Companion screen asks each Deck how it is doing. */
export const SUMMARY_INTERVAL_MS = 15_000;

export interface DeckReading {
  session: "active" | "inactiveShell" | "inactive";
  waiting: number;
  unread: number;
}

/** What the phone last learned of a Deck: its health now, and the last reading it ever had. */
export interface DeckSeen {
  health: "reading" | "unreachable" | "certChanged" | "notPaired";
  last: { reading: DeckReading; at: number } | null;
}

/** An unreachable Deck keeps its last reading; any other answer replaces what was known. */
export function seenAfter(previous: DeckSeen | undefined, answer: DeckSummaryAnswer, now: number): DeckSeen {
  if (answer.state === "reading") {
    const { session, waiting, unread } = answer;
    return { health: "reading", last: { reading: { session, waiting, unread }, at: now } };
  }
  return { health: answer.state, last: answer.state === "unreachable" ? (previous?.last ?? null) : null };
}

export interface DeckBadges {
  session: { kind: "active" | "inactive" | "shell" | "unreachable" | "alert"; text: string } | null;
  mail: string | null;
  /** Under a stale reading, when it was taken. */
  since: string;
}

export function ageText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

const SESSION_BADGE = {
  active: { kind: "active", text: "active" },
  inactiveShell: { kind: "shell", text: "inactive, a shell is running" },
  inactive: { kind: "inactive", text: "inactive" },
} as const;

/** What a Deck row shows. The mail badge is absent at 0; a stale reading is dated, never presented as current. */
export function deckBadges(seen: DeckSeen | undefined, now: number): DeckBadges {
  if (!seen) return { session: null, mail: null, since: "" };
  if (seen.health === "certChanged") return { session: { kind: "alert", text: "certificate changed" }, mail: null, since: "" };
  if (seen.health === "notPaired") return { session: { kind: "alert", text: "no longer paired" }, mail: null, since: "" };
  const reading = seen.last?.reading;
  const waiting = reading ? reading.waiting + reading.unread : 0;
  const mail = waiting > 0 ? `Inbox ${waiting}` : null;
  if (seen.health === "reading" && reading) return { session: SESSION_BADGE[reading.session], mail, since: "" };
  const since = seen.last ? `last seen ${SESSION_BADGE[seen.last.reading.session].text}, ${ageText(now - seen.last.at)}` : "";
  return { session: { kind: "unreachable", text: "unreachable" }, mail, since };
}

/** What to tell the operator about a failed native call; "" when there is nothing to say. */
export function nativeErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && Object.hasOwn(NATIVE_ERROR_MESSAGES, code)) return NATIVE_ERROR_MESSAGES[code]!;
  const detail = error instanceof Error ? error.message : String(error);
  return typeof code === "string" ? `Failed (${code}): ${detail}` : `Failed: ${detail}`;
}
