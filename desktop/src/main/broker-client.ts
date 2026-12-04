// The Deck only POSTs /announce and never reads inbound traffic; it is not a
// registered peer.
// Avoids electron/node-pty imports so it is unit-testable under bun test, and
// reads the broker URL/token from the same claude-peers config the spawned
// sessions use.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
// Dispatch-request shapes come from the REPO-ROOT shared/types.ts, the broker's
// own file -- not from a Deck-side mirror. Type-only and relative (never the
// @shared alias, which resolves to desktop/src/shared), so it is erased at
// transpile and the repo-root bun harness never has to resolve it. The ENVELOPE
// types travel with them: they are what makes each POST body below a checked
// shape instead of an object literal nobody validates.
import type {
  ApprovalAuthProof,
  AtomicDispatchCapability,
  DispatchRequest,
  DispatchRequestListRequest,
  DispatchRequestListResponse,
  DispatchRequestOutcome,
  DispatchRequestResolveRequest,
  TilePeer,
  TilePeersRequest,
  TilePeersResponse
} from '../../../shared/types'
import { INBOX_GATES, type InboxGate } from '../../../shared/approval'
import { isNamedRoadmapLot } from '../../../shared/roadmap-lot'
import { BrokerAnswerError, logWarn } from './log'
import type { DeckBrokerMode } from '../shared/types'
import type { PeerTelemetrySnapshot } from '../../../shared/peer-telemetry'

export interface BrokerEndpoint {
  url: string
  token: string | null
}

/**
 * Proves one request as the Deck window's own run, for one broker door; null while
 * the window publishes no run for the group it works in. A proof serves once.
 */
export type WindowSigner = (payload: Record<string, unknown>, gate: InboxGate) => ApprovalAuthProof | null

/** A redirect the Deck did not follow. The message quotes nothing the broker sent. */
export class BrokerRedirectRefusal extends BrokerAnswerError {
  constructor(path: string, status: number) {
    super(`${path}: the broker answered HTTP ${status}, a redirect the Deck does not follow`, status)
    this.name = 'BrokerRedirectRefusal'
  }
}

/**
 * One broker request that follows no redirect: following one turns a POST into a
 * GET, sends the signed body to another address, or reads another broker's
 * /health as this one's. Any 3xx throws BrokerRedirectRefusal.
 */
export async function brokerFetch(
  baseUrl: string,
  path: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const res = await fetchImpl(`${baseUrl}${path}`, { ...init, redirect: 'manual' })
  if (res.status >= 300 && res.status <= 399) {
    // Not awaited: the refusal is thrown whatever becomes of the cancellation.
    res.body
      ?.cancel()
      .catch((e: unknown) => logWarn('broker', `${path}: the refused answer body could not be cancelled`, e))
    throw new BrokerRedirectRefusal(path, res.status)
  }
  return res
}

/** Whether the broker at `url` answers its /health with a 2xx within two seconds. */
export async function brokerHealthOk(url: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    return (await brokerFetch(url, '/health', { signal: AbortSignal.timeout(2000) }, fetchImpl)).ok
  } catch (e) {
    // No answer is the ordinary outcome while a broker starts or is down.
    if (e instanceof BrokerRedirectRefusal) logWarn('broker', e.message)
    return false
  }
}

export const OPERATOR_TRUST_PROTOCOL_VERSION = 1

export type BrokerOperatorTrustState = 'ready' | 'unconfigured' | 'invalid'

export interface BrokerOperatorTrustHealth {
  protocolVersion: number
  state: BrokerOperatorTrustState
}

export function parseOperatorTrustHealth(value: unknown): BrokerOperatorTrustHealth | null {
  if (!value || typeof value !== 'object') return null
  const health = value as { operator_trust_version?: unknown; operator_trust_state?: unknown }
  if (typeof health.operator_trust_version !== 'number') return null
  if (
    health.operator_trust_state !== 'ready' &&
    health.operator_trust_state !== 'unconfigured' &&
    health.operator_trust_state !== 'invalid'
  ) {
    return null
  }
  return { protocolVersion: health.operator_trust_version, state: health.operator_trust_state }
}

export async function fetchOperatorTrustHealth(
  endpoint: BrokerEndpoint,
  fetchImpl: typeof fetch = fetch
): Promise<BrokerOperatorTrustHealth | null> {
  const res = await brokerFetch(endpoint.url, '/health', { signal: AbortSignal.timeout(2000) }, fetchImpl)
  if (!res.ok) return null
  return parseOperatorTrustHealth(await res.json())
}

/** Slack an operation deadline keeps under the broker's maximum lifetime. */
export const ATOMIC_OPERATION_MARGIN_MS = 5_000

