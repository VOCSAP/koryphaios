// Off by default; nothing survives the process. LAN only: bound to the detected
// private interface, and every peer address is checked against
// isPrivateAddress.
// The listener asks every client for a certificate. A client IS its device key,
// read from the TLS socket (companion-tls.ts): only an admitted key is served
// the bundle or a WebSocket, anyone else gets an explanatory page.
// TLS uses a stable self-signed cert persisted under app state and versioned,
// so a build change regenerates it rather than serving a stale one forever.

import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import type { Duplex } from 'node:stream'
import {
  COMPANION_HEARTBEAT_MS,
  COMPANION_MAX_PAYLOAD_BYTES,
  REMOTE_BLOCKED_CHANNELS,
  shouldForwardEvent,
  isPrivateAddress,
  parseClientFrame,
  type CompanionDevice,
  type CompanionInfo,
  type CompanionServerFrame
} from '../shared/companion'
import {
  buildCompanionQrV2,
  CompanionPairingAuth,
  companionQrLabel,
  type CompanionAdmissionRef,
  type CompanionQrLabel,
  type CompanionTransportIdentity
} from '../shared/companion-pairing'
import { invokeRemote, sendRemote, addEventSink } from './api-registry'
import { reportError } from './log'
import { generate as generateCert } from 'selfsigned'
import { buildCertRequest, COMPANION_CERT_VERSION, loadOrCreateCert } from './companion-cert'
import { detectLan, type LanDeps } from './companion-lan'
import { companionTlsOptions, handleCompanionRequest, identityFromSocket, type CompanionRouteDeps, type PeerSocket } from './companion-tls'

export interface CompanionDeps {
  /** Directory of the built renderer bundle (index.html + assets). */
  staticDir: string
  /** Directory for the persisted TLS material. */
  stateDir: string
  /** Activity journal hook (kind fixed to 'session' by the caller). */
  journal: (msg: string) => void
  /** Called whenever the public status changes (start/stop/clients). */
  onStatus: (info: CompanionInfo) => void
  /** An admitted device opened a session — surface it to the operator. */
  onDeviceConnected?: (addr: string, kind: 'paired' | 'resumed') => void
  /** Replaces the OS default-route probe and the interface enumeration. */
  lan?: Pick<LanDeps, 'probe' | 'interfaces'>
  /** Replaces the TLS-socket identity read (bun's server socket carries no peer certificate). */
  identityOf?: (socket: PeerSocket) => CompanionTransportIdentity | null
  mintCredential?: () => string
  nowEpochMs?: () => number
  httpTimeoutMs?: number
  /** Names the phone lists this Deck by; cleaned before they reach the code. */
  label?: { project: string; host: string }
}

interface ClientCtx {
  ws: WebSocket
  addr: string
  identity: CompanionTransportIdentity
  /** Set by the hello that resumed this socket; null until then. */
  admission: CompanionAdmissionRef | null
  mode: 'full' | 'light'
  removeSink: (() => void) | null
  alive: boolean
  /** Per-client backpressure latch: true while dropping pty:data for this
   * client, so the overflow is logged once per episode and re-logged after
   * the buffer recovers (not muted server-wide by the first slow client). */
  overflowing: boolean
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.map': 'application/json'
}

/** Backpressure cap per client: beyond this, pty:data frames are dropped. */
const MAX_BUFFERED = 4 * 1024 * 1024

/**
 * SHA-256 of the certificate, in the form a pinning TrustManager compares
 * against: the digest of the DER bytes, lowercase hex.
 *
 * It travels in the QR so the Android shell can pin this host on first pair
 * (MB6). Publishing it costs nothing — the same certificate is handed to
 * every visitor of the companion server — and it is what turns "accept any
 * self-signed cert" into "accept exactly this one".
 */
export function certFingerprint(certPem: string): string {
  const body = certPem
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '')
  if (!body) return ''
  try {
    return createHash('sha256').update(Buffer.from(body, 'base64')).digest('hex')
  } catch (err) {
    // A missing fingerprint suppresses the QR.
    reportError('companion', 'certificate fingerprint could not be computed', err)
    return ''
  }
}

