// Deliberately tiny and framework-free: this shell embeds no application UI
// itself. The native viewer shows the Deck-served renderer, so only what
// cannot come from a host lives here: the Deck picker and the approvals
// screen, which must work with no Deck reachable at all.
// The free-text answer box exists because an ntfy action button carries a fixed
// body, so approve/reject work as buttons but a free-form reply cannot.
// All decision logic lives in the sibling modules; this file is wiring and DOM
// only.

import {
  acceptsFreeText,
  answerRequest,
  awaitingBroker,
  INBOX_KEY,
  loadInbox,
  nextGraceDelay,
  receive,
  saveInbox,
  type NtfyMessage,
  type PendingApproval,
} from "./approval-inbox.ts";
import {
  adoptPairing,
  answerBody,
  APPROVAL_KEY,
  confirmPairing,
  forgetPairing,
  loadPairing,
  pairingBody,
  type ApprovalPairing,
} from "./approval-pairing.ts";
import { publish, subscribe, type Subscription } from "./ntfy-client.ts";
import {
  clearDecks,
  conflictsWithSaved,
  deckBadges,
  deckLabel,
  deckWhere,
  DECKS_KEY,
  SELECTED_DECK_KEY,
  loadDecks,
  NATIVE_ERROR_MESSAGES,
  nativeErrorText,
  readCompanionCode,
  recordDeck,
  removeDeck,
  seenAfter,
  selectDeck,
  selectedDeck,
  SUMMARY_INTERVAL_MS,
  type CompanionCode,
  type DeckSeen,
  type PairedDeck,
} from "./paired-hosts.ts";
import {
  deckSummary,
  deviceName,
  eraseV1Pairing,
  forgetDeck,
  hasNativeShell,
  onApprovalServiceRefused,
  onApprovalTap,
  openHost,
  openStore,
  pairDeck,
  resetDeviceKey,
  scanQr,
  startApprovalService,
  stopApprovalService,
  takeApprovalId,
  type DeckSummaryAnswer,
  type WriteThroughStore,
} from "./platform.ts";
import { isDeepLinkApprovalId } from "../../src/shared/companion.ts";
import { COMPANION_MAX_DECKS } from "../../src/shared/companion-pairing.ts";

type Mode = "companion" | "approvals";

export interface MobileShellTimers {
  set: (callback: () => void, delay: number) => unknown;
  clear: (timer: unknown) => void;
}

export interface MobileShellBootOptions {
  timers?: MobileShellTimers;
}