/** A broker's /health within two seconds; rejects when it cannot be read as an object. */
async function readBrokerHealth(
  endpoint: BrokerEndpoint,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<object> {
  const limit = AbortSignal.timeout(2000)
  const bound = signal ? AbortSignal.any([signal, limit]) : limit
  const res = await brokerFetch(endpoint.url, '/health', { signal: bound }, fetchImpl)
  if (!res.ok) throw new Error(`broker /health answered ${res.status}`)
  const health: unknown = await res.json()
  if (!health || typeof health !== 'object') throw new Error('broker /health is not an object')
  return health
}

/**
 * What a broker's /health says about the atomic dispatch route. null means the
 * property is absent: an old broker. Anything else that is not a usable
 * capability rejects, like an unreachable or unreadable /health, so only a
 * certain absence ever selects the previous announce-then-write order.
 */
export async function fetchAtomicDispatchCapability(
  endpoint: BrokerEndpoint,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<AtomicDispatchCapability | null> {
  const health = await readBrokerHealth(endpoint, fetchImpl, signal)
  if (!('atomic_dispatch' in health)) return null
  const c = (health as { atomic_dispatch: unknown }).atomic_dispatch as Record<string, unknown> | null
  const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
  if (
    !c ||
    typeof c !== 'object' ||
    c.version !== 1 ||
    typeof c.broker_id !== 'string' ||
    !/^[A-Za-z0-9-]{8,64}$/.test(c.broker_id) ||
    !positive(c.max_operation_ms) ||
    c.max_operation_ms <= ATOMIC_OPERATION_MARGIN_MS ||
    !positive(c.max_members) ||
    !positive(c.registry_capacity) ||
    (c.lots !== undefined && c.lots !== 1)
  ) {
    throw new Error('broker /health carries an atomic_dispatch capability this Deck cannot use: dispatch refused, not sent in the previous order')
  }
  return {
    version: 1,
    broker_id: c.broker_id,
    max_operation_ms: c.max_operation_ms,
    max_members: c.max_members,
    registry_capacity: c.registry_capacity,
    ...(c.lots === 1 ? { lots: 1 as const } : {})
  }
}

/** The broker, or the server owning the target, cannot resume a deposit: retrying the same call cannot succeed. */
export class ContextResumeUnsupportedError extends Error {}

const OWNER_LACKS_CONTEXT_RESUME = 'owner_lacks_context_resume'

/**
 * Refuses unless the broker answering now serves context resume. A broker that
 * predates it would ignore `cleared` and strand the deposit after the clear, so
 * a missing field and a version below 1 refuse as unsupported; an unreachable
 * or unreadable /health rejects with its own error.
 */
export async function requireContextResumeSupport(
  endpoint: BrokerEndpoint,
  fetchImpl: typeof fetch = fetch,
  timeoutSignal: (ms: number) => AbortSignal = AbortSignal.timeout
): Promise<void> {
  const res = await brokerFetch(endpoint.url, '/health', { signal: timeoutSignal(2000) }, fetchImpl)
  const body = res.ok ? ((await res.json()) as { context_resume_version?: unknown } | null) : null
  const version = body?.context_resume_version
  if (typeof version !== 'number' || !(version >= 1)) {
    throw new ContextResumeUnsupportedError(
      'broker does not serve context resume (context_resume_version missing or < 1); context clear refused'
    )
  }
}

export type ContextTransactionRequest =
  | { action: 'reserve'; depositId: string; targetPeerId: string }
  | { action: 'release'; depositId: string; targetPeerId: string; attemptId: string; cleared: boolean }

export type ContextResumeDelivery = 'pending' | 'sent'

export interface ContextTransactionResponse {
  attemptId?: string
  resumeDelivery?: ContextResumeDelivery
}

/** The request-specific fields of POST /context/transaction, signed together with the group fields. */
export function contextTransactionFields(request: ContextTransactionRequest): Record<string, unknown> {
  return {
    target_peer_id: request.targetPeerId,
    deposit_id: request.depositId,
    action: request.action,
    ...(request.action === 'release' ? { attempt_id: request.attemptId, cleared: request.cleared } : {})
  }
}

/** Throws the broker's named refusal; a successful release must report the state the `cleared` it signed implies. */
export async function readContextTransactionResponse(
  request: ContextTransactionRequest,
  response: Response
): Promise<ContextTransactionResponse> {
  if (!response.ok) {
    let body: { error?: unknown; reason?: unknown } = {}
    try {
      body = ((await response.json()) as typeof body | null) ?? {}
    } catch {
      /* non-json error body: the status below is the message */
    }
    if (body.reason === OWNER_LACKS_CONTEXT_RESUME) {
      throw new ContextResumeUnsupportedError(`context transaction ${request.action} refused: ${OWNER_LACKS_CONTEXT_RESUME}`)
    }
    const detail =
      typeof body.error === 'string'
        ? body.error
        : typeof body.reason === 'string'
          ? `context transaction ${request.action} refused: ${body.reason}`
          : ''
    throw new BrokerAnswerError(detail || `context transaction ${request.action} failed: ${response.status}`, response.status)
  }
  const result = (await response.json()) as { state?: unknown; attempt_id?: unknown; resume_delivery?: unknown }
  if (request.action === 'reserve') {
    if (result.state !== 'reserved' || typeof result.attempt_id !== 'string' || !/^[a-f0-9]{32}$/.test(result.attempt_id)) {
      throw new Error('context transaction reserve returned an invalid response')
    }
    return { attemptId: result.attempt_id }
  }
  if (result.state !== (request.cleared ? 'resuming' : 'held')) {
    throw new Error('context transaction release returned an invalid response')
  }
  if (request.cleared) {
    if (result.resume_delivery !== 'pending' && result.resume_delivery !== 'sent') {
      throw new Error('context transaction release returned an invalid response')
    }
    return { resumeDelivery: result.resume_delivery }
  }
  return {}
}

const CONTEXT_TRANSACTION_TIMEOUT_MS = 10_000

/** POST /context/transaction with an already signed body, and its outcome. */
export async function postContextTransaction(
  request: ContextTransactionRequest,
  body: Record<string, unknown>,
  deps: AnnounceDeps
): Promise<ContextTransactionResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CONTEXT_TRANSACTION_TIMEOUT_MS)
  }
  return readContextTransactionResponse(
    request,
    await brokerFetch(deps.endpoint.url, '/context/transaction', init, deps.fetchFn)
  )
}