export class CompanionServer {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private clients = new Set<ClientCtx>()
  private readonly deckId = randomBytes(16).toString('base64url')
  readonly auth: CompanionPairingAuth
  private hbTimer: NodeJS.Timeout | null = null
  private url: string | null = null
  private lanInterface: string | null = null
  private pairingToken: string | null = null
  private fingerprint = ''
  private readonly label: CompanionQrLabel | undefined

  constructor(private readonly deps: CompanionDeps) {
    this.label = deps.label && companionQrLabel(deps.label.project, deps.label.host)
    this.auth = new CompanionPairingAuth({
      deckId: this.deckId,
      nowEpochMs: deps.nowEpochMs ?? (() => Date.now()),
      mintId: () => randomBytes(12).toString('base64url'),
      mintCredential: deps.mintCredential ?? (() => randomBytes(32).toString('base64url'))
    })
  }

  get info(): CompanionInfo {
    const token = this.auth.tokenArmed ? this.pairingToken : null
    const epoch = this.auth.currentEpoch
    return {
      running: this.server !== null,
      url: this.url,
      lanInterface: this.lanInterface,
      pairingToken: token,
      certFingerprint: this.fingerprint,
      qr:
        token && epoch && this.url && this.fingerprint
          ? buildCompanionQrV2({
              mode: 'companion',
              v: 2,
              deckId: this.deckId,
              armEpoch: epoch,
              endpoints: [{ origin: this.url, serverCertFingerprint: this.fingerprint }],
              token,
              ...(this.label ? { label: this.label } : {})
            })
          : null,
      clients: [...this.clients].filter((c) => c.admission).length
    }
  }

  /** Admitted devices (non-secret metadata) for the operator UI. */
  listDevices(): CompanionDevice[] {
    return this.auth.listAdmissions()
  }

  /**
   * Revoke one device by its non-secret id (Lot 2, lost-phone kill switch):
   * end its admission AND close its live sockets so it cannot keep driving the
   * app. Returns true when a device matched.
   */
  revokeDevice(id: string): boolean {
    const key = this.auth.revokeById(id)
    if (!key) return false
    this.closeSocketsOf(new Set([key]))
    this.deps.journal(`companion: device revoked (${id})`)
    this.deps.onStatus(this.info)
    return true
  }

  /** Revoke every admitted device and drop their sockets. Returns the count. */
  revokeAllDevices(): number {
    const keys = new Set(this.auth.revokeAllAdmissions())
    if (keys.size === 0) return 0
    this.closeSocketsOf(keys)
    this.deps.journal(`companion: all devices revoked (${keys.size})`)
    this.deps.onStatus(this.info)
    return keys.size
  }

  private closeSocketsOf(keys: ReadonlySet<string>): void {
    for (const c of this.clients) {
      if (c.admission && keys.has(c.identity.clientKeyFingerprint)) c.ws.close(4403, 'revoked')
    }
  }

