import { useEffect, useState } from 'react'
import {
  bannerKind,
  conflictReading,
  lotFactsKey,
  lotFactsText,
  lotQuarantineKey,
  lotQuarantineText,
  replicaOfflineTextKey
} from '@shared/status-banner'
import { errorText, roadmapConflictCount, useDeck } from '../store'
import { useT } from '../i18n'
import { GLYPH_BADGES } from './icons'
import { OPERATOR_TRUST_TEXT } from './OperatorTrustDialog'

/** A banner and not a toast: what it tells is a state, which clears on its own, not an event. */
export function StatusBanner(): React.JSX.Element | null {
  const t = useT()
  const status = useDeck((s) => s.brokerStatus)
  const operatorTrust = useDeck((s) => s.operatorTrustStatus)
  const dismissed = useDeck((s) => s.offlineBannerDismissed)
  const dismiss = useDeck((s) => s.dismissOfflineBanner)
  const sync = useDeck((s) => s.roadmapSync.status)
  // This project's conflicts, the same producer as the rail badge: a banner
  // counting the broker's cross-project total would send the operator to a
  // board showing none.
  const conflicts = useDeck(roadmapConflictCount)
  const reading = conflictReading(useDeck((s) => s.roadmapSync))
  const setView = useDeck((s) => s.setView)
  // The mobile roadmap (RoadmapList) has no filter row to show the narrowing
  // on, so there the button only switches view.
  const mobile = useDeck((s) => s.mobile)
  const openConflicts = useDeck((s) => s.openRoadmapConflictsFilter)
  const openTrustDialog = useDeck((s) => s.openOperatorTrustDialog)
  const retryTrust = useDeck((s) => s.retryOperatorTrust)
  const trustRetrying = useDeck((s) => s.operatorTrustRetrying)
  const hostRoadmapMcp = useDeck((s) => s.hostRoadmapMcp)
  const hostRoadmapRetrying = useDeck((s) => s.hostRoadmapMcpRetrying)
  const retryHostRoadmap = useDeck((s) => s.retryHostRoadmapMcp)
  const [brokerStarting, setBrokerStarting] = useState(false)
  // Kept after a failed Start: the marker is already gone by then, so the strip
  // falls back to broker-down, which must still say why the broker is not up.
  const [brokerStartError, setBrokerStartError] = useState<string | null>(null)
  const brokerUp = status?.up ?? null
  useEffect(() => {
    if (brokerUp) setBrokerStartError(null)
  }, [brokerUp])
  const factsKey = lotFactsKey(sync)
  const [hiddenFacts, setHiddenFacts] = useState<string | null>(null)
  // Forgotten as soon as a count moves, so that a count coming back is shown again.
  useEffect(() => {
    setHiddenFacts((hidden) => (hidden === factsKey ? hidden : null))
  }, [factsKey])
  const quarantineKey = lotQuarantineKey(sync)
  const [hiddenQuarantine, setHiddenQuarantine] = useState<string | null>(null)
  useEffect(() => {
    setHiddenQuarantine((hidden) => (hidden === quarantineKey ? hidden : null))
  }, [quarantineKey])

  const startBroker = async (): Promise<void> => {
    setBrokerStarting(true)
    setBrokerStartError(null)
    try {
      const result = await window.api.startBroker()
      if (!result.ok) setBrokerStartError(result.error)
    } catch (e) {
      window.api.reportError('banner', `broker start: ${errorText(e)}`)
      setBrokerStartError(errorText(e))
    } finally {
      setBrokerStarting(false)
    }
  }

  const kind = bannerKind({
    brokerManualStop: status?.manualStop != null,
    brokerUp: status === null ? null : status.up,
    // Dismiss is per-outage: hiding this outage's banner must not hide the
    // next one's (a new outage carries a new `since`). The NavRail red dot
    // stays as the residual indicator while hidden.
    brokerDismissed: status !== null && dismissed === status.since,
    operatorTrust: operatorTrust.state,
    conflicts,
    reading,
    status: sync,
    hostRoadmapMcp,
    lotFactsDismissed: factsKey !== null && hiddenFacts === factsKey,
    lotQuarantineDismissed: quarantineKey !== null && hiddenQuarantine === quarantineKey
  })

  // The operator's own choice, so the amber of a state only they can move, not
  // the red of an outage; no Dismiss, since only Start ends it.
  if (kind === 'broker-stopped') {
    return (
      <div className="status-banner status-banner-warn" role="status">
        <button
          type="button"
          className="status-banner-cta"
          disabled={brokerStarting}
          title={brokerStartError ?? undefined}
          onClick={() => void startBroker()}
        >
          <span className="status-banner-text">
            {GLYPH_BADGES.warning} {t('banner.brokerStopped')}
            {brokerStartError ? <span className="status-banner-detail">: {brokerStartError}</span> : null}
          </span>
          <span className="status-banner-action">
            {brokerStarting ? t('banner.brokerStarting') : t('banner.brokerStart')}
          </span>
        </button>
      </div>
    )
  }

  if (kind === 'broker-down' && status !== null) {
    const since = new Date(status.since).toLocaleTimeString()
    const detail = brokerStartError ?? status.lastError
    return (
      <div className="status-banner status-banner-error" role="alert">
        <span className="status-banner-text" title={detail ?? undefined}>
          {GLYPH_BADGES.warning} {t('banner.brokerDown', { time: since })}
          {detail ? <span className="status-banner-detail"> — {detail}</span> : null}
        </span>
        <button className="status-banner-action" onClick={() => void window.api.retryBroker()}>
          {t('banner.retry')}
        </button>
        <button className="status-banner-action" onClick={dismiss}>
          {t('banner.dismiss')}
        </button>
      </div>
    )
  }

  // The remedy (command, runbook, fingerprint) does not fit a 38px line, so the
  // banner keeps one short sentence and the dialog carries the rest.
  const operatorTrustText = kind?.startsWith('operator-') ? OPERATOR_TRUST_TEXT[operatorTrust.state] : undefined
  if (operatorTrustText) {
    const unconfigured = kind === 'operator-unconfigured'
    return (
      <div className={`status-banner ${unconfigured ? 'status-banner-info' : 'status-banner-error'}`} role={unconfigured ? 'status' : 'alert'}>
        <span className="status-banner-text">
          {GLYPH_BADGES.warning} {t(operatorTrustText)}
        </span>
        <button className="status-banner-action" onClick={() => openTrustDialog(true)}>
          {t('banner.operatorDetails')}
        </button>
        <button
          className="status-banner-action"
          disabled={trustRetrying}
          onClick={() => void retryTrust()}
        >
          {trustRetrying ? t('operatorTrust.retrying') : t('banner.retry')}
        </button>
      </div>
    )
  }

  // The operator fixes this outside the Deck (claude mcp add), so the only
  // action is Retry, which re-runs the probe once they have.
  if (kind === 'host-roadmap-missing' || kind === 'host-roadmap-wrong-scope') {
    const remedy = t(kind === 'host-roadmap-missing' ? 'banner.hostRoadmapMissing' : 'banner.hostRoadmapWrongScope')
    return (
      <div className="status-banner status-banner-warn" role="status">
        <span className="status-banner-text" title={remedy}>
          {GLYPH_BADGES.warning} {remedy}
        </span>
        <button className="status-banner-action" disabled={hostRoadmapRetrying} onClick={() => void retryHostRoadmap()}>
          {hostRoadmapRetrying ? t('operatorTrust.retrying') : t('banner.retry')}
        </button>
      </div>
    )
  }

  // The conflicts appear exactly when the offline banner goes away, so without
  // this the reconnection reads as "everything is fine again" while the board
  // silently fills with cards nobody arbitrated.
  if (kind === 'conflicts') {
    const told = (count: number): number | string => (reading.partial ? `${count}+` : count)
    const sentence =
      reading.lots === 0
        ? t('banner.roadmapConflicts', { count: told(conflicts) })
        : conflicts === 0
          ? t('banner.lotConflicts', { count: told(reading.lots) })
          : t('banner.cardAndLotConflicts', { cards: told(conflicts), lots: told(reading.lots) })
    return (
      <div className="status-banner status-banner-warn" role="status">
        <span className="status-banner-text" title={sentence}>
          {GLYPH_BADGES.scales} {sentence}
        </span>
        <button
          className="status-banner-action"
          // The board filter narrows to conflicted cards: with lot conflicts alone it would show nothing.
          onClick={() => (mobile || conflicts === 0 ? setView('roadmap') : openConflicts())}
        >
          {t('banner.openRoadmap')}
        </button>
      </div>
    )
  }

  // No Retry: the poll reads again on its own, and the count is unknown until it succeeds.
  if (kind === 'conflicts-partial') {
    const sentence = t('banner.conflictsPartial')
    return (
      <div className="status-banner status-banner-error" role="alert">
        <span className="status-banner-text" title={sentence}>
          {GLYPH_BADGES.warning} {sentence}
        </span>
      </div>
    )
  }

  // A refusal is a validation the upstream will keep rejecting, so no Retry:
  // `last_error` names it, and only an edit to the card can clear it.
  if (kind === 'refused') {
    return (
      <div className="status-banner status-banner-warn" role="status">
        <span className="status-banner-text" title={sync.last_error ?? undefined}>
          {GLYPH_BADGES.warning} {t('banner.pushRefused', { count: sync.refused ?? 0 })}
          {sync.last_error ? (
            <span className="status-banner-detail"> — {sync.last_error}</span>
          ) : null}
        </span>
      </div>
    )
  }

  const lotText =
    kind === 'lot-quarantine' ? lotQuarantineText(sync) : kind === 'lot-facts-stuck' ? lotFactsText(sync) : null
  if (lotText) {
    const sentence = t(lotText.key, { count: lotText.count })
    return (
      <div className="status-banner status-banner-warn" role="status">
        <span className="status-banner-text" title={sentence}>
          {GLYPH_BADGES.warning} {sentence}
        </span>
        <button
          type="button"
          className="status-banner-action"
          onClick={() => (kind === 'lot-quarantine' ? setHiddenQuarantine(quarantineKey) : setHiddenFacts(factsKey))}
        >
          {t('banner.dismiss')}
        </button>
      </div>
    )
  }

  // The local broker answers; only its upstream does not. No Retry: the
  // replication loop re-arms itself, and a button that cannot shorten the
  // outage would only invite the operator to press it.
  //
  // Same tone and layout for all three offline_reason values on purpose: none
  // of them changes what the Deck does (retry backoff and federation dormancy
  // run identically regardless of cause), only which sentence names the cause
  // truthfully -- 'stale_upstream' and 'refused' are not network outages, and
  // calling them one sends the operator looking for a problem that is not there.
  if (kind === 'replica-offline') {
    const textKey = replicaOfflineTextKey(sync.offline_reason)
    return (
      <div className="status-banner status-banner-info" role="status">
        <span className="status-banner-text">
          {GLYPH_BADGES.beacon} {t(textKey, { count: sync.pending_push ?? 0 })}
          {sync.last_error ? (
            <span className="status-banner-detail"> — {sync.last_error}</span>
          ) : null}
        </span>
      </div>
    )
  }

  // No Retry for the same reason: the outbox re-arms itself, and `last_failure`
  // names what keeps the order from leaving.
  if (kind === 'queue-undelivered') {
    const failure = sync.queue_outbox?.last_failure ?? null
    return (
      <div className="status-banner status-banner-warn" role="status">
        <span className="status-banner-text" title={failure ?? undefined}>
          {GLYPH_BADGES.warning} {t('banner.queueUndelivered', { count: sync.queue_outbox?.pending ?? 0 })}
          {failure ? <span className="status-banner-detail"> — {failure}</span> : null}
        </span>
      </div>
    )
  }

  return null
}