/**
 * The three deployment shapes, declared once in the renderer-facing types and
 * re-exported here: the Settings panel and this resolver must not each carry
 * their own copy of the union. Type-only and relative, like the dispatch
 * imports above -- erased at transpile, so the bun harness never resolves it.
 */
export type { DeckBrokerMode }

/** The keys of the claude-peers core config.json this process reads or writes. */
export interface PeersFileConfig {
  port?: number
  broker_url?: string
  broker_token?: string
  offline_replica?: boolean
  serve_replicas?: boolean
}

/**
 * Same env-flag parser as shared/config.ts's parseBooleanFlag, duplicated here
 * because this file deliberately avoids importing shared/config.ts (that
 * module pulls in shared/logger.ts and node:crypto file-tracing paths this
 * unit-testable, electron-free file has no other reason to depend on). Both
 * copies are asserted to agree by tests/desktop-broker-mode-parity.test.ts.
 */
function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  return parseBooleanEnvFlag(raw) ?? fallback
}

/**
 * The same vocabulary as a DECISION: `undefined` when the variable is absent
 * or carries a word the parser does not recognize, which decides nothing and
 * leaves the config file in charge. Exported so the Settings panel can say
 * "forced by the environment" from the one list that actually forces it, and
 * never claim a force over `CLAUDE_PEERS_OFFLINE_REPLICA=maybe`.
 */
export function parseBooleanEnvFlag(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

/** Path of the claude-peers core config.json, matching shared/config.ts. */
export function peersConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const appdata = env.APPDATA
    return appdata
      ? join(appdata, 'claude-peers', 'config.json')
      : join(homedir(), 'AppData', 'Roaming', 'claude-peers', 'config.json')
  }
  const xdg = env.XDG_CONFIG_HOME
  return xdg
    ? join(xdg, 'claude-peers', 'config.json')
    : join(homedir(), '.config', 'claude-peers', 'config.json')
}

/**
 * Parse the core config file, tolerating absence. A malformed file reads as {}
 * HERE on purpose -- every caller in this module only needs to resolve an
 * endpoint and must degrade to loopback rather than throw at startup. The
 * WRITE path (peers-config-store.ts) makes the opposite choice and refuses to
 * overwrite what it could not parse.
 */
export function readPeersConfig(path: string): PeersFileConfig {
  try {
    if (!existsSync(path)) return {}
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as PeersFileConfig) : {}
  } catch {
    return {}
  }
}

/**
 * The one decision of which deployment shape this config describes -- the
 * Deck-side mirror of shared/config.ts's brokerMode. Same rule: no broker_url
 * at all is 'local'; a broker_url without the replica opt-in is 'remote';
 * a broker_url WITH the opt-in is 'replica' (clients stay on loopback, the
 * loopback broker replicates against broker_url as its upstream).
 */
export function deckBrokerMode(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = peersConfigPath(env)
): DeckBrokerMode {
  const file = readPeersConfig(configPath)
  if (!(env.CLAUDE_PEERS_BROKER_URL ?? file.broker_url)) return 'local'
  const offlineReplica = parseBooleanFlag(env.CLAUDE_PEERS_OFFLINE_REPLICA, file.offline_replica === true)
  return offlineReplica ? 'replica' : 'remote'
}

