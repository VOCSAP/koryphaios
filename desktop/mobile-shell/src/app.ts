// Deliberately tiny and framework-free: this shell embeds no application UI
// itself. Companion mode navigates to the Deck-served renderer, so only what
// cannot come from a host lives here — the host picker and the approvals
// screen, which must work with no Deck reachable at all.
// The free-text answer box exists because an ntfy action button carries a fixed
// body, so approve/reject work as buttons but a free-form reply cannot.
// All decision logic lives in the sibling modules; this file is wiring and DOM
// only.

import {
  acceptsFreeText,
  answerRequest,
  awaitingBroker,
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
  confirmPairing,
  forgetPairing,
  loadPairing,
  pairingBody,
  type ApprovalPairing,
} from "./approval-pairing.ts";
import { publish, subscribe, type Subscription } from "./ntfy-client.ts";
import {
  absorbPendingCredential,
  absorbPendingPin,
  addHost,
  companionResumeScript,
  loadHosts,
  navigationUrl,
  parseCompanionQr,
  PENDING_CRED_KEY,
  PENDING_PIN_KEY,
  removeHost,
  selectedHost,
  selectHost,
  type PairedHost,
} from "./paired-hosts.ts";
import {
  deviceName,
  onApprovalServiceRefused,
  onApprovalTap,
  openHost,
  openStore,
  reloadKey,
  scanQr,
  startApprovalService,
  stopApprovalService,
  takeApprovalId,
} from "./platform.ts";
import type { KeyValueStore } from "./storage.ts";
import { isDeepLinkApprovalId } from "../../src/shared/companion.ts";

type Mode = "companion" | "approvals";

let store: KeyValueStore;
let mode: Mode = "companion";
let pending: PendingApproval[] = [];
let pairing: ApprovalPairing | null = null;
let stream: Subscription | null = null;
let device = "phone";
let notice = "";
/** Set by the native refusal, which can land while a later step is still awaiting a notice of its own. */
let approvalServiceRefused = false;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
/** URL -> fresh QR token, held in memory only: it is single use. */
const tokens = new Map<string, string>();

const $ = (id: string): HTMLElement => document.getElementById(id)!;

function setNotice(text: string): void {
  notice = text;
  render();
}

// ---------------------------------------------------------------------------
// Companion mode
// ---------------------------------------------------------------------------

async function scanCompanion(): Promise<void> {
  const raw = await scanQr("Host URL (https://<lan-ip>:<port>/#t=<token>)");
  if (!raw) return;
  const qr = parseCompanionQr(raw);
  if (!qr) {
    setNotice("That QR is not a Parastates companion code.");
    return;
  }
  tokens.set(qr.url, qr.token);
  addHost(store, qr, Date.now());
  setNotice("");
}

async function open(host: PairedHost, approvalId = ""): Promise<void> {
  const token = tokens.get(host.url) ?? "";
  const url = navigationUrl(host, token, approvalId);
  if (!url) {
    setNotice("This Deck needs a fresh QR: scan it again from the Companion dialog.");
    return;
  }
  selectHost(store, host.url);
  // The token is single use: drop it so a second attempt does not reuse a
  // consumed one and land on the re-scan screen with no explanation.
  tokens.delete(host.url);
  await openHost({
    url,
    fingerprint: host.fingerprint,
    seedScript: token ? "" : companionResumeScript(host),
  });
}

