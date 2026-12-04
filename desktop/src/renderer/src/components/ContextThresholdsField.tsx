import { useEffect, useRef, useState } from 'react'
import {
  CONTEXT_THRESHOLD_MAX,
  CONTEXT_THRESHOLD_MIN,
  DEFAULT_CONTEXT_THRESHOLDS,
  type ContextBand,
  type ContextThresholds
} from '@shared/context-thresholds'
import {
  CONTEXT_BANDS,
  boundsOf,
  formatThousands,
  isThresholdKey,
  moveTo,
  nearestBand,
  ratioOf,
  stepThreshold,
  valueAtRatio
} from '../context-thresholds-slider'
import { useT } from '../i18n'

function sameThresholds(a: ContextThresholds, b: ContextThresholds): boolean {
  return a.warn === b.warn && a.high === b.high && a.critical === b.critical
}

function pct(tokens: number): string {
  return `${ratioOf(tokens) * 100}%`
}

export function ContextThresholdsField({
  value,
  onChange
}: {
  value: ContextThresholds
  onChange: (next: ContextThresholds) => void
}): React.JSX.Element {
  const t = useT()
  // Local copy: keys pressed faster than the config round-trip must chain on
  // the last position, not on the stored one.
  const [local, setLocal] = useState<ContextThresholds>(value)
  const localRef = useRef(local)
  const drag = useRef<{ band: ContextBand; pointerId: number } | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (drag.current === null) {
      localRef.current = value
      setLocal(value)
    }
  }, [value])

  const show = (next: ContextThresholds): void => {
    localRef.current = next
    setLocal(next)
  }
  const commit = (next: ContextThresholds): void => {
    show(next)
    onChange(next)
  }

  const bandName: Record<ContextBand, string> = {
    warn: t('settings.contextThresholdWarn'),
    high: t('settings.contextThresholdHigh'),
    critical: t('settings.contextThresholdCritical')
  }

  const tokensAt = (clientX: number): number | null => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return null
    return valueAtRatio((clientX - rect.left) / rect.width)
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || drag.current !== null) return
    const tokens = tokensAt(e.clientX)
    const thumbBand = (e.target as HTMLElement).dataset.band as ContextBand | undefined
    const band = thumbBand ?? (tokens === null ? null : nearestBand(localRef.current, tokens))
    if (!band) return
    e.preventDefault()
    drag.current = { band, pointerId: e.pointerId }
    e.currentTarget.setPointerCapture(e.pointerId)
    // preventDefault above cancels the native focus; a mouse gesture must not paint the keyboard ring.
    trackRef.current?.querySelector<HTMLElement>(`[data-band="${band}"]`)?.focus({ focusVisible: false })
    if (!thumbBand && tokens !== null) {
      const next = moveTo(localRef.current, band, tokens)
      if (next) show(next)
    }
  }
  const owns = (e: React.PointerEvent): boolean => drag.current !== null && drag.current.pointerId === e.pointerId
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const owner = drag.current
    if (owner === null || !owns(e)) return
    const tokens = tokensAt(e.clientX)
    if (tokens === null) return
    const next = moveTo(localRef.current, owner.band, tokens)
    if (next) show(next)
  }
  // After a pointerup the gesture is already cleared, so the lostpointercapture that follows is a no-op.
  const endDrag = (e: React.PointerEvent): void => {
    if (!owns(e)) return
    drag.current = null
    if (!sameThresholds(localRef.current, value)) onChange(localRef.current)
  }
  const cancelDrag = (e: React.PointerEvent): void => {
    if (!owns(e)) return
    drag.current = null
    show(value)
  }

  const atDefaults = sameThresholds(local, DEFAULT_CONTEXT_THRESHOLDS)

  return (
    <div className="field">
      <span id="ctx-thr-label">{t('settings.contextThresholds')}</span>
      <div
        ref={trackRef}
        className="ctx-thr-track"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
      >
        <div
          className="ctx-thr-seg ctx-thr-warn"
          style={{ left: pct(local.warn), width: `calc(${pct(local.high)} - ${pct(local.warn)})` }}
        />
        <div
          className="ctx-thr-seg ctx-thr-high"
          style={{ left: pct(local.high), width: `calc(${pct(local.critical)} - ${pct(local.high)})` }}
        />
        <div
          className="ctx-thr-seg ctx-thr-critical"
          style={{ left: pct(local.critical), right: 0 }}
        />
        {CONTEXT_BANDS.map((band) => {
          const { min, max } = boundsOf(local, band)
          return (
            <div
              key={band}
              data-band={band}
              role="slider"
              tabIndex={0}
              className={`ctx-thr-thumb ctx-thr-${band}`}
              style={{ left: pct(local[band]) }}
              aria-label={bandName[band]}
              aria-describedby="ctx-thr-label"
              aria-orientation="horizontal"
              aria-valuemin={min}
              aria-valuemax={max}
              aria-valuenow={local[band]}
              aria-valuetext={t('settings.contextThresholdValue', { k: formatThousands(local[band]) })}
              onKeyDown={(e) => {
                if (!isThresholdKey(e.key)) return
                e.preventDefault()
                const next = stepThreshold(localRef.current, band, e.key)
                if (next) commit(next)
              }}
            />
          )
        })}
      </div>
      <div className="effort-ends">
        <span>{formatThousands(CONTEXT_THRESHOLD_MIN)} k</span>
        <span>{formatThousands(CONTEXT_THRESHOLD_MAX)} k</span>
      </div>
      <div className="ctx-thr-legend">
        {CONTEXT_BANDS.map((band) => (
          <span key={band} className={`ctx-thr-legend-item ctx-thr-${band}`}>
            <span className="ctx-thr-swatch" aria-hidden="true" />
            {bandName[band]} <strong>{formatThousands(local[band])} k</strong>
          </span>
        ))}
        <button
          type="button"
          className="btn btn-sm ctx-thr-reset"
          disabled={atDefaults}
          onClick={() => commit({ ...DEFAULT_CONTEXT_THRESHOLDS })}
        >
          {t('settings.contextThresholdsReset')}
        </button>
      </div>
      <small>{t('settings.contextThresholdsHelp')}</small>
    </div>
  )
}