const DEFAULT_TIMERS: MobileShellTimers = {
  set: (callback, delay) => setTimeout(callback, delay),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

let store: WriteThroughStore;
let mode: Mode = "companion";
let pending: PendingApproval[] = [];
let pairing: ApprovalPairing | null = null;
let stream: Subscription | null = null;
let device = "phone";
let notice = "";
/** Set by the native refusal, which can land while a later step is still awaiting a notice of its own. */
let approvalServiceRefused = false;
let timers = DEFAULT_TIMERS;
let graceTimer: unknown;
/** Set once the v1 pairing is gone; kept until a Deck is paired. */
let upgradeNotice = "";
/** True while a v1 key may still hold a secret: Companion stays off until a retry clears it. */
let v1Blocked = false;
let v1Found = false;
let v1Hosts: number | null = null;
let pairingInFlight = false;
let resetAsked = false;
let seen: Record<string, DeckSeen> = {};
let summaryTimer: unknown;
/** The Decks being asked, "" when nothing is: a change of it restarts the asking, no change leaves it alone. */
let summaryWatch = "";
/** Bumped at every stop, so that an answer which lands after one is dropped. */
let summaryRun = 0;

const $ = (id: string): HTMLElement => document.getElementById(id)!;

function setNotice(text: string): void {
  notice = text;
  render();
}

// A feature whose stored state could not be read is off: acting on it would take
// that state for empty.
const COMPANION_KEYS = [DECKS_KEY, SELECTED_DECK_KEY];
const APPROVAL_KEYS = [APPROVAL_KEY, INBOX_KEY];
const unread = (keys: string[]): boolean => keys.some((key) => store.unread.has(key));
const companionOff = (): boolean => v1Blocked || unread(COMPANION_KEYS);
const approvalsOff = (): boolean => unread(APPROVAL_KEYS);

/** Try again what storage refused, and resume what was waiting on it. */
async function retryStorage(): Promise<void> {
  const approvalsWereOff = approvalsOff();
  if (v1Blocked) await eraseV1();
  await store.load(store.unread);
  if (approvalsWereOff && !approvalsOff()) {
    pairing = loadPairing(store);
    await startStream();
  }
  render();
}

// ---------------------------------------------------------------------------
// Companion mode
// ---------------------------------------------------------------------------

const V1_BLOCKED = "The old Deck pairing could not be erased from this phone, so Companion is off.";

async function eraseV1(): Promise<void> {
  const erasure = await eraseV1Pairing();
  v1Found ||= erasure.found;
  v1Hosts ??= erasure.hosts;
  v1Blocked = erasure.failed;
  if (v1Blocked || !v1Found) return;
  upgradeNotice = v1Hosts
    ? `Deck pairing changed: ${v1Hosts} saved Deck(s) were removed. Scan each one again.`
    : "Deck pairing changed: the old pairing was removed. Scan each Deck again.";
}

const CODE_REFUSALS: Record<Extract<CompanionCode, { ok: false }>["reason"], string> = {
  outdated: "This Deck shows an old-style code. Update Koryphaios on the computer, then scan again.",
  invalid: "That QR is not a Parastates companion code.",
  "not-private": "That code points outside your private network. It was not used.",
};

async function pairScanned(raw: string): Promise<void> {
  const code = readCompanionCode(raw);
  if (!code.ok) {
    setNotice(CODE_REFUSALS[code.reason]);
    return;
  }
  const { qr } = code;
  if (conflictsWithSaved(loadDecks(store), qr)) {
    setNotice("This code does not match the Deck already saved. Forget that Deck, then scan again.");
    return;
  }
  const admitted = await pairDeck({
    deckId: qr.deckId,
    armEpoch: qr.armEpoch,
    endpoints: qr.endpoints,
    token: qr.token,
  });
  if (admitted.deckId !== qr.deckId || admitted.armEpoch !== qr.armEpoch) {
    notice = NATIVE_ERROR_MESSAGES.mismatch!;
    return;
  }
  const evicted = recordDeck(store, qr, Date.now(), admitted.evictedDeckId);
  upgradeNotice = "";
  notice = [
    evicted ? `The phone dropped its oldest Deck (${deckLabel(evicted)}) to make room.` : "",
    loadDecks(store).decks.length > COMPANION_MAX_DECKS
      ? "This list holds more Decks than the phone keeps. Forget the ones you no longer use."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

async function scanCompanion(): Promise<void> {
  if (pairingInFlight) return;
  pairingInFlight = true;
  render();
  try {
    const raw = await scanQr("Paste the companion code shown by the Deck");
    if (raw) await pairScanned(raw);
  } catch (e) {
    const text = nativeErrorText(e);
    if (text) notice = text;
  } finally {
    pairingInFlight = false;
    render();
  }
}

async function open(deck: PairedDeck, approvalId = ""): Promise<void> {
  if (companionOff()) return;
  selectDeck(store, deck.deckId);
  try {
    await openHost({
      deckId: deck.deckId,
      armEpoch: deck.armEpoch,
      ...(isDeepLinkApprovalId(approvalId) ? { approvalId } : {}),
    });
    render();
  } catch (e) {
    setNotice(nativeErrorText(e));
  }
}

async function forget(deck: PairedDeck): Promise<void> {
  try {
    await forgetDeck(deck.deckId);
    removeDeck(store, deck.deckId);
    render();
  } catch (e) {
    setNotice(`Could not forget this Deck. ${nativeErrorText(e)}`);
  }
}

async function resetKey(): Promise<void> {
  resetAsked = false;
  try {
    await resetDeviceKey();
    clearDecks(store);
    setNotice("Key deleted. Scan each Deck again.");
  } catch (e) {
    setNotice(`Could not delete the key. ${nativeErrorText(e)}`);
  }
}

async function openTappedApproval(): Promise<void> {
  try {
    const approvalId = await takeApprovalId();
    if (!isDeepLinkApprovalId(approvalId)) return;
    const deck = selectedDeck(loadDecks(store));
    if (deck) await open(deck, approvalId);
  } catch (e) {
    setNotice(`Could not open the request: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const summaryVisible = (): boolean => mode === "companion" && !document.hidden && !companionOff() && hasNativeShell();

function stopSummaries(): void {
  if (summaryTimer !== undefined) timers.clear(summaryTimer);
  summaryTimer = undefined;
  summaryWatch = "";
  summaryRun += 1;
}

async function askDeck(deck: PairedDeck): Promise<DeckSummaryAnswer> {
  try {
    return await deckSummary({ deckId: deck.deckId, armEpoch: deck.armEpoch });
  } catch (e) {
    console.warn(`companion: could not ask Deck ${deck.deckId} how it is doing`, e);
    return { state: "unreachable" };
  }
}

const seenKey = (deck: PairedDeck): string => `${deck.deckId}:${deck.armEpoch}`;

/** Each Deck's badge follows its own answer; the next round is armed before any is awaited, so no Deck sets the pace. */
function pollSummaries(run: number, decks: PairedDeck[]): void {
  summaryTimer = timers.set(() => pollSummaries(run, loadDecks(store).decks), SUMMARY_INTERVAL_MS);
  for (const deck of decks) {
    void askDeck(deck).then((answer) => {
      if (run !== summaryRun) return;
      seen[seenKey(deck)] = seenAfter(seen[seenKey(deck)], answer, Date.now());
      render();
    });
  }
}

/** Asks the paired Decks while the Companion screen is on show, and not otherwise: nothing runs in the background. */
function syncSummaries(): void {
  const all = loadDecks(store).decks;
  const paired = new Set(all.map(seenKey));
  seen = Object.fromEntries(Object.entries(seen).filter(([key]) => paired.has(key)));
  const decks = summaryVisible() ? all : [];
  const watch = decks.map((deck) => `${deck.deckId}:${deck.armEpoch}`).join("|");
  if (watch === summaryWatch) return;
  stopSummaries();
  if (decks.length === 0) return;
  summaryWatch = watch;
  pollSummaries(summaryRun, decks);
}

// ---------------------------------------------------------------------------
// Approvals mode
// ---------------------------------------------------------------------------

async function scanApprovals(): Promise<void> {
  const raw = await scanQr("Paste the pairing payload from Settings > Notifications");
  if (!raw) return;
  const adopted = adoptPairing(store, raw, Date.now(), device);
  if (!adopted) {
    setNotice("That QR is not a Parastates approvals code.");
    return;
  }
  pairing = adopted;
  await startStream();
  // Announce ourselves: the broker binds the topic to this operator on it.
  const sent = await publish(pairing, pairingBody(pairing), { onError: setNotice });
  setNotice(sent && !approvalServiceRefused ? "Pairing sent — waiting for confirmation." : notice);
  render();
}

async function startStream(): Promise<void> {
  stream?.stop();
  stream = null;
  if (!pairing) return;
  approvalServiceRefused = false;
  pending = loadInbox(store, Date.now());
  stream = subscribe(pairing, onMessage, { onError: setNotice });
  // Passive listening with the screen off needs the native service; without
  // it the app still works, in the foreground only.
  await startApprovalService({
    server: pairing.server,
    topic: pairing.topic_notif,
    token: pairing.token,
  });
}

function onMessage(msg: NtfyMessage): void {
  const step = receive(pending, msg, Date.now(), pairing?.confirmed ?? true);
  if (!step) return;
  if (step.confirmsPairing && pairing) pairing = confirmPairing(store) ?? pairing;
  if (step.notice !== null) notice = step.notice;
  if (step.pending) {
    pending = step.pending;
    saveInbox(store, pending);
  }
  render();
}

async function answer(
  approval: PendingApproval,
  kind: "allow" | "deny" | "text" | "option",
  text = "",
  index?: number
): Promise<void> {
  const paired = pairing;
  if (!paired) return;
  const inbox = {
    get: () => pending,
    set: (next: PendingApproval[]) => {
      pending = next;
      saveInbox(store, next);
    },
  };
  const sent = await answerRequest(
    approval.id,
    () => publish(paired, answerBody(paired, approval.id, kind, text, index), { onError: setNotice }),
    inbox,
    Date.now
  );
  if (!sent) return;
  setNotice("Sent.");
}

async function unpair(): Promise<void> {
  stream?.stop();
  stream = null;
  await stopApprovalService();
  forgetPairing(store);
  pairing = null;
  pending = [];
  saveInbox(store, pending);
  setNotice("");
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function el(tag: string, className = "", text = ""): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  // textContent, never innerHTML: titles and questions are written by an
  // AGENT, and the phone is the last place that string is displayed.
  if (text) node.textContent = text;
  return node;
}

function renderKeyReset(root: HTMLElement): void {
  if (!resetAsked) {
    const ask = el("button", "danger", "Reset this phone's key") as HTMLButtonElement;
    ask.onclick = () => {
      resetAsked = true;
      render();
    };
    root.append(ask);
    return;
  }
  root.append(el("p", "hint", "Every Deck will have to be paired again."));
  const row = el("div", "row");
  const confirm = el("button", "danger", "Delete the key") as HTMLButtonElement;
  confirm.onclick = () => void resetKey();
  const cancel = el("button", "", "Cancel") as HTMLButtonElement;
  cancel.onclick = () => {
    resetAsked = false;
    render();
  };
  row.append(confirm, cancel);
  root.append(row);
}

function renderRetry(root: HTMLElement): void {
  const retry = el("button", "primary", "Retry") as HTMLButtonElement;
  retry.onclick = () => void retryStorage();
  root.append(retry);
}

function renderCompanion(root: HTMLElement): void {
  if (companionOff()) {
    renderRetry(root);
    return;
  }
  if (!hasNativeShell()) {
    root.append(
      el("p", "hint", "Showing a Deck needs the Parastatès Android app: a browser cannot hold this phone's key.")
    );
    return;
  }

  const state = loadDecks(store);
  const scan = el("button", "primary", "Scan a Deck QR") as HTMLButtonElement;
  scan.disabled = pairingInFlight;
  scan.onclick = () => void scanCompanion();
  root.append(scan);

  if (state.decks.length === 0) {
    root.append(
      el(
        "p",
        "hint",
        "No Deck paired yet. Open the Companion dialog on the desktop app and scan the code — on the same Wi-Fi."
      )
    );
  } else {
    const list = el("ul", "list");
    for (const deck of state.decks) {
      const row = el("li", deck.deckId === state.selected ? "row is-selected" : "row");
      const name = el("div", "grow");
      name.append(el("strong", "", deckLabel(deck)));
      const badges = deckBadges(seen[seenKey(deck)], Date.now());
      if (badges.session || badges.mail) {
        const line = el("div", "badges");
        if (badges.session) line.append(el("span", `badge badge-${badges.session.kind}`, badges.session.text));
        if (badges.mail) line.append(el("span", "badge badge-mail", badges.mail));
        name.append(line);
      }
      if (badges.since) name.append(el("small", "", badges.since));
      const where = deckWhere(deck);
      if (where) name.append(el("small", "", where));
      name.append(el("small", "", `Paired ${new Date(deck.addedAt).toLocaleString()}`));
      row.append(name);

      const openBtn = el("button", "", "Open") as HTMLButtonElement;
      openBtn.onclick = () => void open(deck);
      row.append(openBtn);

      const forgetBtn = el("button", "danger", "Forget") as HTMLButtonElement;
      forgetBtn.onclick = () => void forget(deck);
      row.append(forgetBtn);
      list.append(row);
    }
    root.append(list);
  }

  renderKeyReset(root);
}

function renderApprovals(root: HTMLElement): void {
  if (approvalsOff()) {
    renderRetry(root);
    return;
  }
  if (!pairing) {
    const scan = el("button", "primary", "Scan the approvals QR") as HTMLButtonElement;
    scan.onclick = () => void scanApprovals();
    root.append(scan);
    root.append(
      el(
        "p",
        "hint",
        "Settings > Notifications on any of your Decks, Connect on the Parastatès row. This pairing reaches you anywhere — it has nothing to do with Wi-Fi."
      )
    );
    return;
  }

  const head = el("div", "row");
  const info = el("div", "grow");
  info.append(el("strong", "", pairing.confirmed ? "Paired" : "Waiting for confirmation…"));
  info.append(el("small", "", new URL(pairing.server).host));
  head.append(info);
  const drop = el("button", "danger", "Unpair") as HTMLButtonElement;
  drop.onclick = () => void unpair();
  head.append(drop);
  root.append(head);

  if (pending.length === 0) {
    root.append(el("p", "hint", "Nothing waiting. Requests appear here as they arrive."));
    return;
  }

  const list = el("ul", "list");
  const now = Date.now();
  const deck = selectedDeck(loadDecks(store));
  for (const approval of pending) {
    const card = el("li", "card");
    card.append(el("strong", "", approval.title));
    card.append(el("pre", "body", approval.body));
    if (deck) {
      const show = el("button", "", "Open in the Courrier") as HTMLButtonElement;
      show.onclick = () => void open(deck, approval.id);
      card.append(show);
    }

    if (awaitingBroker(approval, now)) {
      card.append(el("small", "hint", "Answer sent, waiting for the Deck…"));
      list.append(card);
      continue;
    }

    if (approval.hasButtons) {
      const actions = el("div", "row");
      const yes = el("button", "primary", "Approve") as HTMLButtonElement;
      yes.onclick = () => void answer(approval, "allow");
      const no = el("button", "danger", "Reject") as HTMLButtonElement;
      no.onclick = () => void answer(approval, "deny");
      actions.append(yes, no);
      card.append(actions);
    }

    if (approval.choices) {
      const choices = el("div", "choices");
      approval.choices.forEach((label, index) => {
        const choice = el("button", "", label) as HTMLButtonElement;
        choice.onclick = () => void answer(approval, "option", "", index);
        choices.append(choice);
      });
      card.append(choices);
    }

    if (!acceptsFreeText(approval)) {
      list.append(card);
      continue;
    }

    const compose = el("div", "row");
    const input = el("input", "grow") as HTMLInputElement;
    input.placeholder = "Answer in your own words…";
    input.autocomplete = "off";
    const send = el("button", "", "Send") as HTMLButtonElement;
    send.onclick = () => {
      const text = input.value.trim();
      if (!text) return;
      void answer(approval, "text", text);
    };
    compose.append(input, send);
    card.append(compose);
    list.append(card);
  }
  root.append(list);
}

function render(): void {
  const tabs = $("tabs");
  tabs.replaceChildren();
  for (const m of ["companion", "approvals"] as Mode[]) {
    const tab = el("button", m === mode ? "tab is-active" : "tab", m === "companion" ? "Companion" : "Approvals");
    tab.onclick = () => {
      mode = m;
      resetAsked = false;
      render();
    };
    tabs.append(tab);
  }

  const root = $("view");
  root.replaceChildren();
  if (v1Blocked) root.append(el("p", "notice", V1_BLOCKED));
  if (unread(COMPANION_KEYS)) {
    root.append(el("p", "notice", "This phone's Deck list could not be read, so Companion is off."));
  }
  if (approvalsOff()) {
    root.append(el("p", "notice", "This phone's approvals pairing could not be read, so Approvals is off."));
  }
  if (upgradeNotice) root.append(el("p", "notice", upgradeNotice));
  if (notice) root.append(el("p", "notice", notice));
  if (mode === "companion") renderCompanion(root);
  else renderApprovals(root);

  if (graceTimer !== undefined) timers.clear(graceTimer);
  const delay = nextGraceDelay(pending, Date.now());
  graceTimer = delay === null ? undefined : timers.set(render, delay);
  syncSummaries();
}

export async function boot(options: MobileShellBootOptions = {}): Promise<() => void> {
  timers = options.timers ?? DEFAULT_TIMERS;
  store = await openStore((key) => setNotice(`Could not update "${key}" on this phone.`));
  device = await deviceName();
  await eraseV1();
  pairing = loadPairing(store);
  pending = loadInbox(store, Date.now());
  // Approvals is the mode that works everywhere; open on it when it is set up.
  mode = pairing ? "approvals" : "companion";
  onApprovalServiceRefused(() => {
    approvalServiceRefused = true;
    setNotice("Android refused to start background listening: approvals only arrive while this app is open.");
  });
  if (pairing && !approvalsOff()) await startStream();
  document.addEventListener("visibilitychange", render);
  render();

  onApprovalTap(() => void openTappedApproval());
  await openTappedApproval();

  return () => {
    stopSummaries();
    stream?.stop();
    stream = null;
    if (graceTimer !== undefined) timers.clear(graceTimer);
    graceTimer = undefined;
  };
}

if (typeof document !== "undefined") {
  void boot();
}