async function openTappedApproval(): Promise<void> {
  try {
    const approvalId = await takeApprovalId();
    if (!isDeepLinkApprovalId(approvalId)) return;
    // The viewer may have left the resume credential after the last collection.
    await collectFromViewer();
    const host = selectedHost(loadHosts(store));
    if (host) await open(host, approvalId);
  } catch (e) {
    setNotice(`Could not open the request: ${e instanceof Error ? e.message : String(e)}`);
  }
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
  kind: "allow" | "deny" | "text",
  text = ""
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
    () => publish(paired, answerBody(paired, approval.id, kind, text), { onError: setNotice }),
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

function renderCompanion(root: HTMLElement): void {
  const state = loadHosts(store);
  const scan = el("button", "primary", "Scan a Deck QR") as HTMLButtonElement;
  scan.onclick = () => void scanCompanion();
  root.append(scan);

  if (state.hosts.length === 0) {
    root.append(
      el(
        "p",
        "hint",
        "No Deck paired yet. Open the Companion dialog on the desktop app and scan the code — on the same Wi-Fi."
      )
    );
    return;
  }

  const list = el("ul", "list");
  for (const host of state.hosts) {
    const row = el("li", host.url === state.selected ? "row is-selected" : "row");
    const name = el("div", "grow");
    name.append(el("strong", "", host.label));
    const bits = [host.fingerprint ? "pinned" : "not pinned"];
    if (tokens.has(host.url)) bits.push("fresh code");
    else if (host.credential) bits.push("can resume");
    name.append(el("small", "", `${host.url} · ${bits.join(" · ")}`));
    row.append(name);

    const openBtn = el("button", "", "Open") as HTMLButtonElement;
    openBtn.onclick = () => void open(host);
    row.append(openBtn);

    const forget = el("button", "danger", "Forget") as HTMLButtonElement;
    forget.onclick = () => {
      removeHost(store, host.url);
      render();
    };
    row.append(forget);
    list.append(row);
  }
  root.append(list);
}

function renderApprovals(root: HTMLElement): void {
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
  // The phone never answers in the Deck (companion floor): this only shows it there.
  const host = selectedHost(loadHosts(store));
  for (const approval of pending) {
    const card = el("li", "card");
    card.append(el("strong", "", approval.title));
    card.append(el("pre", "body", approval.body));
    if (host) {
      const show = el("button", "", "Open in the Courrier") as HTMLButtonElement;
      show.onclick = () => void open(host, approval.id);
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

    if (!acceptsFreeText(approval)) {
      list.append(card);
      continue;
    }

    // The free-text box: the whole reason this screen exists.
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
      render();
    };
    tabs.append(tab);
  }

  const root = $("view");
  root.replaceChildren();
  if (notice) root.append(el("p", "notice", notice));
  if (mode === "companion") renderCompanion(root);
  else renderApprovals(root);

  clearTimeout(graceTimer);
  const delay = nextGraceDelay(pending, Date.now());
  graceTimer = delay === null ? undefined : setTimeout(render, delay);
}

/**
 * Collect whatever the native viewer harvested while we were backgrounded.
 *
 * Two things travel this way, both learned inside the WebView and both useless
 * if they die with it: the resume credential (which makes "restarting the app
 * does not ask for a new QR" true) and the certificate digest observed on a
 * first connection (which is what turns trust-on-first-use into a real pin).
 */
async function collectFromViewer(): Promise<void> {
  await reloadKey(store, PENDING_CRED_KEY);
  absorbPendingCredential(store, Date.now());
  // Trust-on-first-use only bounds the risk if the first use is REMEMBERED;
  // an entry left without a pin accepts any certificate on every later visit.
  await reloadKey(store, PENDING_PIN_KEY);
  absorbPendingPin(store, Date.now());
}

export async function boot(): Promise<void> {
  store = await openStore();
  device = await deviceName();
  await collectFromViewer();
  pairing = loadPairing(store);
  pending = loadInbox(store, Date.now());
  // Approvals is the mode that works everywhere; open on it when it is set up.
  mode = pairing ? "approvals" : "companion";
  onApprovalServiceRefused(() => {
    approvalServiceRefused = true;
    setNotice("Android refused to start background listening: approvals only arrive while this app is open.");
  });
  if (pairing) await startStream();
  render();

  // Backing out of a Deck returns here without reloading the page, so the
  // boot-time collection alone would miss the credential just harvested.
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      void collectFromViewer().then(render);
    });
  }

  onApprovalTap(() => void openTappedApproval());
  await openTappedApproval();
}

if (typeof document !== "undefined") {
  void boot();
}
