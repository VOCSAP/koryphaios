// Companion v2 identity contract and enrolment machine. Pure: no node:* and no
// electron, because the mobile shell imports it too. Time and every generated
// secret or id are injected.
//
// Four identifiers, never interchangeable:
//  - deckId: one Deck instance. The registry key; an origin or a certificate
//    is only a way to reach it.
//  - armEpoch: new at every arm; everything granted under an older one is dead.
//  - clientKeyFingerprint: SHA-256 of the client's SPKI. It enters this module
//    only through a CompanionTransportIdentity built by the server from the TLS
//    session; a copy of it inside client JSON is a claim, never an identity.
//  - candidateId: one immutable enrolment request.

export const COMPANION_QR_VERSION = 2
/** One Deck may be reachable at a few addresses (LAN, VPN); more is a malformed code. */
export const COMPANION_QR_MAX_ENDPOINTS = 4
export const COMPANION_QR_MAX_CHARS = 2048
/** Same bound as the mobile host list: the bytes come off a camera. */
export const COMPANION_MAX_DECKS = 12
/** Per label value, in code points: every character makes the code denser. */
export const COMPANION_LABEL_MAX_POINTS = 32

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_ADDR_LENGTH = 64

export interface CompanionQrEndpoint {
  origin: string
  /** SHA-256 of the server certificate this endpoint must present. */
  serverCertFingerprint: string
}

/** What a phone shows for a Deck. Display only: never identity, never trust. */
export interface CompanionQrLabel {
  project: string
  host: string
}

export interface CompanionQrV2 {
  mode: 'companion'
  v: 2
  deckId: string
  armEpoch: string
  endpoints: CompanionQrEndpoint[]
  token: string
  label?: CompanionQrLabel
}

export type CompanionQrRefusal =
  | 'too-large'
  | 'not-json'
  | 'shape'
  | 'mode'
  | 'version'
  | 'deck-id'
  | 'arm-epoch'
  | 'token'
  | 'endpoints'
  | 'origin'
  | 'pin'
  | 'label'

export type CompanionQrParse = { ok: true; qr: CompanionQrV2 } | { ok: false; reason: CompanionQrRefusal }

/** The bare `https://host[:port]` of an https URL, or null for anything carrying more than an origin. */
export function normalizeCompanionOrigin(input: string): string | null {
  if (/[?#@]/.test(input) || !URL.canParse(input)) return null
  const url = new URL(input)
  if (url.protocol !== 'https:' || url.pathname !== '/') return null
  return url.origin
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o)
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k))
}

// C0, C1, bidi controls and lone surrogates disguise a name; a quote or a
// backslash would need an escape, which the code never carries.
const LABEL_STRIPPED = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff"\\]/gu

function cleanLabelText(raw: string): string {
  return Array.from(raw.replace(LABEL_STRIPPED, '').trim()).slice(0, COMPANION_LABEL_MAX_POINTS).join('').trim()
}

export function companionDeckNames(projectDir: string, host: string): CompanionQrLabel {
  const segments = projectDir.split(/[/\\]/).filter(Boolean)
  const driveRoot = segments.length === 1 && /^[A-Za-z]:$/.test(segments[0]!)
  return { project: driveRoot ? '' : (segments.at(-1) ?? ''), host }
}

/** The only shape of a label: what the Deck prints and what the parser accepts. Undefined when a name is left empty. */
export function companionQrLabel(project: string, host: string): CompanionQrLabel | undefined {
  const label = { project: cleanLabelText(project), host: cleanLabelText(host) }
  return label.project && label.host ? label : undefined
}

function parseLabel(value: unknown): CompanionQrLabel | null {
  if (!isRecord(value) || !hasExactKeys(value, ['project', 'host'])) return null
  const { project, host } = value
  if (typeof project !== 'string' || typeof host !== 'string') return null
  const produced = companionQrLabel(project, host)
  return produced?.project === project && produced.host === host ? produced : null
}

const refuse = (reason: CompanionQrRefusal): CompanionQrParse => ({ ok: false, reason })

