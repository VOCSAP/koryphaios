import { useEffect, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import type { CompanionDecisionResult, CompanionDevice, CompanionInfo } from '@shared/types'
import { companionDeviceCode, type CompanionCandidateView } from '../../../shared/companion-pairing'
import { GLYPHS, GLYPH_ACTIONS } from './icons'
import { useDeck } from '../store'
import { useT } from '../i18n'

const GROUP_LENGTH = 4

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'

type Refusal = Extract<CompanionDecisionResult, { ok: false }>['reason']

const REFUSAL_TEXT: Record<Refusal, string> = {
  mismatch: 'companion.refusal.mismatch',
  'not-armed': 'companion.refusal.notArmed',
  'stale-epoch': 'companion.refusal.staleEpoch',
  'unknown-candidate': 'companion.refusal.unknownCandidate',
  expired: 'companion.refusal.expired',
  'bad-credential': 'companion.refusal.badCredential',
  locked: 'companion.refusal.locked'
}

export interface CompanionClock {
  now(): number
  /** Runs `fn` once after `ms`; returns the cancel function. */
  setTimer(fn: () => void, ms: number): () => void
}

const SYSTEM_CLOCK: CompanionClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const id = setTimeout(fn, ms)
    return () => clearTimeout(id)
  }
}

export function fingerprintGroups(fingerprint: string): string[] {
  const hex = fingerprint.toLowerCase()
  const groups: string[] = []
  for (let i = 0; i < hex.length; i += GROUP_LENGTH) groups.push(hex.slice(i, i + GROUP_LENGTH))
  return groups
}

/** The phone spaces the number to make it readable. */
export function normalizeCodeInput(text: string): string {
  return text.replace(/\s+/g, '')
}

function qrSvg(text: string): string {
  const qr = qrcode(0, 'M')
  // The library keeps the low byte of each character, so it is handed the UTF-8
  // bytes as characters. Its byte function would do it, but every code in the app shares it.
  qr.addData(String.fromCharCode(...new TextEncoder().encode(text)))
  qr.make()
  return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true })
}

const candidateKey = (c: CompanionCandidateView): string => `${c.ref.armEpoch}:${c.ref.candidateId}`

interface CandidateRowProps {
  view: CompanionCandidateView
  now: number
  onDecided: () => void
  onError: (msg: string) => void
}

