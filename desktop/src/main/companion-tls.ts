import { createHash, X509Certificate } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  CandidateStatus,
  CompanionCandidateRef,
  CompanionTransportIdentity,
  ProposeResult
} from '../shared/companion-pairing'
import type { CompanionSummary } from '../shared/companion'

export const COMPANION_PROPOSE_PATH = '/companion/v2/propose'
export const COMPANION_STATUS_PATH = '/companion/v2/status'
export const COMPANION_SUMMARY_PATH = '/companion/summary'
const MAX_BODY_BYTES = 4096
export const COMPANION_HTTP_TIMEOUT_MS = 10_000

/** Node checks the two timeouts only every `connectionsCheckingInterval` (30 s by default). */
export function companionHttpTimeouts(ms: number) {
  return { requestTimeout: ms, headersTimeout: ms, connectionsCheckingInterval: Math.min(1_000, ms) }
}

/** A self-signed device key is the expected client: the chain is never validated, the key is the identity. */
export function companionTlsOptions(key: string, cert: string, httpTimeoutMs = COMPANION_HTTP_TIMEOUT_MS) {
  return { key, cert, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.2' as const, ...companionHttpTimeouts(httpTimeoutMs) }
}

export interface PeerSocket {
  getPeerCertificate(detailed: boolean): { raw?: Buffer }
  remoteAddress?: string
}

/**
 * The only producer of a CompanionTransportIdentity: the SHA-256 of the client
 * certificate's SPKI, as the phone derives it from its own key, and the peer
 * address of that socket. Nothing a client writes (header, body, hello) enters.
 */
export function identityFromSocket(
  socket: PeerSocket,
  onError: (err: unknown) => void
): CompanionTransportIdentity | null {
  const addr = socket.remoteAddress ?? ''
  if (!addr) return null
  try {
    const raw = socket.getPeerCertificate(true).raw
    if (!raw || raw.length === 0) return null
    const spki = new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })
    return { clientKeyFingerprint: createHash('sha256').update(spki).digest('hex'), addr }
  } catch (err) {
    onError(err)
    return null
  }
}