/** Closed shape: an unknown key, a wrong type or an unnormalized origin refuses the whole code. */
export function parseCompanionQrV2(value: unknown): CompanionQrParse {
  const keys = ['mode', 'v', 'deckId', 'armEpoch', 'endpoints', 'token']
  if (!isRecord(value) || !hasExactKeys(value, Object.hasOwn(value, 'label') ? [...keys, 'label'] : keys)) {
    return refuse('shape')
  }
  if (value.mode !== 'companion') return refuse('mode')
  if (value.v !== COMPANION_QR_VERSION) return refuse('version')
  const { deckId, armEpoch, token, endpoints } = value
  if (typeof deckId !== 'string' || !ID_PATTERN.test(deckId)) return refuse('deck-id')
  if (typeof armEpoch !== 'string' || !ID_PATTERN.test(armEpoch)) return refuse('arm-epoch')
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return refuse('token')
  if (!Array.isArray(endpoints) || endpoints.length < 1 || endpoints.length > COMPANION_QR_MAX_ENDPOINTS) {
    return refuse('endpoints')
  }
  const parsed: CompanionQrEndpoint[] = []
  for (const endpoint of endpoints as unknown[]) {
    if (!isRecord(endpoint) || !hasExactKeys(endpoint, ['origin', 'serverCertFingerprint'])) return refuse('endpoints')
    const { origin, serverCertFingerprint } = endpoint
    if (typeof origin !== 'string' || normalizeCompanionOrigin(origin) !== origin) return refuse('origin')
    if (typeof serverCertFingerprint !== 'string' || !SHA256_HEX.test(serverCertFingerprint)) return refuse('pin')
    if (parsed.some((e) => e.origin === origin)) return refuse('endpoints')
    parsed.push({ origin, serverCertFingerprint })
  }
  const qr: CompanionQrV2 = { mode: 'companion', v: COMPANION_QR_VERSION, deckId, armEpoch, endpoints: parsed, token }
  if (!Object.hasOwn(value, 'label')) return { ok: true, qr }
  const label = parseLabel(value.label)
  return label ? { ok: true, qr: { ...qr, label } } : refuse('label')
}

/**
 * JSON.parse keeps the last of two equal keys, which would let a second `token`
 * or `deckId` override the first unseen by a reader that keeps the first. No
 * value in this shape needs an escape, so with backslashes refused every key is
 * literal text and must occur exactly as often as the validated shape has it.
 */
function hasRepeatedKey(text: string, qr: CompanionQrV2): boolean {
  const occurrences = (key: string) => text.match(new RegExp(`"${key}"\\s*:`, 'g'))?.length ?? 0
  return (
    ['mode', 'v', 'deckId', 'armEpoch', 'endpoints', 'token'].some((key) => occurrences(key) !== 1) ||
    ['label', 'project', 'host'].some((key) => occurrences(key) !== (qr.label ? 1 : 0)) ||
    ['origin', 'serverCertFingerprint'].some((key) => occurrences(key) !== qr.endpoints.length)
  )
}

export function parseCompanionQrV2Json(text: string): CompanionQrParse {
  if (text.length > COMPANION_QR_MAX_CHARS) return refuse('too-large')
  if (text.includes('\\')) return refuse('shape')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return refuse('not-json')
  }
  const parsed = parseCompanionQrV2(value)
  if (parsed.ok && hasRepeatedKey(text, parsed.qr)) return refuse('shape')
  return parsed
}

/**
 * The text a QR carries. It must survive its own parser, so a value the parser
 * would refuse (a backslash-needing character, a repeated key, an oversized
 * code) throws here instead of printing a code no phone can read.
 */
export function buildCompanionQrV2(qr: CompanionQrV2): string {
  const text = JSON.stringify(qr)
  const parsed = parseCompanionQrV2Json(text)
  if (!parsed.ok) throw new RangeError(`companion QR refused by its own parser: ${parsed.reason}`)
  return text
}

export interface CompanionDeckDescriptor {
  deckId: string
  armEpoch: string
  endpoints: CompanionQrEndpoint[]
}

/**
 * Keyed by deckId alone. Two Decks may share a certificate or reuse an address,
 * and one Deck's several addresses are one Deck. Within one armEpoch the code
 * is fixed, so a repetition must carry the same endpoints and a different
 * origin or pin is refused; a new armEpoch replaces the endpoints wholesale.
 * Null when a new Deck would exceed `max` or when one arm shows two different
 * endpoint lists (the caller tells them apart by whether the deckId is known).
 */