/**
 * Resolve the broker endpoint (url + optional bearer token) the Deck should POST
 * /announce to. Precedence mirrors shared/config.ts: env > config file > default.
 * Only 'remote' mode points away from loopback -- a replica keeps its clients
 * local by design, same as shared/config.ts's brokerUrl. The bearer token is
 * unaffected by mode: a replica broker requires the same token as its
 * upstream, since both read the same broker_token.
 */
export function resolveBrokerEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = peersConfigPath(env)
): BrokerEndpoint {
  const file = readPeersConfig(configPath)
  const port = parseInt(env.CLAUDE_PEERS_PORT ?? String(file.port ?? 7899), 10)
  const token = env.CLAUDE_PEERS_BROKER_TOKEN ?? file.broker_token ?? null
  if (deckBrokerMode(env, configPath) !== 'remote') {
    return { url: `http://127.0.0.1:${port}`, token }
  }
  const url = env.CLAUDE_PEERS_BROKER_URL ?? file.broker_url ?? `http://127.0.0.1:${port}`
  return { url, token }
}

/** An unparsable URL is never the same broker as anything. */
function sameOrigin(a: string, b: string): boolean {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin
}

/**
 * The warning owed when a PRIVATE instance (its own --user-data-dir) adopted
 * an already-running loopback broker although its environment named another
 * one: the global config file's offline_replica turns that BROKER_URL into a
 * replica client of the operator's loopback port, and --user-data-dir does
 * not isolate that file. The operator's own Deck meets every other condition
 * on a machine whose user environment carries BROKER_URL, hence the profile
 * test. Null when the instance runs on its own port or named the file's own
 * upstream.
 */
export function adoptedBrokerNotice(
  env: NodeJS.ProcessEnv,
  configPath: string,
  action: string,
  url: string,
  privateProfile: boolean
): string | null {
  const envUrl = env.CLAUDE_PEERS_BROKER_URL
  if (action !== 'already-running' || !envUrl || !privateProfile) return null
  if (parseBooleanEnvFlag(env.CLAUDE_PEERS_OFFLINE_REPLICA) !== undefined) return null
  if (deckBrokerMode(env, configPath) !== 'replica') return null
  const file = readPeersConfig(configPath)
  if (file.broker_url !== undefined && sameOrigin(envUrl, file.broker_url)) return null
  const port = Number(env.CLAUDE_PEERS_PORT)
  if (env.CLAUDE_PEERS_PORT && Number.isInteger(port) && port !== (file.port ?? 7899)) return null
  return (
    `adopted the loopback broker already answering on ${url}, not CLAUDE_PEERS_BROKER_URL=${envUrl}: ` +
    `offline_replica in ${configPath} makes this Deck a replica client of the loopback broker; ` +
    `set CLAUDE_PEERS_OFFLINE_REPLICA=0 or a private CLAUDE_PEERS_PORT to isolate it`
  )
}

/** Full sha256 hex of a group secret (== shared/config.ts computeGroupSecretHash). */
export function computeGroupSecretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf-8').digest('hex')
}

// ----- Broker reachability (PLAN O5) -----

export interface BrokerStatusEvent {
  up: boolean
  /** Epoch ms of the last up/down transition. */
  since: number
  /** Message of the failure that opened the outage (null while up). */
  lastError: string | null
  /** The operator stopped the local broker on purpose; stopped_at is null when the marker is unreadable. */
  manualStop: BrokerManualStop | null
}

export interface BrokerManualStop {
  stopped_at: string | null
}

/**
 * Consecutive-failure health tracker fed by the Deck's existing broker polls.
 * Hysteresis keeps the banner stable: `failureThreshold` consecutive failures
 * flip to down (one flaky poll is not an outage), a single success flips back
 * up. onChange fires only on transitions.
 */
export class BrokerHealthTracker {
  private failures = 0
  private up = true
  private since: number
  private lastError: string | null = null
  private manualStop: BrokerManualStop | null = null

  constructor(
    private onChange: (status: BrokerStatusEvent) => void,
    private failureThreshold = 2,
    private now: () => number = Date.now
  ) {
    this.since = this.now()
  }

  get status(): BrokerStatusEvent {
    return { up: this.up, since: this.since, lastError: this.lastError, manualStop: this.manualStop }
  }

  /** Read from the stop marker, not from a poll: a change is broadcast at once, with no hysteresis. */
  setManualStop(manualStop: BrokerManualStop | null): void {
    const same =
      manualStop === null
        ? this.manualStop === null
        : this.manualStop !== null && this.manualStop.stopped_at === manualStop.stopped_at
    if (same) return
    this.manualStop = manualStop
    this.onChange(this.status)
  }

  recordSuccess(): void {
    this.failures = 0
    if (!this.up) {
      this.up = true
      this.since = this.now()
      this.lastError = null
      this.onChange(this.status)
    }
  }

