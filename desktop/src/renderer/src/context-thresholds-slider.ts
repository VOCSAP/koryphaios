import {
  CONTEXT_THRESHOLD_MAX,
  CONTEXT_THRESHOLD_MIN,
  CONTEXT_THRESHOLD_STEP,
  parseContextThresholds,
  type ContextBand,
  type ContextThresholds
} from '@shared/context-thresholds'

export const CONTEXT_BANDS: readonly ContextBand[] = ['warn', 'high', 'critical']
export const CONTEXT_THRESHOLD_PAGE = CONTEXT_THRESHOLD_STEP * 10

/** Range a handle may take without touching its neighbours (a gap of one STEP). */
export function boundsOf(v: ContextThresholds, band: ContextBand): { min: number; max: number } {
  const i = CONTEXT_BANDS.indexOf(band)
  const below = CONTEXT_BANDS[i - 1]
  const above = CONTEXT_BANDS[i + 1]
  return {
    min: below ? v[below] + CONTEXT_THRESHOLD_STEP : CONTEXT_THRESHOLD_MIN,
    max: above ? v[above] - CONTEXT_THRESHOLD_STEP : CONTEXT_THRESHOLD_MAX
  }
}

/** `band` moved to `tokens` clamped to its bounds; null when nothing changes or the result is not a valid set. */
export function moveTo(v: ContextThresholds, band: ContextBand, tokens: number): ContextThresholds | null {
  const { min, max } = boundsOf(v, band)
  const clamped = Math.min(max, Math.max(min, tokens))
  if (clamped === v[band]) return null
  return parseContextThresholds({ ...v, [band]: clamped })
}

// A stored value may sit off the STEP grid (the parser accepts it): a step
// lands on the next grid line in the key's direction, not on value + STEP.
function gridDown(n: number): number {
  return Math.floor(n / CONTEXT_THRESHOLD_STEP) * CONTEXT_THRESHOLD_STEP
}
function gridUp(n: number): number {
  return Math.ceil(n / CONTEXT_THRESHOLD_STEP) * CONTEXT_THRESHOLD_STEP
}

/** Whether the slider consumes this key, even when the handle is already at its bound. */
export function isThresholdKey(key: string): boolean {
  return ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'PageUp', 'PageDown', 'Home', 'End'].includes(key)
}

export function stepThreshold(v: ContextThresholds, band: ContextBand, key: string): ContextThresholds | null {
  const cur = v[band]
  const { min, max } = boundsOf(v, band)
  switch (key) {
    case 'ArrowUp':
    case 'ArrowRight':
      return moveTo(v, band, gridDown(cur) + CONTEXT_THRESHOLD_STEP)
    case 'ArrowDown':
    case 'ArrowLeft':
      return moveTo(v, band, gridUp(cur) - CONTEXT_THRESHOLD_STEP)
    case 'PageUp':
      return moveTo(v, band, gridDown(cur) + CONTEXT_THRESHOLD_PAGE)
    case 'PageDown':
      return moveTo(v, band, gridUp(cur) - CONTEXT_THRESHOLD_PAGE)
    case 'Home':
      return moveTo(v, band, min)
    case 'End':
      return moveTo(v, band, max)
    default:
      return null
  }
}

/** Position on the track (0 = MIN, 1 = MAX) to tokens on the STEP grid. */
export function valueAtRatio(ratio: number): number {
  const r = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0
  const raw = CONTEXT_THRESHOLD_MIN + r * (CONTEXT_THRESHOLD_MAX - CONTEXT_THRESHOLD_MIN)
  const snapped = Math.round(raw / CONTEXT_THRESHOLD_STEP) * CONTEXT_THRESHOLD_STEP
  return Math.min(CONTEXT_THRESHOLD_MAX, Math.max(CONTEXT_THRESHOLD_MIN, snapped))
}

export function ratioOf(tokens: number): number {
  return (tokens - CONTEXT_THRESHOLD_MIN) / (CONTEXT_THRESHOLD_MAX - CONTEXT_THRESHOLD_MIN)
}

/** The handle a click on the bare track should move. */
export function nearestBand(v: ContextThresholds, tokens: number): ContextBand {
  let best: ContextBand = 'warn'
  for (const band of CONTEXT_BANDS) {
    if (Math.abs(v[band] - tokens) < Math.abs(v[best] - tokens)) best = band
  }
  return best
}

/** Tokens as thousands, one decimal at most: 400000 -> "400", 405500 -> "405.5". */
export function formatThousands(tokens: number): string {
  const k = Math.round(tokens / 100) / 10
  return Number.isInteger(k) ? String(k) : k.toFixed(1)
}