export function upsertCompanionDeck(
  decks: readonly CompanionDeckDescriptor[],
  qr: CompanionQrV2,
  max: number = COMPANION_MAX_DECKS
): CompanionDeckDescriptor[] | null {
  if (!Number.isInteger(max) || max < 1) throw new RangeError('max decks must be a positive integer')
  const next: CompanionDeckDescriptor = {
    deckId: qr.deckId,
    armEpoch: qr.armEpoch,
    endpoints: qr.endpoints.map((e) => ({ ...e }))
  }
  const at = decks.findIndex((d) => d.deckId === qr.deckId)
  if (at === -1) return decks.length >= max ? null : [...decks, next]
  const known = decks[at]!
  if (known.armEpoch === next.armEpoch && !sameEndpoints(known.endpoints, next.endpoints)) return null
  return decks.map((d, i) => (i === at ? next : d))
}

function sameEndpoints(a: readonly CompanionQrEndpoint[], b: readonly CompanionQrEndpoint[]): boolean {
  return a.length === b.length && a.every((e, i) => e.origin === b[i]!.origin && e.serverCertFingerprint === b[i]!.serverCertFingerprint)
}

export interface CompanionTransportIdentity {
  clientKeyFingerprint: string
  addr: string
}

/** Names one candidacy; also the tuple a confirmation must present in full. */
export interface CompanionCandidateRef {
  readonly deckId: string
  readonly armEpoch: string
  readonly candidateId: string
  readonly clientKeyFingerprint: string
}

export interface CompanionCandidateView {
  ref: CompanionCandidateRef
  addr: string
  expiresAtEpochMs: number
}

/**
 * The number the phone shows and the operator types on the Deck. Each side
 * computes it, it is never sent. The candidate id makes it differ at every
 * pairing, and whoever proposes another key from a copy of the QR code does not
 * know the phone's one. The prefix keeps this digest distinct from any other
 * hash of the same two values. The phone computes it the same way in Kotlin.
 */
export async function companionDeviceCode(fingerprint: string, candidateId: string): Promise<string> {
  const input = new TextEncoder().encode(`koryphaios-companion-code-v1\n${fingerprint}\n${candidateId}`)
  const digest = await crypto.subtle.digest('SHA-256', input)
  return (new DataView(digest).getBigUint64(0) % 1_000_000n).toString().padStart(6, '0')
}

export interface CompanionPairingBudget {
  /** Bootstrap failures per address within the window before it is locked. */
  bootstrapMaxFailures: number
  bootstrapWindowMs: number
  bootstrapLockoutMs: number
  /** Addresses with a live failure record; beyond it an untracked address is refused. */
  maxTrackedAddresses: number
  maxCandidates: number
  maxCandidatesPerAddress: number
  candidateTtlMs: number
  /** Wrong credentials per admitted key before that key's resume is locked. */
  resumeMaxFailures: number
  resumeLockoutMs: number
}

export const COMPANION_PAIRING_BUDGET: Readonly<CompanionPairingBudget> = {
  bootstrapMaxFailures: 10,
  bootstrapWindowMs: 10 * 60_000,
  bootstrapLockoutMs: 10 * 60_000,
  maxTrackedAddresses: 1024,
  maxCandidates: 8,
  maxCandidatesPerAddress: 2,
  candidateTtlMs: 2 * 60_000,
  resumeMaxFailures: 10,
  resumeLockoutMs: 60_000
}

const BUDGET_KIND = {
  bootstrapMaxFailures: 'count',
  bootstrapWindowMs: 'duration',
  bootstrapLockoutMs: 'duration',
  maxTrackedAddresses: 'count',
  maxCandidates: 'count',
  maxCandidatesPerAddress: 'count',
  candidateTtlMs: 'duration',
  resumeMaxFailures: 'count',
  resumeLockoutMs: 'duration'
} as const satisfies Record<keyof CompanionPairingBudget, 'count' | 'duration'>

/** A NaN, infinite or non-positive bound would not tighten a limit, it would switch it off. */
function validBudget(budget: CompanionPairingBudget): CompanionPairingBudget {
  for (const field of Object.keys(BUDGET_KIND) as (keyof CompanionPairingBudget)[]) {
    const value = budget[field]
    const ok = BUDGET_KIND[field] === 'count' ? Number.isInteger(value) && value >= 1 : Number.isFinite(value) && value > 0
    if (!ok) throw new RangeError(`companion pairing budget.${field} must be a ${BUDGET_KIND[field] === 'count' ? 'positive integer' : 'positive finite number'}`)
  }
  return budget
}