  recordFailure(error: unknown): void {
    this.failures++
    if (this.up && this.failures >= this.failureThreshold) {
      this.up = false
      this.since = this.now()
      this.lastError = error instanceof Error ? error.message : String(error)
      this.onChange(this.status)
    }
  }
}

export interface SendAnnounceParams {
  /** sha256(secret).slice(0,32) -- the broker group_id (== Scope.groupId). */
  groupId: string
  /** The forced-group secret (never the hash); hashed here for the payload. */
  secret: string
  text: string
  /** peer_id to exclude (e.g. the just-joined peer, so it skips its own join). */
  excludePeerId?: string | null
  /** Targeted announce (PLAN C10): deliver to this ONE active peer only. */
  toPeerId?: string | null
}

export interface AnnounceDeps {
  endpoint: BrokerEndpoint
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch
  /** Ends a sendAnnounce request; no other call reads it. */
  signal?: AbortSignal
}

/**
 * Build the /announce request payload from a scope + text. Exposed for tests so
 * the wiring (hash, exclude) can be asserted without a live broker.
 */
export function buildAnnouncePayload(params: SendAnnounceParams): {
  group_id: string
  group_secret_hash: string
  text: string
  exclude_peer_id: string | null
  to_peer_id: string | null
} {
  return {
    group_id: params.groupId,
    group_secret_hash: computeGroupSecretHash(params.secret),
    text: params.text,
    exclude_peer_id: params.excludePeerId ?? null,
    // Targeted announce (PLAN C10): one active peer instead of the broadcast.
    to_peer_id: params.toPeerId ?? null
  }
}

/**
 * A run-scoped read or purge of the operator inbox: the broker answers only the
 * entries of `runRef`, and only for a proof of the operator key over the whole
 * body, so `sign` must be the operator's v1 signer for that door.
 */
export type InboxDoor = 'drain' | 'purge' | 'reply'

export interface RunInboxSigner {
  runRef: string
  sign(body: Record<string, unknown>, door: InboxDoor): unknown
}

function signRunInboxBody(
  base: Record<string, unknown>,
  run: RunInboxSigner,
  door: InboxDoor
): Record<string, unknown> {
  const body = { ...base, run_ref: run.runRef }
  return { ...body, auth: run.sign(body, door) }
}

export interface TileTelemetrySigner {
  runRef: string
  sign(body: Record<string, unknown>): unknown
}

export type TileTelemetryParams = {
  groupId: string
  deskSession: string
  launchHash: string
  signer: TileTelemetrySigner
} & (
  | { action: 'publish'; snapshot: PeerTelemetrySnapshot }
  | { action: 'stop' }
)

export async function postTileTelemetry(params: TileTelemetryParams, deps: AnnounceDeps): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers.Authorization = `Bearer ${deps.endpoint.token}`
  const base = {
    run_ref: params.signer.runRef,
    group_id: params.groupId,
    desk_session: params.deskSession,
    launch_hash: params.launchHash,
    action: params.action,
    ...(params.action === 'publish' ? { snapshot: params.snapshot } : {})
  }
  const body = { ...base, auth: params.signer.sign(base) }
  const signal = AbortSignal.timeout(TILE_PEERS_TIMEOUT_MS)
  const init = { method: 'POST', headers, body: JSON.stringify(body), signal }
  const res = await brokerFetch(deps.endpoint.url, '/tile-telemetry', init, deps.fetchFn)
  if (res.ok) return
  if (res.status === 409) {
    const outcome = await res.json().then((parsed: { outcome?: unknown } | null) => parsed?.outcome, () => undefined)
    if (outcome === 'unattributed' || outcome === 'unchanged') return
  }
  throw new Error(`tile-telemetry failed: ${res.status}`)
}

/** One drained operator-inbox message (PLAN C12). */
export interface OperatorInboxMessage {
  id: number
  from_peer_id: string
  text: string
  sent_at: string
}

/**
 * A drain. `entries` is the run's entry-state snapshot, left unvalidated here
 * (the archive checks each row) and absent from a broker that predates it or
 * from the legacy read.
 */
export interface OperatorInboxRead {
  messages: OperatorInboxMessage[]
  entries?: unknown
}

/**
 * POST /operator-inbox (PLAN C12): drain the messages agents sent to the
 * reserved 'operator' peer of this window's group. Throws on failure so the
 * polling caller can swallow it.
 *
 * Courrier lot 1B (card 54b1c71a, design doc section 6.2): `params.sessionId`
 * is OPTIONAL here only so this function's own unit tests stay simple without
 * one -- the real caller (index.ts's pollOperatorInbox) always supplies it.
 * Present -> the broker's NON-DESTRUCTIVE cursor read (this window's own
 * in-memory session_id gates what IT has already seen); absent -> the
 * broker's legacy delivered=0 drain.
 */
