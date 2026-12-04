// Hook bundles and Deck main share this Node-free codec.
//
// The file lives in the peers dir, which is mounted into sandbox containers:
// its content is attacker-controlled, so decoding rejects rather than repairs.

import type { SessionLiveStatus } from './types'

export const STATUS_FILE_VERSION = 1

/** Hard cap on the raw file size read back; a genuine report is ~150 bytes. */
export const STATUS_FILE_MAX_BYTES = 4096

/** Largest context window accepted, in tokens. */
export const STATUS_MAX_CONTEXT_WINDOW = 10_000_000

/**
 * Display names: Unicode letters/numbers plus a small punctuation set, so a
 * display name like "Opus 4.6 · 1M" passes. Everything else is refused:
 * control and format chars (bidi overrides, zero-width), quotes, backslash,
 * angle brackets, `$` and backtick. Rendered as React text; this is defence in
 * depth, not escaping.
 */
const MODEL_NAME_RE = /^[\p{L}\p{N} ._()[\]:/+\u00B7-]{1,64}$/u

/**
 * Model ids: the same class without the space, plus `@` for Vertex ids
 * (`claude-opus-4-1@20250805`), and 200 chars for Bedrock inference-profile ARNs.
 */
const MODEL_ID_RE = /^[\p{L}\p{N}._()[\]:/+@\u00B7-]{1,200}$/u

/**
 * Same rule as shared/peer-cache.ts `sanitizeSessionId` and main's
 * desk-session.ts `sanitizeToken` (non-[A-Za-z0-9-] to '_', cap 64), duplicated
 * because peer-cache imports node:fs; parity is asserted by a test.
 */
export function sanitizeStatusToken(token: string | undefined | null): string {
  if (!token) return ''
  const clean = token.replace(/[^A-Za-z0-9-]/g, '_')
  return clean.length > 64 ? clean.slice(0, 64) : clean
}

/** `desk-status-<sanitized token>.json`, or '' when the token sanitizes to nothing. */
export function statusFileName(token: string | undefined | null): string {
  const safe = sanitizeStatusToken(token)
  return safe ? `desk-status-${safe}.json` : ''
}

/**
 * `desk-statusline-cache-<sanitized token>.json`: the hook's cache of the
 * operator's chained statusLine output, or '' when the token sanitizes to nothing.
 */
export function statusLineCacheFileName(token: string | undefined | null): string {
  const safe = sanitizeStatusToken(token)
  return safe ? `desk-statusline-cache-${safe}.json` : ''
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function validModelName(v: unknown): string | null {
  return typeof v === 'string' && MODEL_NAME_RE.test(v) ? v : null
}

function validModelId(v: unknown): string | null {
  return typeof v === 'string' && MODEL_ID_RE.test(v) ? v : null
}

/** null unless a finite number; clamped to [0, 100]. */
function validPct(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return Math.min(100, Math.max(0, v))
}

function validSize(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) return null
  return v > 0 && v <= STATUS_MAX_CONTEXT_WINDOW ? v : null
}

function validTokens(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}

/** Producers serve zero for a context not measured yet: after /clear or /compact, and before the first answer. */
function measuredTokens(v: unknown): number | null {
  return v === 0 ? null : validTokens(v)
}

/**
 * Build the file content from a statusLine stdin payload, or null when the
 * payload carries no usable model (nothing worth writing). Applies the same
 * rules as the decoder so the writer never produces a file main would reject.
 */
export function encodeStatusFromPayload(payload: unknown, now: number): string | null {
  if (!isRecord(payload) || !isRecord(payload.model)) return null
  if (!Number.isFinite(now) || now <= 0) return null
  const modelId = validModelId(payload.model.id)
  // The id stands in for an unusable display name only when it also passes the
  // display rule; a Vertex/Bedrock id without a display name reports nothing.
  const model = validModelName(payload.model.display_name) ?? validModelName(modelId)
  if (!modelId || !model) return null
  const ctx = isRecord(payload.context_window) ? payload.context_window : {}
  return JSON.stringify({
    v: STATUS_FILE_VERSION,
    model_id: modelId,
    model,
    pct: validPct(ctx.used_percentage),
    size: validSize(ctx.context_window_size),
    tokens: measuredTokens(ctx.total_input_tokens),
    at: now
  })
}

export function encodeStatusFromModelIdentity(modelId: unknown, displayName: unknown, now: number): string | null {
  if (!Number.isFinite(now) || now <= 0) return null
  const id = validModelId(modelId)
  const model = validModelName(displayName) ?? validModelName(id)
  if (!id || !model) return null
  return JSON.stringify({
    v: STATUS_FILE_VERSION,
    model_id: id,
    model,
    pct: null,
    size: null,
    tokens: null,
    at: now
  })
}

export interface MeasuredContext {
  window?: unknown
  percent?: unknown
  tokens?: unknown
}

export interface CurrentModel {
  modelId: unknown
  displayName: unknown
}

/**
 * session.measure carries no model, and /model changes it mid-session, so the
 * caller passes the session's current model. It wins over the previous report
 * unless it names the same id, which keeps the previous (statusLine) label. An
 * absent or unusable current model keeps the previous identity.
 */
export function encodeStatusFromMeasure(
  raw: string,
  context: MeasuredContext,
  now: number,
  current?: CurrentModel
): string | null {
  if (!Number.isFinite(now) || now <= 0) return null
  const previous = decodeStatusFile(raw)
  const currentId = validModelId(current?.modelId)
  const currentName = validModelName(current?.displayName) ?? validModelName(currentId)
  const identity =
    currentId && currentName && currentId !== previous?.modelId
      ? { modelId: currentId, model: currentName }
      : previous
  if (!identity) return null
  return JSON.stringify({
    v: STATUS_FILE_VERSION,
    model_id: identity.modelId,
    model: identity.model,
    pct: validPct(context.percent),
    size: validSize(context.window) ?? previous?.contextWindow ?? null,
    tokens: measuredTokens(context.tokens),
    at: now
  })
}

/**
 * Strict decode of a status file. Returns null when the content is oversized,
 * not JSON, of another version, or when model / model_id / at fail validation.
 * pct and size degrade to null individually when invalid.
 */
export function decodeStatusFile(raw: string): SessionLiveStatus | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > STATUS_FILE_MAX_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Callers treat null as "no report"; a torn or tampered file is exactly that.
    return null
  }
  if (!isRecord(parsed) || parsed.v !== STATUS_FILE_VERSION) return null
  const model = validModelName(parsed.model)
  const modelId = validModelId(parsed.model_id)
  const at = parsed.at
  if (!model || !modelId) return null
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
  return {
    model,
    modelId,
    contextPct: validPct(parsed.pct),
    contextWindow: validSize(parsed.size),
    contextTokens: measuredTokens(parsed.tokens),
    at
  }
}

/**
 * Structural equality on the displayed fields, so the poll broadcasts only on
 * a visible change. `at` is left out: the statusLine rewrites it on every
 * refresh, and comparing it would broadcast the whole session list each tick.
 */
export function sameLiveStatus(a: SessionLiveStatus | null, b: SessionLiveStatus | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.model === b.model &&
    a.modelId === b.modelId &&
    a.contextPct === b.contextPct &&
    a.contextWindow === b.contextWindow
  )
}
