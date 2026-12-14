// Pure module, no I/O, so both wire directions can be unit-tested without a
// network: what the broker publishes and what a hostile phone can publish back
// on the replies topic.
// Two topics, one direction each: the broker publishes to topic_notif and holds
// an outgoing subscription on topic_replies; neither side ever listens on a
// port.
// ntfy cannot edit a published message, so settle publishes a closing message
// carrying the same approval id and the app cancels its own pending
// notification.

import { isPrivateHost } from "../shared/net.ts";
import { fitVisibly, revealFormatChars, stripControl, truncate } from "../shared/text.ts";
import type { Approval } from "../shared/types.ts";

/** Envelope version. Bumped only on a breaking change; the app checks it. */
export const NTFY_PROTOCOL_VERSION = 1;

/** ntfy caps a message at 4096 bytes; we stay well under with room for JSON. */
export const NTFY_TITLE_MAX = 200;
/** Share of the title the `host · project` badge may take, at most. */
export const NTFY_ORIGIN_MAX = 60;
export const NTFY_MESSAGE_MAX = 1800;
/** A free-text answer is re-capped broker-side by `sanitizeAnswerForPty`. */
export const NTFY_ANSWER_MAX = 2000;
/** Device labels are display-only; keep them short and boring. */
export const NTFY_LABEL_MAX = 64;
/** ntfy publishes at most three action buttons per message. */
export const NTFY_ACTIONS_MAX = 3;

/** Where a request that the phone cannot answer with a button is answered. */
export const QUESTIONS_POINTER = "Answer it in the Koryphaios inbox or in Parastates.";
/** Topics are secrets, not names: 24 random bytes rendered as 48 hex chars. */
export const NTFY_TOPIC_HEX_LEN = 48;
const TOPIC_RE = /^[a-z0-9_-]{16,64}$/;

/** Deep link the notification opens. Also how the app recovers the approval. */
export const NTFY_CLICK_SCHEME = "parastates";

// ---------------------------------------------------------------------------
// Server URL
// ---------------------------------------------------------------------------

/**
 * Normalise and vet an ntfy base URL.
 *
 * Plain HTTP is accepted ONLY on a private address: a self-hosted ntfy on the
 * LAN is a legitimate setup, but sending an approval question in the clear
 * across the internet is not — and the operator cannot see the difference from
 * the settings field.
 */
export function normalizeNtfyServer(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const text = stripControl(String(raw ?? "")).trim();
  if (!text) return { ok: false, error: "server is required" };
  let url: URL;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return { ok: false, error: "server is not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "server must be http(s)" };
  }
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
    return { ok: false, error: "plain http is only allowed for a server on your local network" };
  }
  if (url.search || url.hash) return { ok: false, error: "server must not carry a query or fragment" };
  const path = url.pathname.replace(/\/+$/, "");
  return { ok: true, value: `${url.protocol}//${url.host}${path}` };
}

export { isPrivateHost };

export function isValidTopic(topic: string): boolean {
  return TOPIC_RE.test(String(topic ?? ""));
}

// ---------------------------------------------------------------------------
// Pairing payload (Deck screen -> QR -> phone)
// ---------------------------------------------------------------------------

/**
 * What the QR shown in `Settings > Notifications` contains.
 *
 * It is a CREDENTIAL, not a link: the two topics are unguessable names and the
 * token is the ntfy access token. Whoever reads it can both see the questions
 * and answer them, which is why the Deck only renders it on demand and why the
 * IPC channel that produces it is blocked for remote clients.
 */
export interface NtfyPairingPayload {
  v: number;
  /** Distinguishes this QR from the companion one, which is a plain URL. */
  mode: "approvals";
  server: string;
  topic_notif: string;
  topic_replies: string;
  /** ntfy access token (`tk_…`); empty when the server allows anonymous use. */
  token: string;
  /** One-shot pairing code, consumed by the broker on first use. */
  code: string;
}

export function encodePairingPayload(p: Omit<NtfyPairingPayload, "v" | "mode">): string {
  return JSON.stringify({ v: NTFY_PROTOCOL_VERSION, mode: "approvals", ...p } satisfies NtfyPairingPayload);
}