export async function fetchOperatorInbox(
  params: { groupId: string; secret: string; sessionId?: string; run?: RunInboxSigner },
  deps: AnnounceDeps
): Promise<OperatorInboxRead> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const base = {
    group_id: params.groupId,
    group_secret_hash: computeGroupSecretHash(params.secret),
    ...(params.sessionId ? { session_id: params.sessionId } : {})
  }
  const sent = params.run ? signRunInboxBody(base, params.run, 'drain') : base
  const init = { method: 'POST', headers, body: JSON.stringify(sent) }
  const res = await brokerFetch(deps.endpoint.url, '/operator-inbox', init, deps.fetchFn)
  if (!res.ok) throw new Error(`operator-inbox failed: ${res.status}`)
  const body = (await res.json()) as { messages: OperatorInboxMessage[]; entries?: unknown }
  return body.entries === undefined ? { messages: body.messages } : { messages: body.messages, entries: body.entries }
}

/**
 * POST /operator-inbox/purge (Courrier lot 1C/1D/1E, card 1e81ee7b). Same
 * guard order broker-side as the drain -- see broker.ts's
 * handleOperatorInboxPurge. Throws on failure so callers decide their own
 * best-effort policy (index.ts wraps both call sites with reportError).
 */
export async function purgeOperatorInbox(
  params: { groupId: string; secret: string; sessionId: string; run?: RunInboxSigner } & (
    | { scope: 'session' }
    | { scope: 'ids'; ids: number[] }
  ),
  deps: AnnounceDeps
): Promise<number> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const base = {
    group_id: params.groupId,
    group_secret_hash: computeGroupSecretHash(params.secret),
    session_id: params.sessionId,
    scope: params.scope,
    ...(params.scope === 'ids' ? { ids: params.ids } : {})
  }
  const sent = params.run ? signRunInboxBody(base, params.run, 'purge') : base
  const init = { method: 'POST', headers, body: JSON.stringify(sent) }
  const res = await brokerFetch(deps.endpoint.url, '/operator-inbox/purge', init, deps.fetchFn)
  if (!res.ok) throw new Error(`operator-inbox/purge failed: ${res.status}`)
  return ((await res.json()) as { deleted: number }).deleted
}

/** Outcome of a reply, read from the HTTP status and never from a message text. */
export type OperatorInboxReplyResult =
  | { kind: 'sent'; messageId: number | null }
  | { kind: 'settled'; state: string }
  | { kind: 'author-gone' }
  | { kind: 'unknown-entry' }

/** A status the reply door does not define; a transport failure never carries one. */
export class OperatorInboxReplyHttpError extends Error {
  constructor(readonly status: number) {
    super(`operator-inbox/reply failed: ${status}`)
  }
}

/**
 * POST /operator-inbox/reply: answers ONE deposit of the run, keyed by
 * (messageId, sentAt). The same `replyId` sent again is a replay on the
 * broker, never a second message. Throws on a transport failure and on a status
 * the door does not define.
 */
export async function replyOperatorInbox(
  params: {
    groupId: string
    secret: string
    run: RunInboxSigner
    messageId: number
    sentAt: string
    replyId: string
    text: string
  },
  deps: AnnounceDeps
): Promise<OperatorInboxReplyResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const base = {
    group_id: params.groupId,
    group_secret_hash: computeGroupSecretHash(params.secret),
    message_id: params.messageId,
    sent_at: params.sentAt,
    reply_id: params.replyId,
    text: params.text
  }
  const init = { method: 'POST', headers, body: JSON.stringify(signRunInboxBody(base, params.run, 'reply')) }
  const res = await brokerFetch(deps.endpoint.url, '/operator-inbox/reply', init, deps.fetchFn)
  if (res.status === 200) {
    const parsed = (await res.json()) as { message_id?: unknown }
    return { kind: 'sent', messageId: typeof parsed.message_id === 'number' ? parsed.message_id : null }
  }
  if (res.status === 409) {
    const parsed = (await res.json()) as { state?: unknown }
    return { kind: 'settled', state: typeof parsed.state === 'string' ? parsed.state : 'unknown' }
  }
  if (res.status === 410) return { kind: 'author-gone' }
  if (res.status === 404) return { kind: 'unknown-entry' }
  throw new OperatorInboxReplyHttpError(res.status)
}

/** One pending graph draft parked on the broker (agent-escalated question). */
export interface BrokerGraphDraft {
  id: string
  project_key: string
  from_peer: string
  title: string
  prompt: string
  status: 'pending' | 'opened'
  created_at: string
  opened_at: string | null
}

/**
 * POST /graph-draft/list: the PENDING drafts of this project. Non-destructive
 * (unlike the inbox drain): polling never consumes anything — a draft only
 * leaves this list when markGraphDraftOpened is called on operator action.
 */
