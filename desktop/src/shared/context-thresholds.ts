export interface ContextThresholds {
  warn: number
  high: number
  critical: number
}

export type ContextBand = keyof ContextThresholds

export const DEFAULT_CONTEXT_THRESHOLDS: Readonly<ContextThresholds> = Object.freeze({
  warn: 400_000,
  high: 700_000,
  critical: 850_000
})

/** A fresh session, system prompt and tools included, stays well under it. */
export const CONTEXT_THRESHOLD_MIN = 50_000
export const CONTEXT_THRESHOLD_MAX = 1_000_000
export const CONTEXT_THRESHOLD_STEP = 10_000

/** The share of a window a threshold never passes, so that a small window is alerted before it fills. */
export const CONTEXT_WINDOW_SHARES: Readonly<ContextThresholds> = Object.freeze({
  warn: 0.4,
  high: 0.7,
  critical: 0.85
})

const inBounds = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= CONTEXT_THRESHOLD_MIN && v <= CONTEXT_THRESHOLD_MAX

/** The three thresholds of a stored or sent value, other keys left behind; null unless all are in bounds and rise strictly. */
export function parseContextThresholds(value: unknown): ContextThresholds | null {
  if (typeof value !== 'object' || value === null) return null
  const { warn, high, critical } = value as Record<string, unknown>
  if (!inBounds(warn) || !inBounds(high) || !inBounds(critical)) return null
  return warn < high && high < critical ? { warn, high, critical } : null
}

/** An unusable setting is replaced whole: no part of it is repaired. */
export function sanitizeContextThresholds(value: unknown): ContextThresholds {
  return parseContextThresholds(value) ?? { ...DEFAULT_CONTEXT_THRESHOLDS }
}

/** The thresholds a stored config yields; a value it holds and cannot use is reported. */
export function contextThresholdsFromStored(
  raw: { contextAlertThresholds?: unknown },
  report: (error: Error) => void
): ContextThresholds {
  const stored = raw.contextAlertThresholds
  if (stored !== undefined && parseContextThresholds(stored) === null) report(new Error(JSON.stringify(stored).slice(0, 120)))
  return sanitizeContextThresholds(stored)
}

/** The thresholds that apply to one context window; the setting itself when the window cannot keep them apart. */
export function effectiveThresholds(thresholds: ContextThresholds, windowTokens: number | null): ContextThresholds {
  if (windowTokens === null || !Number.isSafeInteger(windowTokens)) return { ...thresholds }
  const capped = (band: ContextBand): number =>
    Math.min(thresholds[band], Math.round(windowTokens * CONTEXT_WINDOW_SHARES[band]))
  const effective = { warn: capped('warn'), high: capped('high'), critical: capped('critical') }
  // A window that is not positive, or small enough to merge two bands, does not rise.
  return effective.warn < effective.high && effective.high < effective.critical ? effective : { ...thresholds }
}

/** The highest threshold a count has reached, equality included; null below all of them or while unmeasured. */
export function bandOf(tokens: number | null, effective: ContextThresholds): ContextBand | null {
  if (tokens === null) return null
  if (tokens >= effective.critical) return 'critical'
  if (tokens >= effective.high) return 'high'
  return tokens >= effective.warn ? 'warn' : null
}