/** Parse a scanned QR. Returns null for anything that is not our payload. */
export function decodePairingPayload(raw: string): NtfyPairingPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  if (p.v !== NTFY_PROTOCOL_VERSION || p.mode !== "approvals") return null;
  const server = typeof p.server === "string" ? normalizeNtfyServer(p.server) : null;
  if (!server || !server.ok) return null;
  const notif = String(p.topic_notif ?? "");
  const replies = String(p.topic_replies ?? "");
  const code = String(p.code ?? "");
  if (!isValidTopic(notif) || !isValidTopic(replies) || notif === replies) return null;
  if (!code || code.length > 64) return null;
  const token = typeof p.token === "string" ? p.token.slice(0, 256) : "";
  return {
    v: NTFY_PROTOCOL_VERSION,
    mode: "approvals",
    server: server.value,
    topic_notif: notif,
    topic_replies: replies,
    token,
    code,
  };
}

// ---------------------------------------------------------------------------
// Inbound: what the phone publishes on the replies topic
// ---------------------------------------------------------------------------

export type NtfyInbound =
  | { t: "pair"; code: string; device: string }
  | {
      t: "answer";
      approvalId: string;
      kind: "allow" | "deny" | "text" | "option";
      text: string;
      device: string;
      /** With kind 'option' only: the option's position in the single question. */
      index?: number;
    };

/** A tap on an ntfy action button, or our app answering. */
export function encodeAnswer(
  approvalId: string,
  kind: "allow" | "deny" | "text" | "option",
  text = "",
  device = "",
  index?: number
): string {
  return JSON.stringify({
    v: NTFY_PROTOCOL_VERSION,
    t: "answer",
    a: approvalId,
    k: kind,
    ...(text ? { x: truncate(text, NTFY_ANSWER_MAX) } : {}),
    ...(device ? { d: truncate(device, NTFY_LABEL_MAX) } : {}),
    ...(kind === "option" ? { i: index } : {}),
  });
}

export function encodePair(code: string, device = ""): string {
  return JSON.stringify({
    v: NTFY_PROTOCOL_VERSION,
    t: "pair",
    c: String(code).slice(0, 64),
    ...(device ? { d: truncate(device, NTFY_LABEL_MAX) } : {}),
  });
}

/**
 * Decode a message read off the replies topic.
 *
 * HOSTILE: a topic is a bus, so this parses bytes from whoever can publish to
 * it. It therefore validates rather than trusts — unknown version, unknown
 * type, missing id and oversize fields all return null, and nothing here ever
 * decides that an answer is legitimate. That is the broker's job (C-1): this
 * only turns bytes into a shape `onAnswer` can be called with.
 */