export interface CompanionPairingDeps {
  deckId: string
  /** Wall clock, milliseconds since the Unix epoch; never a monotonic reading. */
  nowEpochMs: () => number
  /** Mints armEpoch and candidateId values. */
  mintId: () => string
  /** Must satisfy the QR token contract (16 to 128 URL-safe characters); confirm refuses anything else. */
  mintCredential: () => string
  budget?: Partial<CompanionPairingBudget>
}

export type ProposeResult =
  | { ok: true; ref: CompanionCandidateRef; expiresAtEpochMs: number }
  | { ok: false; reason: 'bad-identity' | 'not-armed' | 'locked' | 'busy' | 'bad-token' | 'full' }

/** `bad-credential`: the minted credential breaks the token contract, so nothing was admitted or consumed. */
export type ConfirmRefusal = 'mismatch' | 'not-armed' | 'stale-epoch' | 'unknown-candidate' | 'expired' | 'bad-credential'

export type ConfirmResult = { ok: true } | { ok: false; reason: ConfirmRefusal }

/** Every refusal reads the same to the caller: a wrong key learns nothing about a candidacy. */
export type CandidateStatus =
  | { state: 'pending'; expiresAtEpochMs: number }
  | { state: 'admitted'; credential: string }
  | { state: 'gone' }

/** One admission of one key under one epoch; a later admission of the same key gets another. */
export interface CompanionAdmissionRef {
  readonly deckId: string
  readonly armEpoch: string
  readonly clientKeyFingerprint: string
  readonly admissionId: string
}

export type ResumeResult =
  | { ok: true; admission: CompanionAdmissionRef }
  | { ok: false; reason: 'not-admitted' | 'locked' | 'bad-credential' }

interface Candidate {
  id: string
  key: string
  addr: string
  expiresAtEpochMs: number
}

interface Admission {
  credential: string
  candidateId: string
  addr: string
  admittedAtEpochMs: number
  lastSeenAtEpochMs: number
  failures: number
  lockedUntil: number
}

/** Non-secret view of one admission: no credential and no key, safe for the operator UI. */
export interface CompanionAdmissionView {
  id: string
  addr: string
  pairedAt: number
  lastSeenAt: number
}

interface FailureRecord {
  count: number
  windowStart: number
  lockedUntil: number
}

function validIdentity(id: CompanionTransportIdentity): boolean {
  return SHA256_HEX.test(id.clientKeyFingerprint) && id.addr.length > 0 && id.addr.length <= MAX_ADDR_LENGTH
}

const frozenRef = (deckId: string, armEpoch: string, c: Candidate): CompanionCandidateRef =>
  Object.freeze({ deckId, armEpoch, candidateId: c.id, clientKeyFingerprint: c.key })

/**
 * Enrolment is keyed by client key and the bootstrap budget by address: the
 * budget exists because a key costs an attacker nothing to mint, while an
 * admitted key's resume must never depend on how other clients behind the same
 * address behave. confirm/reject check and mutate in one synchronous step.
 */
export class CompanionPairingAuth {
  private epoch: string | null = null
  private token: string | null = null
  private candidates = new Map<string, Candidate>()
  private admitted = new Map<string, Admission>()
  private bootstrapFailures = new Map<string, FailureRecord>()
  private readonly budget: CompanionPairingBudget

  constructor(private readonly deps: CompanionPairingDeps) {
    if (!ID_PATTERN.test(deps.deckId)) throw new RangeError('deckId is not a valid companion id')
    this.budget = validBudget({ ...COMPANION_PAIRING_BUDGET, ...deps.budget })
  }

  get currentEpoch(): string | null {
    return this.epoch
  }

  get tokenArmed(): boolean {
    return this.token !== null
  }

  /**
   * New epoch; drops every candidate, admission and credential. The token and
   * the minted epoch must satisfy the QR contract, else this throws before
   * touching the current arming: a code the mobile parser refuses is useless.
   */
  arm(token: string): string {
    if (!TOKEN_PATTERN.test(token)) throw new RangeError('pairing token does not match the QR token contract')
    const epoch = this.deps.mintId()
    if (!ID_PATTERN.test(epoch)) throw new RangeError('minted armEpoch does not match the QR id contract')
    this.epoch = epoch
    this.token = token
    this.candidates = new Map()
    this.admitted = new Map()
    return epoch
  }

  disarm(): void {
    this.epoch = null
    this.token = null
    this.candidates = new Map()
    this.admitted = new Map()
  }

