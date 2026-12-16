// Off by default; nothing survives the process. Private networks only: one
// listener per selected interface (LAN, then an optional VPN), and every peer
// address is checked against isPrivateAddress.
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
import { networkInterfaces } from 'node:os'
import { WebSocketServer, WebSocket } from 'ws'
import type { Duplex } from 'node:stream'
import {
  COMPANION_HEARTBEAT_MS,
  COMPANION_MAX_PAYLOAD_BYTES,
  REMOTE_BLOCKED_CHANNELS,
  REPLAY_BUSY,
  VERDICT_CHANNELS,
  shouldForwardEvent,
  isPrivateAddress,
  parseClientFrame,
  type CompanionDevice,
  type CompanionInfo,
  type CompanionServerFrame,
  type CompanionSummary
} from '../shared/companion'
import type { CompanionEndpoint, CompanionEndpointState, CompanionInterface } from '../shared/types'
import {
  buildCompanionQrV2,
  CompanionPairingAuth,
  companionQrLabel,
  type CompanionAdmissionRef,
  type CompanionQrLabel,
  type CompanionTransportIdentity
} from '../shared/companion-pairing'
import { invokeRemote, sendRemote, addEventSink } from './api-registry'
import { logWarn, reportError } from './log'
import { generate as generateCert } from 'selfsigned'
import { buildCertRequest, COMPANION_CERT_VERSION, loadOrCreateCert } from './companion-cert'
import {
  lanCandidates,
  listCompanionInterfaces,
  pollInterfaces,
  resolveSelection,
  type LanDeps,
  type LanEndpoint
} from './companion-lan'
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
  /** Whether a PTY id is a utility terminal (sandbox sign-in): its output and input stay on the Deck. */
  isUtilityPty: (id: string) => boolean
  /** The counts an admitted phone probes; read on every request. */
  summary: () => CompanionSummary
  /** Replaces the OS default-route probe and the interface enumeration. */
  lan?: Pick<LanDeps, 'probe' | 'interfaces'>
  /** Replaces the timer that re-reads the interfaces; returns its cancel. */
  watchInterfaces?: (check: () => void) => () => void
  /** Replaces node:https, so a test can see every listener. */
  createServer?: typeof createServer
  /** Replaces the TLS-socket identity read (bun's server socket carries no peer certificate). */
  identityOf?: (socket: PeerSocket) => CompanionTransportIdentity | null
  mintCredential?: () => string
  nowEpochMs?: () => number
  httpTimeoutMs?: number
  /** Names the phone lists this Deck by; cleaned before they reach the code. */
  label?: { project: string; host: string }
}

/** One endpoint of the arming; its address and port never change within it. */
interface Listener extends LanEndpoint {
  /** Chosen by the OS at the first bind, then asked for again. */
  port: number
  /** Null while the address is gone or the port cannot be taken back. */
  server: Server | null
  state: CompanionEndpointState
}

/** What one start owns, from the first bind to Stop. */
interface Run {
  listeners: Listener[]
  key: string
  cert: string
  fingerprint: string
  wss: WebSocketServer
  unwatch: () => void
}

const originOf = (listener: Listener): string => `https://${listener.address}:${listener.port}`

function closeServer(server: Server | null): Promise<void> {
  if (!server) return Promise.resolve()
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
    // A lingering socket must not wedge shutdown.
    setTimeout(resolve, 1500)
  })
}