const EXPLAINER_HTML = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Koryphaios</title>
</head>
<body>
<h1>Koryphaios</h1>
<p>Cette adresse est réservée à l'application mobile Parastatès. Un navigateur ordinaire n'y a accès à rien.</p>
<p>Pour appairer un téléphone, ouvrez Parastatès et scannez le code affiché par le Deck.</p>
<hr>
<p lang="en">This address is reserved for the Parastatès mobile app. An ordinary browser cannot read anything here.</p>
<p lang="en">To pair a phone, open Parastatès and scan the code shown by the Deck.</p>
</body>
</html>
`

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff'
} as const

export interface EnrolmentApi {
  proposeCandidate(token: string, identity: CompanionTransportIdentity): ProposeResult
  status(ref: CompanionCandidateRef, identity: CompanionTransportIdentity): CandidateStatus
  isCurrentlyAdmitted(identity: CompanionTransportIdentity): boolean
}

export interface CompanionRouteDeps {
  auth: EnrolmentApi
  identityOf: (socket: PeerSocket) => CompanionTransportIdentity | null
  isPrivateAddress: (addr: string) => boolean
  serveBundle: (req: IncomingMessage, res: ServerResponse) => void
  summary: () => CompanionSummary
  journal: (msg: string) => void
  onCandidate: () => void
  onError: (err: unknown) => void
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function sendExplainer(res: ServerResponse): void {
  res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'" })
  res.end(EXPLAINER_HTML)
}

type Body = { ok: true; value: Record<string, unknown> } | { ok: false; reason: 'too-large' | 'not-an-object' }

function parseObject(text: string): Body {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'not-an-object' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'not-an-object' }
  return { ok: true, value: value as Record<string, unknown> }
}

/** Rejects when the request is cut or times out before its body ended. */
function readJsonObject(req: IncomingMessage): Promise<Body> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const settle = (done: () => void) => {
      if (settled) return
      settled = true
      req.off('data', onData)
      done()
    }
    const onData = (chunk: Buffer | string) => {
      const piece = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += piece.length
      if (size > MAX_BODY_BYTES) settle(() => resolve({ ok: false, reason: 'too-large' }))
      else chunks.push(piece)
    }
    req.on('data', onData)
    req.once('end', () => settle(() => resolve(parseObject(Buffer.concat(chunks).toString('utf8')))))
    req.once('error', (err) => settle(() => reject(err)))
    req.once('close', () => settle(() => reject(new Error('request closed before its body ended'))))
  })
}

function refuseOversized(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(413, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', connection: 'close' })
  res.end(JSON.stringify({ error: 'bad-request' }), () => req.destroy())
}

const PROPOSE_STATUS = {
  'bad-identity': 400,
  'not-armed': 409,
  locked: 429,
  busy: 429,
  'bad-token': 403,
  full: 429
} as const

async function handlePropose(req: IncomingMessage, res: ServerResponse, identity: CompanionTransportIdentity, deps: CompanionRouteDeps): Promise<void> {
  const body = await readJsonObject(req)
  if (!body.ok || typeof body.value.token !== 'string') {
    deps.journal(`companion: malformed enrolment request from ${identity.addr}`)
    if (!body.ok && body.reason === 'too-large') refuseOversized(req, res)
    else sendJson(res, 400, { error: 'bad-request' })
    return
  }
  const result = deps.auth.proposeCandidate(body.value.token, identity)
  if (!result.ok) {
    deps.journal(`companion: enrolment refused (${result.reason}) from ${identity.addr}`)
    sendJson(res, PROPOSE_STATUS[result.reason], { error: result.reason })
    return
  }
  deps.journal(`companion: enrolment requested from ${identity.addr}`)
  deps.onCandidate()
  sendJson(res, 200, { ref: result.ref, expiresAtEpochMs: result.expiresAtEpochMs })
}

async function handleStatus(req: IncomingMessage, res: ServerResponse, identity: CompanionTransportIdentity, deps: CompanionRouteDeps): Promise<void> {
  const body = await readJsonObject(req)
  if (!body.ok && body.reason === 'too-large') {
    deps.journal(`companion: oversized status request from ${identity.addr}`)
    refuseOversized(req, res)
    return
  }
  const ref = body.ok ? body.value.ref : undefined
  const fields = typeof ref === 'object' && ref !== null ? (ref as Record<string, unknown>) : null
  if (
    !fields ||
    typeof fields.deckId !== 'string' ||
    typeof fields.armEpoch !== 'string' ||
    typeof fields.candidateId !== 'string' ||
    typeof fields.clientKeyFingerprint !== 'string'
  ) {
    deps.journal(`companion: malformed status request from ${identity.addr}`)
    sendJson(res, 400, { error: 'bad-request' })
    return
  }
  const candidate: CompanionCandidateRef = {
    deckId: fields.deckId,
    armEpoch: fields.armEpoch,
    candidateId: fields.candidateId,
    clientKeyFingerprint: fields.clientKeyFingerprint
  }
  sendJson(res, 200, deps.auth.status(candidate, identity))
}

/** The request body is never read: the answer depends on the admitted key alone. */
function serveSummary(res: ServerResponse, deps: CompanionRouteDeps): void {
  try {
    const s = deps.summary()
    sendJson(res, 200, {
      v: s.v,
      working: s.working,
      idle: s.idle,
      unknown: s.unknown,
      background: s.background,
      waiting: s.waiting,
      unread: s.unread
    } satisfies CompanionSummary)
  } catch (err) {
    deps.onError(err)
    sendJson(res, 500, { error: 'internal' })
  }
}

export function handleCompanionRequest(req: IncomingMessage, res: ServerResponse, deps: CompanionRouteDeps): void {
  const addr = req.socket.remoteAddress ?? ''
  if (!deps.isPrivateAddress(addr)) {
    res.writeHead(403).end()
    return
  }
  const identity = deps.identityOf(req.socket as unknown as PeerSocket)
  const path = (req.url ?? '/').split('?')[0]
  const enrolment = req.method === 'POST' && (path === COMPANION_PROPOSE_PATH || path === COMPANION_STATUS_PATH)
  if (enrolment) {
    if (!identity) {
      sendJson(res, 401, { error: 'no-client-certificate' })
      return
    }
    const run = path === COMPANION_PROPOSE_PATH ? handlePropose : handleStatus
    run(req, res, identity, deps).catch((err: unknown) => {
      deps.onError(err)
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' })
    })
    return
  }
  if (identity && deps.auth.isCurrentlyAdmitted(identity)) {
    if (req.method === 'POST' && path === COMPANION_SUMMARY_PATH) {
      serveSummary(res, deps)
      return
    }
    deps.serveBundle(req, res)
    return
  }
  sendExplainer(res)
}