  proposeCandidate(token: string, identity: CompanionTransportIdentity): ProposeResult {
    this.sweepCandidates()
    if (!validIdentity(identity)) return { ok: false, reason: 'bad-identity' }
    if (this.epoch === null || this.token === null) return { ok: false, reason: 'not-armed' }
    const { addr, clientKeyFingerprint: key } = identity
    const blocked = this.bootstrapBlock(addr)
    if (blocked) return { ok: false, reason: blocked }
    if (!timingSafeEqualStr(token, this.token)) {
      this.recordBootstrapFailure(addr)
      return { ok: false, reason: 'bad-token' }
    }
    for (const c of this.candidates.values()) {
      if (c.key === key) return { ok: true, ref: frozenRef(this.deps.deckId, this.epoch, c), expiresAtEpochMs: c.expiresAtEpochMs }
    }
    let fromAddr = 0
    for (const c of this.candidates.values()) if (c.addr === addr) fromAddr += 1
    if (this.candidates.size >= this.budget.maxCandidates || fromAddr >= this.budget.maxCandidatesPerAddress) {
      return { ok: false, reason: 'full' }
    }
    const candidate: Candidate = {
      id: this.deps.mintId(),
      key,
      addr,
      expiresAtEpochMs: this.deps.nowEpochMs() + this.budget.candidateTtlMs
    }
    this.candidates.set(candidate.id, candidate)
    return { ok: true, ref: frozenRef(this.deps.deckId, this.epoch, candidate), expiresAtEpochMs: candidate.expiresAtEpochMs }
  }

  /** What the Deck shows the operator for the local confirmation. */
  pendingCandidates(): CompanionCandidateView[] {
    this.sweepCandidates()
    if (this.epoch === null) return []
    return [...this.candidates.values()].map((c) => ({
      ref: frozenRef(this.deps.deckId, this.epoch as string, c),
      addr: c.addr,
      expiresAtEpochMs: c.expiresAtEpochMs
    }))
  }

  confirm(tuple: CompanionCandidateRef): ConfirmResult {
    const found = this.matchCandidate(tuple)
    if (typeof found === 'string') return { ok: false, reason: found }
    const credential = this.deps.mintCredential()
    if (!TOKEN_PATTERN.test(credential)) return { ok: false, reason: 'bad-credential' }
    this.token = null
    this.candidates = new Map()
    const admittedAt = this.deps.nowEpochMs()
    this.admitted.set(found.key, {
      credential,
      candidateId: found.id,
      addr: found.addr,
      admittedAtEpochMs: admittedAt,
      lastSeenAtEpochMs: admittedAt,
      failures: 0,
      lockedUntil: 0
    })
    return { ok: true }
  }

  reject(tuple: CompanionCandidateRef): ConfirmResult {
    const found = this.matchCandidate(tuple)
    if (typeof found === 'string') return { ok: false, reason: found }
    this.candidates.delete(found.id)
    return { ok: true }
  }

  status(ref: CompanionCandidateRef, identity: CompanionTransportIdentity): CandidateStatus {
    this.sweepCandidates()
    const gone: CandidateStatus = { state: 'gone' }
    if (!validIdentity(identity) || this.epoch === null) return gone
    const key = identity.clientKeyFingerprint
    if (ref.deckId !== this.deps.deckId || ref.armEpoch !== this.epoch || ref.clientKeyFingerprint !== key) return gone
    const pending = this.candidates.get(ref.candidateId)
    if (pending && pending.key === key) return { state: 'pending', expiresAtEpochMs: pending.expiresAtEpochMs }
    const admission = this.admitted.get(key)
    if (admission && admission.candidateId === ref.candidateId) {
      return { state: 'admitted', credential: admission.credential }
    }
    return gone
  }

  resume(credential: string, identity: CompanionTransportIdentity): ResumeResult {
    if (!validIdentity(identity)) return { ok: false, reason: 'not-admitted' }
    const admission = this.admitted.get(identity.clientKeyFingerprint)
    if (!admission) return { ok: false, reason: 'not-admitted' }
    const now = this.deps.nowEpochMs()
    if (admission.lockedUntil > now) return { ok: false, reason: 'locked' }
    if (!timingSafeEqualStr(credential, admission.credential)) {
      admission.failures += 1
      if (admission.failures >= this.budget.resumeMaxFailures) {
        admission.lockedUntil = now + this.budget.resumeLockoutMs
        admission.failures = 0
      }
      return { ok: false, reason: 'bad-credential' }
    }
    admission.failures = 0
    admission.addr = identity.addr
    admission.lastSeenAtEpochMs = now
    return {
      ok: true,
      admission: Object.freeze({
        deckId: this.deps.deckId,
        armEpoch: this.epoch!,
        clientKeyFingerprint: identity.clientKeyFingerprint,
        admissionId: admission.candidateId
      })
    }
  }