interface ClientCtx {
  ws: WebSocket
  /** The listener this socket came in through. */
  listener: Listener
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
  /** True from a refused pty:input to a utility terminal until the next accepted one: the refusal is logged once per episode. */
  refusingInput: boolean
  /** A `pty:replay` of this client is not answered yet. */
  replayPending: boolean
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

/** Backpressure cap per client: beyond this, pty:data frames are dropped and replays refused. */
const MAX_BUFFERED = 4 * 1024 * 1024

/** Approval ids are UUIDs: anything else a client sends stays out of the journal. */
const APPROVAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  private run: Run | null = null
  private lifecycle: Promise<unknown> = Promise.resolve()
  private clients = new Set<ClientCtx>()
  private readonly deckId = randomBytes(16).toString('base64url')
  readonly auth: CompanionPairingAuth
  private hbTimer: NodeJS.Timeout | null = null
  private pairingToken: string | null = null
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
    const run = this.run
    const token = this.auth.tokenArmed ? this.pairingToken : null
    const epoch = this.auth.currentEpoch
    const primary = run?.listeners[0]
    return {
      running: run !== null,
      url: primary ? originOf(primary) : null,
      lanInterface: primary?.iface ?? null,
      endpoints: run?.listeners.map((l): CompanionEndpoint => ({ role: l.role, iface: l.iface, url: originOf(l), state: l.state })) ?? [],
      pairingToken: token,
      certFingerprint: run?.fingerprint ?? '',
      // Every endpoint of the arming, listening or not: the descriptor is frozen with it.
      qr:
        run && token && epoch && run.fingerprint
          ? buildCompanionQrV2({
              mode: 'companion',
              v: 2,
              deckId: this.deckId,
              armEpoch: epoch,
              endpoints: run.listeners.map((l) => ({ origin: originOf(l), serverCertFingerprint: run.fingerprint })),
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

  /** The addresses a start may select. */
  interfaces(): Promise<CompanionInterface[]> {
    return listCompanionInterfaces(this.lanDeps())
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

  /**
   * Start (or restart with a fresh token) on the selected interfaces. Arms only
   * once every listener is bound. Throws with an operator-readable message or a
   * CompanionStartError code.
   */
  start(selection: unknown): Promise<CompanionInfo> {
    return this.serialize(() => this.startNow(selection))
  }

  /** Stop and revoke everything (ephemeral mode: nothing survives). */
  stop(silent = false): Promise<void> {
    return this.serialize(() => this.stopNow(silent))
  }

  /** Resolves once every queued start, stop and interface check has run. */
  settled(): Promise<void> {
    return this.lifecycle.then(() => undefined)
  }

  /** Start, stop and rebind run one at a time: none acts on what another is tearing down. */
  private serialize<T>(step: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(step)
    // The caller of `next` owns its failure; the queue only orders.
    this.lifecycle = next.catch(() => undefined)
    return next
  }

  private lanDeps(): LanDeps {
    return {
      ...this.deps.lan,
      report: (reason, err) =>
        reason === 'probe-failed'
          ? reportError('companion', 'default-route probe failed, falling back to the first interface by name', err)
          : reportError('companion', 'default-route address is not a usable LAN address, falling back to the first interface by name')
    }
  }

  private readInterfaces(): ReturnType<typeof networkInterfaces> {
    return (this.deps.lan?.interfaces ?? networkInterfaces)()
  }

  private async startNow(selection: unknown): Promise<CompanionInfo> {
    await this.stopNow(true)
    if (!existsSync(join(this.deps.staticDir, 'index.html'))) {
      throw new Error(`renderer bundle not found (${this.deps.staticDir}) — run a build first`)
    }
    const chosen = resolveSelection(this.readInterfaces(), selection)
    if (!chosen.ok) throw new Error(chosen.error)
    const { endpoints } = chosen
    const addresses = endpoints.map((e) => e.address)
    const { attrs, options } = buildCertRequest(addresses)
    const { key, cert } = await loadOrCreateCert(
      join(this.deps.stateDir, 'companion-cert.json'),
      async () => {
        const pems = await generateCert(attrs, options)
        return { key: pems.private, cert: pems.cert }
      },
      COMPANION_CERT_VERSION,
      addresses,
      { existsSync, readFileSync, writeFileSync },
      (msg, err) => reportError('companion', msg, err)
    )
    const fingerprint = certFingerprint(cert)

    const run: Run = {
      listeners: endpoints.map((e) => ({ ...e, port: 0, server: null, state: 'listening' })),
      key,
      cert,
      fingerprint,
      // ws accepts 100 MiB inbound by default; 1 MiB still holds the largest real frame, a graph:save document.
      wss: new WebSocketServer({ noServer: true, maxPayload: COMPANION_MAX_PAYLOAD_BYTES }),
      unwatch: () => undefined
    }
    try {
      for (const listener of run.listeners) await this.listen(run, listener)
    } catch (err) {
      await this.release(run)
      reportError('companion', 'could not bind every selected interface', err)
      throw new Error('companion-bind-failed', { cause: err })
    }
    this.run = run
    this.pairingToken = randomBytes(32).toString('base64url')
    this.auth.arm(this.pairingToken)
    this.hbTimer = setInterval(() => this.heartbeat(), COMPANION_HEARTBEAT_MS)
    run.unwatch = (this.deps.watchInterfaces ?? pollInterfaces)(() => this.checkInterfaces(run))
    this.deps.journal(`companion server started on ${run.listeners.map(originOf).join(', ')}`)
    this.deps.onStatus(this.info)
    return this.info
  }

  /** Binds `listener`, on its own port once it has one, and serves it like the others. */
  private async listen(run: Run, listener: Listener): Promise<void> {
    const identityOf =
      this.deps.identityOf ??
      ((socket: PeerSocket) =>
        identityFromSocket(socket, (err) => reportError('companion', 'client certificate could not be read', err)))
    const routes: CompanionRouteDeps = {
      auth: this.auth,
      identityOf,
      isPrivateAddress,
      serveBundle: (req, res) => this.serveStatic(req, res),
      summary: this.deps.summary,
      journal: this.deps.journal,
      onCandidate: () => this.deps.onStatus(this.info),
      onError: (err) => reportError('companion', 'enrolment request failed', err)
    }
    const server = (this.deps.createServer ?? createServer)(
      companionTlsOptions(run.key, run.cert, this.deps.httpTimeoutMs),
      (req, res) => handleCompanionRequest(req, res, routes)
    )
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const addr = req.socket.remoteAddress ?? ''
      const identity = isPrivateAddress(addr) ? identityOf(req.socket as unknown as PeerSocket) : null
      if (!identity || !this.auth.isCurrentlyAdmitted(identity)) {
        this.deps.journal(`companion: upgrade refused from ${addr || '?'}`)
        socket.destroy()
        return
      }
      run.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, identity, listener))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(listener.port, listener.address, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    server.on('error', (err) => reportError('companion', 'listener error', err))
    const bound = server.address()
    listener.port = typeof bound === 'object' && bound ? bound.port : listener.port
    listener.server = server
    listener.state = 'listening'
  }

  private checkInterfaces(run: Run): void {
    this.serialize(() => this.reconcile(run)).catch((err: unknown) => reportError('companion', 'interface check failed', err))
  }

  /**
   * A lost (interface, address) pair, or an address another card carries too,
   * closes its listener and sockets, admissions kept. The pair alone again is
   * rebound on the same port or reported; anything else adds nothing.
   */
  private async reconcile(run: Run): Promise<void> {
    // Stopped, or restarted, since this check was queued.
    if (this.run !== run) return
    const present = lanCandidates(this.readInterfaces())
    let changed = false
    for (const listener of run.listeners) {
      const before = listener.state
      const carriers = present.filter((c) => c.address === listener.address)
      if (carriers.length === 0 || carriers.some((c) => c.iface !== listener.iface)) {
        for (const c of this.clients) if (c.listener === listener) c.ws.terminate()
        const server = listener.server
        listener.server = null
        listener.state = 'interface-lost'
        await closeServer(server)
      } else if (!listener.server) {
        try {
          await this.listen(run, listener)
        } catch (err) {
          listener.state = 'port-unavailable'
          if (before !== listener.state) reportError('companion', 'rebind on the saved port failed', err)
        }
      }
      if (listener.state !== before) {
        changed = true
        this.deps.journal(`companion: ${listener.role} endpoint ${originOf(listener)} is ${listener.state}`)
      }
    }
    if (changed) this.deps.onStatus(this.info)
  }

  private async release(run: Run): Promise<void> {
    const sockets = new Promise<void>((resolve) => {
      run.wss.close(() => resolve())
      setTimeout(resolve, 1500)
    })
    const servers = run.listeners.map((listener) => {
      const server = listener.server
      listener.server = null
      return closeServer(server)
    })
    await Promise.all([sockets, ...servers])
  }

  private async stopNow(silent: boolean): Promise<void> {
    const run = this.run
    if (!run) return
    run.unwatch()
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
    this.run = null
    this.pairingToken = null
    await this.release(run)
    if (!silent) {
      this.deps.journal('companion server stopped')
      this.deps.onStatus(this.info)
    }
  }

  // ----- websocket lifecycle -----

  private attach(ws: WebSocket, identity: CompanionTransportIdentity, listener: Listener): void {
    const addr = identity.addr
    const ctx: ClientCtx = {
      ws,
      listener,
      addr,
      identity,
      admission: null,
      mode: 'full',
      removeSink: null,
      alive: true,
      overflowing: false,
      refusingInput: false,
      replayPending: false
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
        const replay = frame.ch === 'pty:replay'
        // A page is large: at most one of them stands above the cap, however fast a client asks.
        if (replay && (ctx.replayPending || ctx.ws.bufferedAmount >= MAX_BUFFERED)) {
          this.send(ctx, { t: 'res', id: frame.id, ok: false, error: REPLAY_BUSY })
          return
        }
        if (replay) ctx.replayPending = true
        const trace = VERDICT_CHANNELS.has(frame.ch) ? this.verdictTrace(ctx, frame.ch, frame.args[0]) : null
        trace?.('requested')
        invokeRemote(frame.ch, frame.args).then(
          (value) => {
            trace?.(value === true ? 'settled' : 'not settled')
            this.send(ctx, { t: 'res', id: frame.id, ok: true, value })
          },
          (err: unknown) => {
            if (trace) {
              trace('failed')
              // A phone reads the journal and reports reply errors into it: broker text stays in the log file.
              logWarn('companion', 'remote verdict failed', err)
            }
            this.send(ctx, {
              t: 'res',
              id: frame.id,
              ok: false,
              error: trace ? 'verdict-failed' : err instanceof Error ? err.message : String(err)
            })
          }
        ).finally(() => {
          if (replay) ctx.replayPending = false
        })
        return
      }
      case 'send':
        if (REMOTE_BLOCKED_CHANNELS.has(frame.ch)) return
        if (frame.ch === 'pty:input') {
          if (this.isUtilityTarget(frame.args[0])) {
            if (!ctx.refusingInput) {
              ctx.refusingInput = true
              logWarn('companion', `pty:input to a utility terminal refused from ${ctx.addr}`)
            }
            return
          }
          ctx.refusingInput = false
        }
        sendRemote(frame.ch, frame.args)
        return
      case 'mode':
        ctx.mode = frame.mode
        return
      case 'hello':
        return // already admitted; ignore
    }
  }

  /** Journals each step of one verdict under the admitted device; never the answer. */
  private verdictTrace(ctx: ClientCtx, channel: string, id: unknown): (outcome: string) => void {
    const approval = typeof id === 'string' && APPROVAL_ID.test(id) ? id : '(invalid id)'
    const device = `device ${ctx.admission!.admissionId} at ${ctx.addr}`
    return (outcome) => this.deps.journal(`companion: verdict ${outcome}: ${channel} ${approval} by ${device}`)
  }

  /** A target that is not a string id cannot be told from a utility terminal, so it is treated as one. */
  private isUtilityTarget(id: unknown): boolean {
    return typeof id !== 'string' || this.deps.isUtilityPty(id)
  }

  private forward(ctx: ClientCtx, channel: string, payload: unknown): void {
    if (!shouldForwardEvent(channel, ctx.mode)) return
    if ((channel === 'pty:data' || channel === 'pty:exit') && this.isUtilityTarget((payload as { id?: unknown } | null)?.id)) return
    if (channel === 'pty:data' && ctx.ws.bufferedAmount > MAX_BUFFERED) {
      // Drop terminal stream frames rather than ballooning memory. Latched
      // per-client, logged once per episode.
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