export async function fetchGraphDrafts(
  projectKey: string,
  deps: AnnounceDeps
): Promise<BrokerGraphDraft[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const init = { method: 'POST', headers, body: JSON.stringify({ project_key: projectKey }) }
  const res = await brokerFetch(deps.endpoint.url, '/graph-draft/list', init, deps.fetchFn)
  if (!res.ok) throw new Error(`graph-draft/list failed: ${res.status}`)
  return ((await res.json()) as { drafts: BrokerGraphDraft[] }).drafts
}

/** POST /graph-draft/open: flip a draft to opened (idempotent broker-side). */
export async function markGraphDraftOpened(
  id: string,
  deps: AnnounceDeps
): Promise<BrokerGraphDraft> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const init = { method: 'POST', headers, body: JSON.stringify({ id }) }
  const res = await brokerFetch(deps.endpoint.url, '/graph-draft/open', init, deps.fetchFn)
  if (!res.ok) throw new Error(`graph-draft/open failed: ${res.status}`)
  return ((await res.json()) as { draft: BrokerGraphDraft }).draft
}

// Lasting conditions already traced: every poll meets them again, and the log file rotates.
const tracedConditions = new Set<string>()

function traceOnce(condition: string, message: string, error?: unknown): void {
  if (tracedConditions.has(condition)) return
  tracedConditions.add(condition)
  logWarn('dispatch', message, error)
}

/** Deadline of each list and resolve call: a poll runs alone, so one never answered would hold every later poll. */
const DISPATCH_REQUEST_TIMEOUT_MS = 10_000

export interface DispatchRequestDeps extends AnnounceDeps {
  /** Deadline of each list and resolve call, body included; DISPATCH_REQUEST_TIMEOUT_MS when absent. */
  timeoutMs?: number
}

/** Whether /health says the broker serves lot requests; one that cannot be read is traced and counts as not. */
async function servesLotRequests(endpoint: BrokerEndpoint, fetchImpl: typeof fetch): Promise<boolean> {
  const condition = `health ${endpoint.url}`
  try {
    const health = await readBrokerHealth(endpoint, fetchImpl)
    tracedConditions.delete(condition)
    return 'dispatch_request_lots' in health && health.dispatch_request_lots === 1
  } catch (e) {
    traceOnce(condition, 'dispatch requests: /health cannot be read, reading the default requests alone', e)
    return false
  }
}

/** Whether the broker refused the run proof itself, which says nothing against the default requests. */
async function refusesRunProof(res: Response): Promise<boolean> {
  if (res.status !== 401 && res.status !== 403) return false
  // An unreadable body names no such refusal, so the caller fails on the status.
  const refusal = (await res.json().catch(() => null)) as { code?: unknown } | null
  return refusal?.code === 'lot_execution_unproven'
}

/** Answers a request whose lot cannot be told, so its agent is not left waiting; each outcome is traced once. */
async function refuseUnusableRequest(id: string, deps: DispatchRequestDeps): Promise<void> {
  traceOnce(`request ${id}`, `dispatch request ${id} refused: its lot_id is empty or the default queue's`)
  try {
    await resolveDispatchRequest(id, { cards: [], note: 'lot_id names no lot' }, deps)
  } catch (e) {
    traceOnce(`unanswered ${id}`, `dispatch request ${id} could not be answered`, e)
  }
}

/**
 * The pending dispatch requests of this project. Those of named lots are asked
 * for with a proof of this window's run, and only of a broker whose /health says
 * it serves them; a refused proof is traced and the default requests are read
 * without one. A request whose `lot_id` is empty or the default queue's is
 * answered and left out: served as it is, it would send the default queue.
 */
export async function fetchDispatchRequests(
  projectKey: string,
  deps: DispatchRequestDeps,
  window: WindowSigner | null = null
): Promise<DispatchRequest[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const f = deps.fetchFn ?? fetch
  const asked = { project_key: projectKey, lots: true }
  const auth =
    window && (await servesLotRequests(deps.endpoint, f)) ? window(asked, INBOX_GATES.dispatchRequestList) : null
  // The proof covers the body as sent. Without one no lot is asked for: the broker would refuse the whole list.
  const defaults: DispatchRequestListRequest = { project_key: projectKey }
  const list = (body: DispatchRequestListRequest): Promise<Response> =>
    brokerFetch(
      deps.endpoint.url,
      '/dispatch-request/list',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(deps.timeoutMs ?? DISPATCH_REQUEST_TIMEOUT_MS)
      },
      f
    )
  let res = await list(auth ? { ...asked, auth } : defaults)
  if (auth) {
    const condition = `proof ${deps.endpoint.url} ${projectKey}`
    if (await refusesRunProof(res)) {
      traceOnce(condition, `dispatch-request/list refused the run proof (${res.status}): reading the default requests alone`)
      res = await list(defaults)
    } else if (res.ok) {
      tracedConditions.delete(condition)
    }
  }
  if (!res.ok) throw new Error(`dispatch-request/list failed: ${res.status}`)
  const { requests } = (await res.json()) as DispatchRequestListResponse
  const served: DispatchRequest[] = []
  for (const request of requests) {
    const lotId = request.lot_id
    if (lotId === undefined || (lotId !== '' && isNamedRoadmapLot(lotId))) served.push(request)
    else await refuseUnusableRequest(request.id, deps)
  }
  return served
}