  /** Whether the key is admitted now, under any admission; a held connection needs isSessionLive. */
  isCurrentlyAdmitted(identity: CompanionTransportIdentity): boolean {
    return validIdentity(identity) && this.admitted.has(identity.clientKeyFingerprint)
  }

  /**
   * The live check for a connection that resumed earlier: its admission must
   * still be THE admission of this key, so a connection from an older epoch is
   * not revived when the same key is admitted again.
   */
  isSessionLive(ref: CompanionAdmissionRef, identity: CompanionTransportIdentity): boolean {
    if (!validIdentity(identity) || this.epoch === null) return false
    const key = identity.clientKeyFingerprint
    if (ref.deckId !== this.deps.deckId || ref.armEpoch !== this.epoch || ref.clientKeyFingerprint !== key) return false
    const admission = this.admitted.get(key)
    return admission !== undefined && admission.candidateId === ref.admissionId
  }

  /** True when the key had an admission or a pending candidacy. */
  revoke(clientKeyFingerprint: string): boolean {
    let removed = this.admitted.delete(clientKeyFingerprint)
    for (const [id, c] of this.candidates) {
      if (c.key === clientKeyFingerprint) {
        this.candidates.delete(id)
        removed = true
      }
    }
    return removed
  }

  listAdmissions(): CompanionAdmissionView[] {
    return [...this.admitted.values()]
      .sort((a, b) => b.admittedAtEpochMs - a.admittedAtEpochMs)
      .map((a) => ({ id: a.candidateId, addr: a.addr, pairedAt: a.admittedAtEpochMs, lastSeenAt: a.lastSeenAtEpochMs }))
  }

  revokeById(id: string): string | null {
    for (const [key, admission] of this.admitted) {
      if (admission.candidateId === id) {
        this.admitted.delete(key)
        return key
      }
    }
    return null
  }

  revokeAllAdmissions(): string[] {
    const keys = [...this.admitted.keys()]
    this.admitted = new Map()
    return keys
  }

  private matchCandidate(t: CompanionCandidateRef): Candidate | ConfirmRefusal {
    if (this.epoch === null || this.token === null) return 'not-armed'
    if (t.deckId !== this.deps.deckId) return 'mismatch'
    if (t.armEpoch !== this.epoch) return 'stale-epoch'
    const c = this.candidates.get(t.candidateId)
    if (!c) return 'unknown-candidate'
    if (c.key !== t.clientKeyFingerprint) return 'mismatch'
    if (c.expiresAtEpochMs <= this.deps.nowEpochMs()) {
      this.candidates.delete(c.id)
      return 'expired'
    }
    return c
  }

  private sweepCandidates(): void {
    const now = this.deps.nowEpochMs()
    for (const [id, c] of this.candidates) if (c.expiresAtEpochMs <= now) this.candidates.delete(id)
  }

  private bootstrapBlock(addr: string): 'locked' | 'busy' | null {
    const now = this.deps.nowEpochMs()
    const record = this.bootstrapFailures.get(addr)
    if (record) return record.lockedUntil > now ? 'locked' : null
    if (this.bootstrapFailures.size < this.budget.maxTrackedAddresses) return null
    for (const [a, r] of this.bootstrapFailures) {
      if (r.lockedUntil <= now && now - r.windowStart >= this.budget.bootstrapWindowMs) this.bootstrapFailures.delete(a)
    }
    return this.bootstrapFailures.size < this.budget.maxTrackedAddresses ? null : 'busy'
  }

  private recordBootstrapFailure(addr: string): void {
    const now = this.deps.nowEpochMs()
    let record = this.bootstrapFailures.get(addr)
    if (!record || now - record.windowStart >= this.budget.bootstrapWindowMs) {
      record = { count: 0, windowStart: now, lockedUntil: 0 }
    }
    record.count += 1
    if (record.count >= this.budget.bootstrapMaxFailures) {
      record.lockedUntil = now + this.budget.bootstrapLockoutMs
      record.count = 0
      record.windowStart = now
    }
    this.bootstrapFailures.set(addr, record)
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