export function decodeInbound(raw: string): NtfyInbound | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  if (p.v !== NTFY_PROTOCOL_VERSION) return null;
  const device = typeof p.d === "string" ? truncate(stripControl(p.d), NTFY_LABEL_MAX) : "";

  if (p.t === "pair") {
    const code = typeof p.c === "string" ? p.c.trim() : "";
    if (!code || code.length > 64) return null;
    return { t: "pair", code, device };
  }

  if (p.t === "answer") {
    const approvalId = typeof p.a === "string" ? p.a.trim() : "";
    if (!approvalId || approvalId.length > 64) return null;
    const kind = p.k;
    if (kind === "option") {
      const index = p.i;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return null;
      return { t: "answer", approvalId, kind, text: "", device, index };
    }
    if (kind !== "allow" && kind !== "deny" && kind !== "text") return null;
    const text = typeof p.x === "string" ? truncate(p.x, NTFY_ANSWER_MAX) : "";
    // A "text" answer with no text is not an answer: refuse it here rather
    // than let an empty string reach the PTY sanitiser as a surprise.
    if (kind === "text" && !text.trim()) return null;
    return { t: "answer", approvalId, kind, text, device };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Outbound: what the broker publishes on the notification topic
// ---------------------------------------------------------------------------

/** An ntfy action button (`http` variant — the only one that posts a body). */
export interface NtfyAction {
  action: "http";
  label: string;
  url: string;
  method: "POST";
  body: string;
  /** Dismiss the notification once the request went out. */
  clear: true;
}

/** The JSON body of a `POST /` publish call. */
export interface NtfyPublish {
  topic: string;
  title: string;
  message: string;
  priority: number;
  tags: string[];
  click: string;
  actions?: NtfyAction[];
}

/** Deep link carried by `click`, and how the app recovers the approval id. */
export function approvalClickUrl(approvalId: string): string {
  return `${NTFY_CLICK_SCHEME}://approval/${encodeURIComponent(approvalId)}`;
}

export function settledClickUrl(approvalId: string): string {
  return `${NTFY_CLICK_SCHEME}://settled/${encodeURIComponent(approvalId)}`;
}

/**
 * Link on the broker's pairing acknowledgement.
 *
 * It exists because the app routes on the deep link and drops anything without
 * one: an ack published with an empty `click` was silently discarded, so the
 * phone sat on "waiting for confirmation" forever and kept its one-shot code.
 * `ok=0` carries the refusal, which the operator needs just as much.
 */
export function pairedClickUrl(ok: boolean): string {
  return `${NTFY_CLICK_SCHEME}://paired/${ok ? "1" : "0"}`;
}

/**
 * Link on a refused answer. It names the request without settling it: the request
 * is still pending, so the app shows the reason and keeps the request.
 */
export function noticeClickUrl(approvalId: string): string {
  return `${NTFY_CLICK_SCHEME}://notice/${encodeURIComponent(approvalId)}`;
}

export type ClickView = "approval" | "settled" | "paired" | "notice";

/**
 * Uses the shared scheme constant rather than a literal, so encoding and
 * parsing cannot silently diverge if the scheme is ever renamed.
 */
export function parseClickUrl(url: string): { view: ClickView; approvalId: string } | null {
  const m = new RegExp(`^${NTFY_CLICK_SCHEME}://(approval|settled|paired|notice)/([^/?#]+)$`).exec(
    String(url ?? "")
  );
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[2]!);
  } catch {
    return null;
  }
  if (!id || id.length > 64) return null;
  return { view: m[1] as ClickView, approvalId: id };
}

/**
 * Labels to offer as one button each, or null: only a row whose questions are
 * exactly one single-select question can be settled by a single tap, and only
 * when the channel can show every option.
 */
export function optionButtons(approval: Pick<Approval, "questions">, cap: number): string[] | null {
  const q = approval.questions;
  if (!q || q.length !== 1 || q[0]!.multi_select) return null;
  const labels = q[0]!.options.map((o) => o.label);
  return labels.length > 0 && labels.length <= cap ? labels : null;
}

/** The options of a plain question; a permission's are verdicts, not choices. */
function plainChoices(approval: Pick<Approval, "kind" | "questions" | "options">): string[] {
  return approval.kind === "question" && !approval.questions ? approval.options : [];
}

/**
 * The phone's buttons also cover plain options, answered by position. Chat
 * channels keep `optionButtons`: a plain question takes their typed reply.
 */
function phoneChoices(approval: Pick<Approval, "kind" | "questions" | "options">): string[] | null {
  if (approval.questions) return optionButtons(approval, NTFY_ACTIONS_MAX);
  const choices = plainChoices(approval);
  return choices.length > 0 && choices.length <= NTFY_ACTIONS_MAX ? choices : null;
}

/** The questions as plain lines, read-only, for every channel body. */
export function questionLines(approval: Pick<Approval, "questions">): string[] {
  const lines: string[] = [];
  for (const q of approval.questions ?? []) {
    lines.push(q.header ? `${q.header}: ${q.question}` : q.question);
    for (const o of q.options) lines.push(`- ${o.label}`);
  }
  return lines;
}

/**
 * Human body of a pending request.
 *
 * HOSTILE INPUT #4: title and question come from an AGENT. ntfy renders plain
 * text (we never set `markdown: true`), so there is no markup to escape — the
 * risk is control characters and length, both handled here. Newlines survive
 * in the body because an Android notification renders them.
 */
