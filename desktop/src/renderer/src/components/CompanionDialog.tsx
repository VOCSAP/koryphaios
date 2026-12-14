import { useEffect, useId, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import type {
  CompanionDecisionResult,
  CompanionDevice,
  CompanionEndpoint,
  CompanionEndpointState,
  CompanionInfo,
  CompanionInterface,
  CompanionInterfaceChoice,
  CompanionSelection,
  CompanionStartError
} from '@shared/types'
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

const START_ERROR_TEXT: Record<CompanionStartError, string> = {
  'companion-selection-invalid': 'companion.startError.selectionInvalid',
  'companion-interface-unavailable': 'companion.startError.interfaceUnavailable',
  'companion-bind-failed': 'companion.startError.bindFailed'
}

/** The code is the Error message, but an invoke rejection arrives prefixed, so it is matched by inclusion. */
export function startErrorKey(message: string): string | null {
  const code = (Object.keys(START_ERROR_TEXT) as CompanionStartError[]).find((c) => message.includes(c))
  return code ? START_ERROR_TEXT[code] : null
}

const ENDPOINT_STATE_TEXT: Record<CompanionEndpointState, string> = {
  listening: 'companion.state.listening',
  'interface-lost': 'companion.state.interfaceLost',
  'port-unavailable': 'companion.state.portUnavailable'
}

const ROLE_TEXT: Record<CompanionEndpoint['role'], string> = {
  lan: 'companion.role.lan',
  vpn: 'companion.role.vpn'
}

/** 100.64.0.0/10, the shared range overlay VPNs such as Tailscale hand out. */
export function isCgnatAddress(address: string): boolean {
  const [a, b] = address.split('.').map(Number)
  return a === 100 && b !== undefined && b >= 64 && b <= 127
}

const choiceValue = (c: CompanionInterfaceChoice): string => JSON.stringify([c.iface, c.address])
const sameChoice = (a: CompanionInterfaceChoice, b: CompanionInterfaceChoice): boolean =>
  a.iface === b.iface && a.address === b.address

/**
 * LAN takes the pair a start without selection would bind. VPN takes the lone
 * CGNAT candidate only: with two of them, guessing would pick a network for the
 * operator.
 */
export function prefillSelection(list: CompanionInterface[]): {
  lan: CompanionInterfaceChoice | null
  vpn: CompanionInterfaceChoice | null
} {
  const lanItem = list.find((i) => i.isDefault) ?? list[0]
  const lan = lanItem ? { iface: lanItem.iface, address: lanItem.address } : null
  const cgnat = list.filter((i) => isCgnatAddress(i.address))
  const only = cgnat.length === 1 ? cgnat[0]! : null
  const vpn = only && only.address !== lan?.address ? { iface: only.iface, address: only.address } : null
  return { lan, vpn }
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

const QR_CELL = 5
/** The quiet zone the QR spec requires; the library's `margin` counts viewBox units, not modules. */
const QR_QUIET_MODULES = 4

function qrSvg(text: string): string {
  const qr = qrcode(0, 'M')
  // The library keeps the low byte of each character, so it is handed the UTF-8
  // bytes as characters. Its byte function would do it, but every code in the app shares it.
  qr.addData(String.fromCharCode(...new TextEncoder().encode(text)))
  qr.make()
  return qr.createSvgTag({ cellSize: QR_CELL, margin: QR_QUIET_MODULES * QR_CELL, scalable: true })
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

interface InterfaceFieldProps {
  label: string
  list: CompanionInterface[]
  choice: CompanionInterfaceChoice | null
  /** Shown as the first option and sent as null; absent for a required field. */
  noneLabel?: string
  error: string | null
  disabled: boolean
  onChange: (choice: CompanionInterfaceChoice | null) => void
}

function InterfaceField({ label, list, choice, noneLabel, error, disabled, onChange }: InterfaceFieldProps): React.JSX.Element {
  const t = useT()
  const errorId = useId()
  // A pair that left the enumeration stays the selected option, flagged, so a
  // vanished interface is never swapped for another one behind the operator.
  const missing = choice !== null && !list.some((i) => sameChoice(i, choice))
  return (
    <label className="field">
      <span>{label}</span>
      <select
        value={choice ? choiceValue(choice) : ''}
        disabled={disabled}
        aria-invalid={error !== null}
        aria-describedby={error !== null ? errorId : undefined}
        onChange={(e) => {
          const picked = list.find((i) => choiceValue(i) === e.target.value)
          onChange(picked ? { iface: picked.iface, address: picked.address } : null)
        }}
      >
        {noneLabel !== undefined && <option value="">{noneLabel}</option>}
        {missing && (
          <option value={choiceValue(choice)}>
            {t('companion.ifaceUnavailable', { iface: choice.iface, address: choice.address })}
          </option>
        )}
        {list.map((i) => (
          <option key={choiceValue(i)} value={choiceValue(i)}>
            {t('companion.ifaceOption', { iface: i.iface, address: i.address })}
          </option>
        ))}
      </select>
      {/* Always mounted: a live region inserted together with its text is not reliably announced. */}
      <small id={errorId} className={`companion-field-status${error !== null ? ' field-error' : ''}`} role="status">
        {error}
      </small>
    </label>
  )
}

function EndpointList({ endpoints }: { endpoints: CompanionEndpoint[] }): React.JSX.Element {
  const t = useT()
  const listening = endpoints.filter((e) => e.state === 'listening').length
  const notice =
    listening === 0 ? 'companion.endpointsAllLost' : listening < endpoints.length ? 'companion.endpointLost' : null
  return (
    <section className="companion-endpoints">
      <h3>{t('companion.endpoints')}</h3>
      <ul className="companion-endpoint-list">
        {endpoints.map((e) => (
          <li key={e.role} className={`companion-endpoint is-${e.state}`}>
            <span className={`dot ${e.state === 'listening' ? 'dot-running' : 'dot-exited'}`} aria-hidden="true" />
            <span className="companion-endpoint-role">{t(ROLE_TEXT[e.role])}</span>
            <span className="companion-endpoint-iface">{e.iface}</span>
            <span className="companion-endpoint-state">{t(ENDPOINT_STATE_TEXT[e.state])}</span>
            <span className="companion-endpoint-url">{e.url}</span>
          </li>
        ))}
      </ul>
      {notice !== null && (
        <p className="companion-hint companion-warn" role="status">
          {t(notice)}
        </p>
      )}
    </section>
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
  // null until the first enumeration answers; empty when it failed or found nothing, and Start then stays disabled.
  const [ifaces, setIfaces] = useState<CompanionInterface[] | null>(null)
  const [lanChoice, setLanChoice] = useState<CompanionInterfaceChoice | null>(null)
  const [vpnChoice, setVpnChoice] = useState<CompanionInterfaceChoice | null>(null)
  const prefilled = useRef(false)
  const interfaceRequest = useRef(0)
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

  // A re-read keeps the operator's choice: only the first list fills the fields.
  // Only the latest request may write: a slow earlier answer is an older inventory.
  const refreshInterfaces = (): void => {
    const request = ++interfaceRequest.current
    void window.api
      .companionInterfaces()
      .then((list) => {
        if (request !== interfaceRequest.current) return
        setIfaces(list)
        if (prefilled.current) return
        prefilled.current = true
        const seed = prefillSelection(list)
        setLanChoice(seed.lan)
        setVpnChoice(seed.vpn)
      })
      .catch((e: unknown) => {
        // A failed re-read keeps the last list: emptying it would mark the operator's choice as gone.
        if (request === interfaceRequest.current && !prefilled.current) setIfaces([])
        window.api.reportError('companion', `interface list failed: ${e instanceof Error ? e.message : String(e)}`)
      })
  }

  useEffect(() => {
    refreshInterfaces()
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

  const list = ifaces ?? []
  const missing = (c: CompanionInterfaceChoice | null): boolean => c !== null && !list.some((i) => sameChoice(i, c))
  // The main process refuses an address two interfaces carry: it cannot tell which one the operator meant.
  const shared = (c: CompanionInterfaceChoice | null): boolean =>
    c !== null && list.filter((i) => i.address === c.address).length > 1
  const sameAddress = lanChoice !== null && vpnChoice !== null && lanChoice.address === vpnChoice.address
  const fieldError = (c: CompanionInterfaceChoice | null): string | null =>
    missing(c) ? t('companion.choiceUnavailable') : shared(c) ? t('companion.sharedAddress') : null
  const lanError = fieldError(lanChoice)
  const vpnError = fieldError(vpnChoice) ?? (sameAddress ? t('companion.sameAddress') : null)
  const selection: CompanionSelection | null =
    lanChoice === null ? null : vpnChoice ? { lan: lanChoice, vpn: vpnChoice } : { lan: lanChoice }
  const canStart = selection !== null && lanError === null && vpnError === null

  const start = async (): Promise<void> => {
    // Main requires an explicit selection, even when the prefill is what it would pick.
    if (selection === null) return
    setBusy(true)
    setError(null)
    try {
      setInfo(await window.api.companionStart(selection))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const key = startErrorKey(msg)
      setError(key ? t(key) : msg)
      window.api.reportError('companion', `start failed: ${msg}`)
      // The OS may have changed under the open dialog; the re-read flags what vanished.
      refreshInterfaces()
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
              {list.length > 0 || lanChoice !== null ? (
                <div className="companion-setup">
                  <InterfaceField
                    label={t('companion.lan')}
                    list={list}
                    choice={lanChoice}
                    error={lanError}
                    disabled={busy}
                    onChange={setLanChoice}
                  />
                  <InterfaceField
                    label={t('companion.vpn')}
                    list={list}
                    choice={vpnChoice}
                    noneLabel={t('companion.vpnNone')}
                    error={vpnError}
                    disabled={busy}
                    onChange={setVpnChoice}
                  />
                </div>
              ) : (
                ifaces !== null && <p className="companion-hint companion-warn">{t('companion.noInterfaces')}</p>
              )}
              <div className="companion-start-row">
                {ifaces !== null && (
                  <button className="btn" disabled={busy} onClick={refreshInterfaces}>
                    {t('companion.rereadInterfaces')}
                  </button>
                )}
                <button className="primary" disabled={busy || !canStart} onClick={() => void start()}>
                  {t('companion.start')}
                </button>
              </div>
            </>
          )}
          {qr && (
            <>
              <p className="companion-hint">{t('companion.scanHint')}</p>
              {/* qrcode-generator emits a self-contained <svg> from our own QR text. */}
              <div className="companion-qr" dangerouslySetInnerHTML={{ __html: qrSvg(qr) }} />
              <p className="companion-hint companion-warn">{t('companion.appOnly')}</p>
            </>
          )}
          {info?.running && info.endpoints.length > 0 && <EndpointList endpoints={info.endpoints} />}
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