/**
 * POST /dispatch-request/resolve: hand one request its outcome. Throws on a
 * non-2xx so the caller reports it instead of believing the requester was
 * answered.
 *
 * Returns void on purpose. The broker answers with a
 * `DispatchRequestResolveResponse` carrying the updated row, and the Deck has
 * no use for it -- it already holds the outcome it just sent. Importing that
 * response type only to parse and discard a body would be a dead import, so
 * the 2xx alone is the acknowledgement.
 */
export async function resolveDispatchRequest(
  id: string,
  outcome: DispatchRequestOutcome,
  deps: DispatchRequestDeps
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const body: DispatchRequestResolveRequest = { id, outcome }
  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(deps.timeoutMs ?? DISPATCH_REQUEST_TIMEOUT_MS)
  }
  const res = await brokerFetch(deps.endpoint.url, '/dispatch-request/resolve', init, deps.fetchFn)
  if (!res.ok) throw new Error(`dispatch-request/resolve failed: ${res.status}`)
}

export interface TilePeerQueryParams {
  groupId: string
  secret: string
  deskSessions: string[]
  /** Defaults to TILE_PEERS_TIMEOUT_MS. */
  timeoutMs?: number
}

/** Below the Deck's 4 s peer poll, so a hung broker never holds the next tick back. */
export const TILE_PEERS_TIMEOUT_MS = 3000

function pickTilePeer(entry: unknown, index: number): TilePeer | null {
  if (entry === null) return null
  const e = entry as { peer_id?: unknown; status?: unknown } | undefined
  if (
    !e ||
    typeof e !== 'object' ||
    typeof e.peer_id !== 'string' ||
    !e.peer_id ||
    (e.status !== 'active' && e.status !== 'dormant')
  ) {
    throw new Error(`tile-peers: entry ${index} is neither null nor a {peer_id, status} binding`)
  }
  return { peer_id: e.peer_id, status: e.status }
}

/**
 * POST /tile-peers: the peer each tile's own registration is bound to,
 * index-aligned with `params.deskSessions`. Throws on a non-2xx, a timeout or
 * a malformed body, so a caller never mistakes a broker failure for "no tile
 * is registered".
 */
export async function fetchTilePeers(
  params: TilePeerQueryParams,
  deps: AnnounceDeps
): Promise<(TilePeer | null)[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const body: TilePeersRequest = {
    group_id: params.groupId,
    group_secret_hash: computeGroupSecretHash(params.secret),
    tiles: params.deskSessions.map((deskSession) => ({ desk_session: deskSession }))
  }
  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(params.timeoutMs ?? TILE_PEERS_TIMEOUT_MS)
  }
  const res = await brokerFetch(deps.endpoint.url, '/tile-peers', init, deps.fetchFn)
  if (res.status === 404) {
    throw new Error(
      'tile-peers failed: 404, this broker has no /tile-peers route: it is older than the Deck. Quit the Deck (it owns and relaunches the broker), advance the broker checkout, then start the Deck again'
    )
  }
  if (!res.ok) throw new Error(`tile-peers failed: ${res.status}`)
  const parsed = (await res.json()) as Partial<TilePeersResponse> | null
  const peers: unknown = parsed?.peers
  if (!Array.isArray(peers) || peers.length !== params.deskSessions.length) {
    throw new Error('tile-peers: response is not aligned with the request')
  }
  return peers.map(pickTilePeer)
}

/**
 * POST /announce. Best-effort: throws on a non-2xx or transport failure so the
 * caller can swallow it (an announce must never crash the Deck main process).
 */
export async function sendAnnounce(
  params: SendAnnounceParams,
  deps: AnnounceDeps
): Promise<{ sent: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (deps.endpoint.token) headers['Authorization'] = `Bearer ${deps.endpoint.token}`
  const init = { method: 'POST', headers, body: JSON.stringify(buildAnnouncePayload(params)), signal: deps.signal }
  const res = await brokerFetch(deps.endpoint.url, '/announce', init, deps.fetchFn)
  if (!res.ok) throw new Error(`announce failed: ${res.status}`)
  return (await res.json()) as { sent: number }
}