function CandidateRow({ view, now, onDecided, onError }: CandidateRowProps): React.JSX.Element {
  const t = useT()
  const { clientKeyFingerprint, candidateId } = view.ref
  const groups = fingerprintGroups(clientKeyFingerprint)
  // Compared with what is typed and never rendered: the phone is where it is read.
  const [code, setCode] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [busy, setBusy] = useState(false)

  const remainingMs = view.expiresAtEpochMs - now
  const expired = remainingMs <= 0
  const locked = refusal === 'locked'
  const matches = code !== null && normalizeCodeInput(typed) === code

  useEffect(() => {
    void companionDeviceCode(clientKeyFingerprint, candidateId)
      .then(setCode)
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        onError(msg)
        window.api.reportError('companion', `device code failed: ${msg}`)
      })
  }, [clientKeyFingerprint, candidateId])

  const decide = async (kind: 'confirm' | 'reject'): Promise<void> => {
    setBusy(true)
    setRefusal(null)
    try {
      const result =
        kind === 'confirm' ? await window.api.companionConfirm(view.ref) : await window.api.companionReject(view.ref)
      if (result.ok) onDecided()
      else setRefusal(result.reason)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      onError(msg)
      window.api.reportError('companion', `${kind} failed: ${msg}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className={`companion-candidate${expired ? ' is-expired' : ''}`}>
      <div className="companion-candidate-meta">
        <span className="companion-device-addr">{t('companion.candidateFrom', { addr: view.addr })}</span>
        <span className="companion-candidate-expiry">
          {expired
            ? t('companion.expired')
            : t('companion.expiresIn', { seconds: String(Math.ceil(remainingMs / 1000)) })}
        </span>
      </div>
      <code className="companion-fp" aria-label={t('companion.fingerprint')}>
        {groups.map((g, i) => (
          <span key={i} className="companion-fp-group">
            {g}
          </span>
        ))}
      </code>
      <label className="companion-compare">
        <span className="companion-compare-hint">{t('companion.compareHint')}</span>
        <input
          type="text"
          inputMode="numeric"
          className="companion-compare-input"
          value={typed}
          maxLength={16}
          autoComplete="off"
          spellCheck={false}
          disabled={expired || locked || busy}
          onChange={(e) => setTyped(e.target.value)}
        />
      </label>
      {refusal && (
        <p className="companion-candidate-refusal" role="status">
          {t(REFUSAL_TEXT[refusal])}
        </p>
      )}
      <div className="modal-actions companion-candidate-actions">
        <button className="btn" disabled={busy || locked || expired} onClick={() => void decide('reject')}>
          {t('companion.reject')}
        </button>
        <button
          className="primary"
          disabled={busy || locked || expired || !matches}
          onClick={() => void decide('confirm')}
        >
          {t('companion.confirm')}
        </button>
      </div>
    </li>
  )
}

export interface CompanionDialogProps {
  clock?: CompanionClock
}

export function CompanionDialog({ clock = SYSTEM_CLOCK }: CompanionDialogProps = {}): React.JSX.Element {
  const t = useT()
  const openCompanion = useDeck((s) => s.openCompanion)
  const [info, setInfo] = useState<CompanionInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [devices, setDevices] = useState<CompanionDevice[]>([])
  const [candidates, setCandidates] = useState<CompanionCandidateView[]>([])
  const [now, setNow] = useState(() => clock.now())
  const clockRef = useRef(clock)
  clockRef.current = clock
  const modalRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    closeRef.current?.focus()
  }, [])

  // Every open dialog listens on window in the capture phase, and
  // stopPropagation does not stop a second listener on the same target: an
  // Escape aimed at another dialog must be ignored here, not raced.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const modal = modalRef.current
      if (!modal) return
      const inside = e.target instanceof Node && modal.contains(e.target)
      if (e.key === 'Escape') {
        if (!inside) return
        e.stopPropagation()
        openCompanion(false)
        return
      }
      if (e.key !== 'Tab') return
      const items = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE)]
      if (items.length === 0) return
      const first = items[0]!
      const last = items[items.length - 1]!
      if (e.shiftKey ? !inside || document.activeElement === first : !inside || document.activeElement === last) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [openCompanion])

  const refreshDevices = (): void => {
    void window.api
      .companionDevices()
      .then(setDevices)
      .catch((e: unknown) => {
        setDevices([])
        window.api.reportError('companion', `device list failed: ${e instanceof Error ? e.message : String(e)}`)
      })
  }

  const refreshCandidates = (): void => {
    void window.api
      .companionCandidates()
      .then((list) => {
        setCandidates(list)
        setNow(clockRef.current.now())
      })
      .catch((e: unknown) => {
        setCandidates([])
        window.api.reportError('companion', `candidate list failed: ${e instanceof Error ? e.message : String(e)}`)
      })
  }

  useEffect(() => {
    void window.api
      .companionStatus()
      .then(setInfo)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
    refreshDevices()
    refreshCandidates()
    // companion:changed also fires when a phone proposes a key.
    const offChanged = window.api.onCompanionChanged((i) => {
      setInfo(i)
      refreshDevices()
      refreshCandidates()
    })
    const offConnected = window.api.onCompanionDeviceConnected(refreshDevices)
    return () => {
      offChanged()
      offConnected()
    }
  }, [])

  // The main process drops an expired candidate lazily and sends no event, so
  // the countdown and the expiry are driven from here.
  useEffect(() => {
    if (candidates.length === 0) return
    const soonest = Math.min(...candidates.map((c) => c.expiresAtEpochMs))
    const untilExpiry = soonest - now
    const expiredNow = untilExpiry <= 0
    return clock.setTimer(
      () => {
        setNow(clock.now())
        if (expiredNow) refreshCandidates()
      },
      expiredNow ? 1000 : Math.min(1000, untilExpiry)
    )
  }, [candidates, now, clock])

  const revoke = async (id: string): Promise<void> => {
    try {
      await window.api.companionRevoke(id)
      refreshDevices()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const revokeAll = async (): Promise<void> => {
    try {
      await window.api.companionRevokeAll()
      refreshDevices()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const start = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setInfo(await window.api.companionStart())
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      window.api.reportError('companion', `start failed: ${msg}`)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    setBusy(true)
    try {
      setInfo(await window.api.companionStop())
      setCandidates([])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const onDecided = (): void => {
    refreshCandidates()
    refreshDevices()
  }

  const qr = info?.running ? info.qr : null

  return (
    <div className="modal-backdrop" onMouseDown={() => openCompanion(false)}>
      <div
        ref={modalRef}
        className="modal companion-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="companion-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2 id="companion-title">
            {GLYPHS.companion} {t('companion.title')}
          </h2>
          <button
            ref={closeRef}
            className="icon-btn"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={() => openCompanion(false)}
          >
            {GLYPH_ACTIONS.close}
          </button>
        </header>
        <div className="companion-body">
          {!info?.running && (
            <>
              <p className="companion-hint">{t('companion.hint')}</p>
              <button className="primary" disabled={busy} onClick={() => void start()}>
                {t('companion.start')}
              </button>
            </>
          )}
          {qr && (
            <>
              <p className="companion-hint">{t('companion.scanHint')}</p>
              {/* qrcode-generator emits a self-contained <svg> from our own QR text. */}
              <div className="companion-qr" dangerouslySetInnerHTML={{ __html: qrSvg(qr) }} />
              {info?.lanInterface && (
                <p className="companion-hint">{t('companion.interface', { iface: info.lanInterface })}</p>
              )}
              <p className="companion-hint companion-warn">{t('companion.appOnly')}</p>
            </>
          )}
          {info?.running && candidates.length > 0 && (
            <section className="companion-candidates">
              <h3>{t('companion.candidates')}</h3>
              <ul className="companion-candidate-list">
                {candidates.map((c) => (
                  <CandidateRow
                    key={candidateKey(c)}
                    view={c}
                    now={now}
                    onDecided={onDecided}
                    onError={setError}
                  />
                ))}
              </ul>
            </section>
          )}
          {info?.running && !qr && (
            <p className="companion-hint">{t('companion.paired', { count: String(info.clients) })}</p>
          )}
          {info?.running && (
            <section className="companion-devices">
              <div className="companion-devices-head">
                <h3>{t('companion.devices')}</h3>
                {devices.length > 0 && (
                  <button className="link-btn" onClick={() => void revokeAll()}>
                    {t('companion.revokeAll')}
                  </button>
                )}
              </div>
              {devices.length === 0 ? (
                <p className="companion-hint">{t('companion.noDevices')}</p>
              ) : (
                <ul className="companion-device-list">
                  {devices.map((d) => (
                    <li key={d.id}>
                      <span className="companion-device-addr">{d.addr}</span>
                      <button className="link-btn" onClick={() => void revoke(d.id)}>
                        {t('companion.revoke')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {info?.running && (
            <button className="btn danger" disabled={busy} onClick={() => void stop()}>
              {t('companion.stop')}
            </button>
          )}
          {error && <div className="companion-error">{error}</div>}
        </div>
      </div>
    </div>
  )
}