export function renderNtfy(
  approval: Approval,
  originText: string
): { title: string; message: string; whole: boolean } {
  // The origin gets a fixed share of the budget so it can never crowd the
  // agent's title out entirely: a long hostname plus a long project key would
  // otherwise fill 200 characters on its own and the operator would see which
  // machine is asking but not what it is asking.
  const origin = truncate(stripControl(originText), NTFY_ORIGIN_MAX);
  const title = truncate(
    revealFormatChars(stripControl(approval.title)) || "Koryphaios",
    NTFY_TITLE_MAX - origin.length - 3
  );
  const question = stripControl(approval.question, { keepNewlines: true }).trim();
  const lines = approval.questions ? questionLines(approval) : plainChoices(approval).map((o) => `- ${o}`);
  if (lines.length === 0) {
    const fit = fitVisibly(question, NTFY_MESSAGE_MAX, NTFY_MESSAGE_MAX, (body) => revealFormatChars(body));
    return { title: `${origin} · ${title}`, message: fit.message, whole: fit.whole };
  }
  const listed = [question, stripControl(lines.join("\n"), { keepNewlines: true })].join("\n\n");
  const pointer = !approval.questions || optionButtons(approval, NTFY_ACTIONS_MAX) ? "" : QUESTIONS_POINTER;
  const fit = fitVisibly(listed, NTFY_MESSAGE_MAX, NTFY_MESSAGE_MAX, (body) => (pointer ? `${revealFormatChars(body)}\n\n${pointer}` : revealFormatChars(body)));
  return { title: `${origin} · ${title}`, message: fit.message, whole: fit.whole };
}

export interface BuildPublishDeps {
  topicNotif: string;
  topicReplies: string;
  server: string;
}

/**
 * Action buttons carry no credential: the ntfy token lives in app-private
 * storage, not in the message, because an ntfy token is account-wide and the
 * relay caches whatever the message holds.
 * Free text never travels through a button either -- ntfy actions carry a fixed
 * body, so composing a reply lives in the app.
 */
export function buildApprovalPublish(
  approval: Approval,
  originText: string,
  deps: BuildPublishDeps
): NtfyPublish {
  const { title, message } = renderNtfy(approval, originText);
  const repliesUrl = `${deps.server}/${deps.topicReplies}`;
  const button = (label: string, kind: "allow" | "deny" | "option", index?: number): NtfyAction => ({
    action: "http",
    label,
    url: repliesUrl,
    method: "POST",
    body: encodeAnswer(approval.id, kind, "", "", index),
    clear: true,
  });
  const actions: NtfyAction[] =
    approval.kind === "permission"
      ? [button("Approve", "allow"), button("Reject", "deny")]
      : (phoneChoices(approval) ?? []).map((label, i) =>
          button(truncate(revealFormatChars(stripControl(label)), NTFY_LABEL_MAX), "option", i)
        );
  return {
    topic: deps.topicNotif,
    title,
    message,
    // 4 = high: a blocked session is the definition of time-sensitive, and the
    // operator opted in to being interrupted by enabling the channel. An
    // information blocks nobody and stays at ntfy's default, 3.
    priority: approval.informational ? 3 : 4,
    tags: approval.kind === "permission" ? ["lock"] : approval.informational ? ["information"] : ["question"],
    click: approvalClickUrl(approval.id),
    ...(actions.length ? { actions } : {}),
  };
}

/**
 * Build the CLOSING message of an approval settled elsewhere.
 *
 * ntfy cannot edit, so this is a second message rather than a rewrite. Minimum
 * priority on purpose: its job is to let the app cancel the pending
 * notification, not to buzz the operator a second time about something already
 * handled.
 */
export function buildSettledPublish(
  approvalId: string,
  text: string,
  deps: Pick<BuildPublishDeps, "topicNotif">
): NtfyPublish {
  return {
    topic: deps.topicNotif,
    title: "Handled",
    message: truncate(stripControl(text), NTFY_MESSAGE_MAX),
    priority: 1,
    tags: ["white_check_mark"],
    click: settledClickUrl(approvalId),
  };
}

/**
 * Build the message telling the phone why its answer was refused. Never the
 * settled link: the request is still pending and must stay on the phone.
 */
export function buildRefusalPublish(
  approvalId: string,
  text: string,
  deps: Pick<BuildPublishDeps, "topicNotif">
): NtfyPublish {
  return {
    topic: deps.topicNotif,
    title: "Not sent",
    message: truncate(stripControl(text), NTFY_MESSAGE_MAX),
    priority: 2,
    tags: ["warning"],
    click: noticeClickUrl(approvalId),
  };
}