  /** Start (or restart with a fresh token). Throws with an operator-readable
   * message when the environment cannot serve (no LAN, no built bundle). */
  async start(): Promise<CompanionInfo> {
    await this.stop(true)
    if (!existsSync(join(this.deps.staticDir, 'index.html'))) {
      throw new Error(`renderer bundle not found (${this.deps.staticDir}) — run a build first`)
    }
    const lan = await detectLan({
      ...this.deps.lan,
      report: (reason, err) =>
        reason === 'probe-failed'
          ? reportError('companion', 'default-route probe failed, falling back to the first interface by name', err)
          : reportError('companion', 'default-route address is not a usable LAN address, falling back to the first interface by name')
    })
    if (!lan) throw new Error('no private LAN interface detected')
    const lanAddr = lan.address
    const { attrs, options } = buildCertRequest(lanAddr)
    const { key, cert } = await loadOrCreateCert(
      join(this.deps.stateDir, 'companion-cert.json'),
      async () => {
        const pems = await generateCert(attrs, options)
        return { key: pems.private, cert: pems.cert }
      },
      COMPANION_CERT_VERSION,
      lanAddr,
      { existsSync, readFileSync, writeFileSync },
      (msg, err) => reportError('companion', msg, err)
    )
    this.fingerprint = certFingerprint(cert)

    const identityOf =
      this.deps.identityOf ??
      ((socket: PeerSocket) =>
        identityFromSocket(socket, (err) => reportError('companion', 'client certificate could not be read', err)))
    const routes: CompanionRouteDeps = {
      auth: this.auth,
      identityOf,
      isPrivateAddress,
      serveBundle: (req, res) => this.serveStatic(req, res),
      journal: this.deps.journal,
      onCandidate: () => this.deps.onStatus(this.info),
      onError: (err) => reportError('companion', 'enrolment request failed', err)
    }
    const server = createServer(companionTlsOptions(key, cert, this.deps.httpTimeoutMs), (req, res) => handleCompanionRequest(req, res, routes))
    // ws accepts 100 MiB inbound by default; 1 MiB still holds the largest real frame, a graph:save document.
    const wss = new WebSocketServer({ noServer: true, maxPayload: COMPANION_MAX_PAYLOAD_BYTES })
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const addr = req.socket.remoteAddress ?? ''
      const identity = isPrivateAddress(addr) ? identityOf(req.socket as unknown as PeerSocket) : null
      if (!identity || !this.auth.isCurrentlyAdmitted(identity)) {
        this.deps.journal(`companion: upgrade refused from ${addr || '?'}`)
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, identity))
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, lanAddr, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    this.server = server
    this.wss = wss
    this.url = `https://${lanAddr}:${port}`
    this.lanInterface = lan.iface
    this.pairingToken = randomBytes(32).toString('base64url')
    this.auth.arm(this.pairingToken)
    this.hbTimer = setInterval(() => this.heartbeat(), COMPANION_HEARTBEAT_MS)
    this.deps.journal(`companion server started on ${this.url}`)
    this.deps.onStatus(this.info)
    return this.info
  }

  /** Stop and revoke everything (ephemeral mode: nothing survives). */
  async stop(silent = false): Promise<void> {
    if (!this.server) return
    if (this.hbTimer) clearInterval(this.hbTimer)
    this.hbTimer = null
    for (const c of this.clients) {
      c.removeSink?.()
      try {
        c.ws.close(1001, 'host stopping')
      } catch {
        c.ws.terminate()
      }
    }
    this.clients.clear()
    this.auth.disarm()
    const server = this.server
    const wss = this.wss
    this.server = null
    this.wss = null
    this.url = null
    this.lanInterface = null
    this.pairingToken = null
    // Not a secret, but a stopped server serves no certificate: reporting one
    // would let the dialog build a QR for a host that is not listening.
    this.fingerprint = ''
    await new Promise<void>((resolve) => {
      wss?.close(() => server.close(() => resolve()))
      // A lingering keep-alive socket must not wedge shutdown.
      setTimeout(resolve, 1500)
    })
    if (!silent) {
      this.deps.journal('companion server stopped')
      this.deps.onStatus(this.info)
    }
  }

  // ----- websocket lifecycle -----

  private attach(ws: WebSocket, identity: CompanionTransportIdentity): void {
    const addr = identity.addr
    const ctx: ClientCtx = {
      ws,
      addr,
      identity,
      admission: null,
      mode: 'full',
      removeSink: null,
      alive: true,
      overflowing: false
    }
    this.clients.add(ctx)
    // A socket gets 5 s to present its hello.
    const authDeadline = setTimeout(() => {
      if (!ctx.admission) ws.close(4401, 'auth timeout')
    }, 5_000)
    ws.on('pong', () => {
      ctx.alive = true
    })
    ws.on('message', (data) => {
      if (ctx.admission && !this.auth.isSessionLive(ctx.admission, ctx.identity)) {
        ws.close(4403, 'revoked')
        return
      }
      const frame = parseClientFrame(typeof data === 'string' ? data : data.toString('utf8'))
      if (!frame) {
        if (!ctx.admission) ws.close(4401, 'invalid frame')
        return
      }
      if (!ctx.admission) {
        if (frame.t !== 'hello') {
          ws.close(4401, 'hello required')
          return
        }
        const resumed = this.auth.resume(frame.cred ?? '', ctx.identity)
        if (!resumed.ok) {
          this.deps.journal(`companion: auth denied (${resumed.reason}) for ${addr}`)
          ws.close(4401, 'denied')
          return
        }
        clearTimeout(authDeadline)
        ctx.admission = resumed.admission
        this.send(ctx, { t: 'welcome', cred: '' })
        this.deps.journal(`companion: device resumed from ${addr}`)
        this.deps.onDeviceConnected?.(addr, 'resumed')
        ctx.removeSink = addEventSink((channel, payload) => this.forward(ctx, channel, payload))
        this.deps.onStatus(this.info)
        return
      }
      this.dispatch(ctx, frame)
    })
    ws.on('close', () => {
      clearTimeout(authDeadline)
      ctx.removeSink?.()
      this.clients.delete(ctx)
      if (ctx.admission) {
        this.deps.journal(`companion: device disconnected (${addr})`)
        this.deps.onStatus(this.info)
      }
    })
    ws.on('error', (err) => reportError('companion', `ws error (${addr})`, err))
  }

  private dispatch(
    ctx: ClientCtx,
    frame: Exclude<ReturnType<typeof parseClientFrame>, null>
  ): void {
    switch (frame.t) {
      case 'req': {
        if (REMOTE_BLOCKED_CHANNELS.has(frame.ch)) {
          this.send(ctx, { t: 'res', id: frame.id, ok: false, error: 'remote-blocked' })
          return
        }
        invokeRemote(frame.ch, frame.args).then(
          (value) => this.send(ctx, { t: 'res', id: frame.id, ok: true, value }),
          (err: unknown) =>
            this.send(ctx, {
              t: 'res',
              id: frame.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
        )
        return
      }
      case 'send':
        if (!REMOTE_BLOCKED_CHANNELS.has(frame.ch)) sendRemote(frame.ch, frame.args)
        return
      case 'mode':
        ctx.mode = frame.mode
        return
      case 'hello':
        return // already admitted; ignore
    }
  }

  private forward(ctx: ClientCtx, channel: string, payload: unknown): void {
    if (!shouldForwardEvent(channel, ctx.mode)) return
    if (channel === 'pty:data' && ctx.ws.bufferedAmount > MAX_BUFFERED) {
      // Backpressure guard (MB5): drop terminal stream frames rather than
      // ballooning memory. Latched per-client, logged once per episode.
      if (!ctx.overflowing) {
        ctx.overflowing = true
        reportError('companion', `client ${ctx.addr} slow — dropping pty:data frames`)
      }
      return
    }
    // Buffer recovered for this client: allow the next episode to log again.
    if (ctx.overflowing) ctx.overflowing = false
    this.send(ctx, { t: 'ev', ch: channel, payload })
  }

  private send(ctx: ClientCtx, frame: CompanionServerFrame): void {
    if (ctx.ws.readyState !== WebSocket.OPEN) return
    if (ctx.admission && !this.auth.isSessionLive(ctx.admission, ctx.identity)) {
      ctx.ws.close(4403, 'revoked')
      return
    }
    try {
      ctx.ws.send(JSON.stringify(frame))
    } catch (err) {
      reportError('companion', 'ws send failed', err)
    }
  }

  private heartbeat(): void {
    for (const c of this.clients) {
      if (c.admission && !this.auth.isSessionLive(c.admission, c.identity)) {
        c.ws.close(4403, 'revoked')
        continue
      }
      if (!c.alive) {
        c.ws.terminate()
        continue
      }
      c.alive = false
      try {
        c.ws.ping()
      } catch {
        c.ws.terminate()
      }
      if (c.admission) this.send(c, { t: 'hb' })
    }
  }

  // ----- static bundle -----

  private serveStatic(req: IncomingMessage, res: ServerResponse): void {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
    const root = normalize(this.deps.staticDir)
    const path = normalize(join(this.deps.staticDir, rel))
    // Containment check WITH the trailing separator: a bare startsWith(root)
    // would also accept a sibling dir sharing the prefix (out/renderer-x). No
    // such sibling exists today, but the separator makes the guard correct
    // regardless of the packaged layout.
    if (path !== root && !path.startsWith(root + sep)) {
      res.writeHead(403).end()
      return
    }
    try {
      const body = readFileSync(path)
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store'
      })
      res.end(body)
    } catch {
      // SPA fallback: unknown paths get the shell (hash routing only today).
      try {
        const index = readFileSync(join(this.deps.staticDir, 'index.html'))
        res.writeHead(200, { 'content-type': CONTENT_TYPES['.html'], 'cache-control': 'no-store' })
        res.end(index)
      } catch (err) {
        reportError('companion', `static serve failed for ${rel}`, err)
        res.writeHead(404).end()
      }
    }
  }
}
