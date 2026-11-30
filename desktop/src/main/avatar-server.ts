import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  AVATAR_NOTIFICATION_LEASE_MS,
  AVATAR_PROTOCOL_VERSION,
  AvatarProtocolError,
  MAX_AVATAR_ATTACHMENTS,
  MAX_AVATAR_REQUEST_BYTES,
  parseAvatarAttachRequest,
  parseAvatarDeckFrame,
  parseAvatarDetachRequest,
  parseAvatarInboxSnapshotFrame,
  parseAvatarStateRequest,
  AVATAR_INBOX_COMMAND,
  type AvatarAttachRequest,
  type AvatarCommand,
  type AvatarNotificationStatusFrame
} from '../shared/avatar-protocol'
import { canReplaceDeckNotifications, type AvatarNotificationAvailability } from './avatar-notification-policy'
import type { AvatarInboxAction, AvatarInboxSnapshotFrame, InboxOutcome } from '../shared/avatar-inbox-protocol'
import { validateQuestions } from '../../../shared/approval'
import type { AvatarRunCertificate } from './avatar-certificate'
import type { TcpEndpoint } from './avatar-socket-owner'
import { AvatarState, type AvatarDeckIdentity } from '../shared/avatar-state'
import { logInfo, reportError } from './log'

export { MAX_AVATAR_REQUEST_BYTES }
export const AVATAR_BIND_TIMEOUT_MS = 5_000
export const AVATAR_COMMAND_RESULT_TIMEOUT_MS = 3_000

export interface AvatarServerOptions {
  avatarRunId: string
  certificate: AvatarRunCertificate
  state: AvatarState
  token: string
  allowedBrokerUrls?(): readonly string[]
  port?: number
  bindTimeoutMs?: number
  commandResultTimeoutMs?: number
  report?: typeof reportError
  info?: typeof logInfo
  inbox?: AvatarInboxSink
  /** Without it, a3_notify_replace is never negotiated. */
  notificationAvailability?(): AvatarNotificationAvailability
  deckThemeChanged?(): void
  /** Replaces the hub, so a test observes what the routes ask of it without a WebSocket client. */
  createHub?(options: AvatarSocketHubOptions): AvatarSocketHub
}

/** Where the snapshots of an a3_inbox Deck land; cleared when its socket goes away, detached when the Deck detaches. */
export interface AvatarInboxSink {
  receive(identity: AvatarDeckIdentity, frame: AvatarInboxSnapshotFrame): void
  clear(identity: AvatarDeckIdentity): void
  detach(identity: AvatarDeckIdentity): void
}

export interface AvatarAttachedDeck extends AvatarAttachRequest {}

export interface AvatarCommandResult {
  requestId: string
  ok: boolean
  error?: string
  outcome?: InboxOutcome
  reason?: string
}

export interface AvatarServer {
  readonly host: string
  readonly port: number
  attachedDecks(): AvatarAttachedDeck[]
  sweepDeadDecks(isAlive: (pid: number) => boolean): void
  focusDeck(identity: AvatarDeckIdentity, command: AvatarCommand): Promise<AvatarCommandResult>
  sendInboxAction(identity: AvatarDeckIdentity, action: AvatarInboxAction): Promise<AvatarCommandResult>
  isDeckBound(identity: AvatarDeckIdentity): boolean
  /** The Deck-side port of the Deck's open bound WebSocket, or null. */
  boundRemotePort(identity: AvatarDeckIdentity): number | null
  /** Recomputes the status of every socket that negotiated a3_notify_replace and sends the ones that changed. */
  refreshNotificationStatus(): void
  close(): Promise<void>
}

class AvatarRequestError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>
  ) {
    super(String(body.error ?? 'invalid_request'))
  }
}

interface AvatarServerErrorEmitter {
  on(event: 'error', listener: (error: Error) => void): unknown
}

interface PendingAvatarCommand {
  resolve(result: AvatarCommandResult): void
  reject(error: Error): void
  timeout: ReturnType<typeof setTimeout>
}

export interface AvatarDeckSocket {
  readonly readyState: number
  send(data: string, callback?: (error?: Error) => void): void
  close(code: number, reason: string): void
  on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface AvatarSocketHubOptions {
  isAttached(identity: AvatarDeckIdentity): boolean
  /** The scope generation of an a3_inbox attachment; undefined when the Deck did not negotiate a3_inbox. */
  inboxGeneration?(identity: AvatarDeckIdentity): number | undefined
  inbox?: AvatarInboxSink
  /** Present only when a3_notify_replace can be negotiated: the sink exists and the availability is readable. */
  notification?: {
    avatarRunId: string
    /** The scope generation of an a3_notify_replace attachment; undefined when the Deck did not negotiate it. */
    generation(identity: AvatarDeckIdentity): number | undefined
    availability(): AvatarNotificationAvailability
  }
  report: typeof reportError
  bindTimeoutMs: number
  commandResultTimeoutMs: number
}

export interface AvatarSocketHub {
  /** `remotePort` is the Deck-side TCP port of the upgraded connection, null when the transport has none. */
  accept(socket: AvatarDeckSocket, remotePort: number | null): void
  focusDeck(identity: AvatarDeckIdentity, command: AvatarCommand): Promise<AvatarCommandResult>
  sendInboxAction(identity: AvatarDeckIdentity, action: AvatarInboxAction): Promise<AvatarCommandResult>
  detach(identity: AvatarDeckIdentity): void
  isDeckBound(identity: AvatarDeckIdentity): boolean
  boundRemotePort(identity: AvatarDeckIdentity): number | null
  refreshNotificationStatus(): void
  /** A fresh status, changed or not, for the Deck's bound socket: the heartbeat that renews the Deck's lease. */
  renewNotificationStatus(identity: AvatarDeckIdentity): void
  revokeNotificationStatuses(): void
}

interface NotificationBindingState {
  generation: number
  seq: number
  projectionReady: boolean
  replace: boolean | null
}

interface BoundAvatarSocket {
  ws: AvatarDeckSocket
  identity: AvatarDeckIdentity
  pending: Map<string, PendingAvatarCommand>
  remotePort: number | null
  inboxSeq: number
  inboxRefusal: string | null
  notify: NotificationBindingState | null
}

/**
 * The two ends of a bound Deck's WebSocket as netstat names them, Deck side
 * first: the owner read on the local end is the Deck process. Null while the
 * Deck has no open bound socket.
 */
export function deckSocketEndpoints(
  server: Pick<AvatarServer, 'port' | 'boundRemotePort'>,
  identity: AvatarDeckIdentity
): { local: TcpEndpoint; remote: TcpEndpoint } | null {
  const deckPort = server.boundRemotePort(identity)
  if (deckPort === null) return null
  return { local: { address: '127.0.0.1', port: deckPort }, remote: { address: '127.0.0.1', port: server.port } }
}

export function observeAvatarRequest(request: Promise<void>, report: typeof reportError): void {
  void request.catch((error: unknown) => report('avatar-server', 'request failed', error))
}

export function installAvatarServerErrorReporter(server: AvatarServerErrorEmitter, report: typeof reportError): void {
  server.on('error', (error) => report('avatar-server', 'server error', error))
}

/** The scope generation inbox frames must carry, or undefined when the attachment did not negotiate a3_inbox. */
export function inboxGenerationOf(deck: AvatarAttachedDeck | undefined): number | undefined {
  return deck?.capabilities?.includes('a3_inbox') ? deck.context?.scope_generation : undefined
}

/**
 * The state goes first: the hub and inbox callbacks refresh the face, whose
 * listing must already omit the Deck. A refused state step (a live Deck) stops
 * the detach.
 */
export function detachDeckInOrder(steps: { state(): boolean; hub(): void; inbox(): void }): boolean {
  if (!steps.state()) return false
  steps.hub()
  steps.inbox()
  return true
}

/** The scope generation a status must carry, or undefined when the attachment did not negotiate a3_notify_replace. */
export function notificationGenerationOf(deck: AvatarAttachedDeck | undefined): number | undefined {
  return deck?.capabilities?.includes('a3_notify_replace') && deck.capabilities.includes('a3_inbox') ? deck.context?.scope_generation : undefined
}

function deckKey(identity: AvatarDeckIdentity): string {
  return JSON.stringify([identity.deckRunId, identity.broker_url])
}

function brokerAllowed(allowedBrokerUrls: readonly string[], brokerUrl: string): boolean {
  return allowedBrokerUrls.includes(brokerUrl)
}

function sameBearerToken(authorization: string | undefined, token: string): boolean {
  if (!authorization?.startsWith('Bearer ')) return false
  const provided = Buffer.from(authorization.slice('Bearer '.length))
  const expected = Buffer.from(token)
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/** An explicit length: without it, bun 1.4.0 hands the client of a refused request a body it cannot parse. */
function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
  response.end(payload)
}

function contentLengthExceedsLimit(request: IncomingMessage): boolean {
  const header = request.headers['content-length']
  if (typeof header !== 'string') return false
  const length = Number(header)
  return Number.isSafeInteger(length) && length > MAX_AVATAR_REQUEST_BYTES
}

function readJson(request: IncomingMessage): Promise<unknown> {
  if (contentLengthExceedsLimit(request)) {
    return Promise.reject(new AvatarRequestError(413, { error: 'payload_too_large' }))
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      reject(error)
    }

    request.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_AVATAR_REQUEST_BYTES) {
        fail(new AvatarRequestError(413, { error: 'payload_too_large' }))
        return
      }
      chunks.push(chunk)
    })
    request.on('aborted', () => fail(new AvatarRequestError(400, { error: 'invalid_request' })))
    request.on('error', fail)
    request.on('end', () => {
      if (settled) return
      try {
        settled = true
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        reject(new AvatarRequestError(400, { error: 'invalid_request' }))
      }
    })
  })
}

export async function startAvatarServer(options: AvatarServerOptions): Promise<AvatarServer> {
  const attached = new Map<string, AvatarAttachedDeck>()
  // Outlives a context-free reattach, which would otherwise reset the floor a lower generation is refused against.
  const highestGeneration = new Map<string, number>()
  const sockets = new Set<WebSocket>()
  const report = options.report ?? reportError
  const info = options.info ?? logInfo
  const bindTimeoutMs = options.bindTimeoutMs ?? AVATAR_BIND_TIMEOUT_MS
  const commandResultTimeoutMs = options.commandResultTimeoutMs ?? AVATAR_COMMAND_RESULT_TIMEOUT_MS

  const reject = (response: ServerResponse, status: number, body: Record<string, unknown>, message: string): void => {
    report('avatar-server', message)
    sendJson(response, status, body)
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.headers.origin !== undefined) {
      reject(response, 403, { error: 'origin_not_allowed' }, 'rejected Avatar request with an Origin header')
      return
    }
    if (!sameBearerToken(request.headers.authorization, options.token)) {
      reject(response, 401, { error: 'unauthorized' }, 'rejected unauthorized Avatar request')
      return
    }
    if (request.method !== 'POST') {
      reject(response, 404, { error: 'not_found' }, 'rejected Avatar request for an unknown route')
      return
    }

    try {
      const body = await readJson(request)
      if (request.url === '/attach') {
        const attach = parseAvatarAttachRequest(body)
        const allowedBroker = brokerAllowed(options.allowedBrokerUrls?.() ?? [], attach.broker_url)
        if (attach.context && !allowedBroker) {
          reject(
            response,
            403,
            { error: 'broker_not_allowed' },
            'rejected Avatar context for a broker not authorized by Avatar main'
          )
          return
        }
        const requested = allowedBroker ? (attach.capabilities ?? []) : []
        const withContext = requested.includes('a3_context') ? requested : requested.filter((capability) => capability !== 'a3_inbox')
        const notifyReplace =
          attach.context !== undefined &&
          requested.includes('a3_context') &&
          requested.includes('a3_inbox') &&
          options.inbox !== undefined &&
          options.notificationAvailability !== undefined
        const capabilities = notifyReplace ? withContext : withContext.filter((capability) => capability !== 'a3_notify_replace')
        const key = deckKey(attach)
        if (!attached.has(key) && attached.size >= MAX_AVATAR_ATTACHMENTS) {
          reject(response, 409, { error: 'too_many_attached_decks' }, 'rejected Avatar attachment limit')
          return
        }
        const previous = attached.get(key)
        if (previous && previous.deckPid !== attach.deckPid) {
          reject(response, 409, { error: 'deck_pid_mismatch' }, 'rejected Avatar attachment from another process for an attached Deck')
          return
        }
        const highest = highestGeneration.get(key)
        if (attach.context && highest !== undefined && attach.context.scope_generation < highest) {
          reject(response, 409, { error: 'stale_scope_generation' }, 'rejected Avatar attachment with an older scope generation')
          return
        }
        if (!previous) {
          options.state.receiveSnapshot({
            identity: { deckRunId: attach.deckRunId, broker_url: attach.broker_url },
            counters: { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0 },
            unread: 0
          })
        }
        attached.set(key, { ...attach, ...(attach.capabilities === undefined ? {} : { capabilities }) })
        if (attach.context) highestGeneration.set(key, Math.max(highest ?? 0, attach.context.scope_generation))
        if (previous && previous.context?.scope_generation !== attach.context?.scope_generation) {
          const identity = { deckRunId: attach.deckRunId, broker_url: attach.broker_url }
          options.inbox?.clear(identity)
          options.inbox?.detach(identity)
        }
        if (previous) hub.refreshNotificationStatus()
        if (previous?.theme !== attach.theme) options.deckThemeChanged?.()
        sendJson(response, 200, {
          ok: true,
          protocol_version: AVATAR_PROTOCOL_VERSION,
          avatarRunId: options.avatarRunId,
          ...(capabilities.length === 0 ? {} : { capabilities })
        })
        return
      }
      if (request.url === '/detach') {
        const identity = parseAvatarDetachRequest(body)
        const key = deckKey(identity)
        const detached = attached.delete(key)
        highestGeneration.delete(key)
        detachDeckInOrder({
          state: () => {
            options.state.detach(identity)
            return true
          },
          hub: () => hub.detach(identity),
          inbox: () => options.inbox?.detach(identity)
        })
        sendJson(response, 200, { ok: true, detached })
        return
      }
      if (request.url === '/state') {
        const snapshot = parseAvatarStateRequest(body)
        if (!attached.has(deckKey(snapshot.identity))) {
          reject(response, 409, { error: 'deck_not_attached' }, 'rejected state for an unattached Deck')
          return
        }
        options.state.receiveSnapshot(snapshot)
        hub.renewNotificationStatus(snapshot.identity)
        sendJson(response, 200, { ok: true })
        return
      }
      reject(response, 404, { error: 'not_found' }, 'rejected Avatar request for an unknown route')
    } catch (error) {
      if (error instanceof AvatarProtocolError && error.code === 'unsupported_protocol_version') {
        reject(
          response,
          409,
          {
            error: 'unsupported_protocol_version',
            protocol_version: AVATAR_PROTOCOL_VERSION,
            supported_protocol_versions: [AVATAR_PROTOCOL_VERSION],
            avatarRunId: options.avatarRunId
          },
          error.message
        )
        return
      }
      if (error instanceof AvatarRequestError) {
        reject(response, error.status, error.body, error.message)
        return
      }
      reject(response, 400, { error: 'invalid_request' }, error instanceof Error ? error.message : 'invalid Avatar request')
    }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AVATAR_REQUEST_BYTES })
  const hub = (options.createHub ?? createAvatarSocketHub)({
    isAttached: (identity) => attached.has(deckKey(identity)),
    inboxGeneration: (identity) => inboxGenerationOf(attached.get(deckKey(identity))),
    ...(options.inbox ? { inbox: options.inbox } : {}),
    ...(options.inbox && options.notificationAvailability
      ? {
          notification: {
            avatarRunId: options.avatarRunId,
            generation: (identity: AvatarDeckIdentity) => notificationGenerationOf(attached.get(deckKey(identity))),
            availability: options.notificationAvailability
          }
        }
      : {}),
    report,
    bindTimeoutMs,
    commandResultTimeoutMs
  })

  const server: Server = createServer(
    { cert: options.certificate.certPem, key: options.certificate.keyPem },
    (request, response) => {
      observeAvatarRequest(handle(request, response), report)
    }
  )
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (request.url !== '/ws') {
      report('avatar-server', 'rejected Avatar WebSocket request for an unknown route')
      socket.destroy()
      return
    }
    if (request.headers.origin !== undefined) {
      report('avatar-server', 'rejected Avatar WebSocket request with an Origin header')
      socket.destroy()
      return
    }
    if (!sameBearerToken(request.headers.authorization, options.token)) {
      report('avatar-server', 'rejected unauthorized Avatar WebSocket request')
      socket.destroy()
      return
    }
    const remotePort = (socket as Duplex & { remotePort?: number }).remotePort ?? null
    wss.handleUpgrade(request, socket, head, (webSocket) => {
      sockets.add(webSocket)
      webSocket.on('close', () => sockets.delete(webSocket))
      hub.accept(webSocket, remotePort)
    })
  })

  return new Promise((resolve, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      installAvatarServerErrorReporter(server, report)
      const address = server.address()
      if (!address || typeof address === 'string') {
        rejectListen(new Error('Avatar server has no TCP address'))
        return
      }
      resolve({
        host: address.address,
        port: address.port,
        attachedDecks: () => [...attached.values()].map((deck) => ({ ...deck })),
        sweepDeadDecks: (isAlive) => {
          for (const deck of options.state.summary().decks) {
            if (!deck.suspect) continue
            const attachedDeck = attached.get(deckKey(deck.identity))
            if (!attachedDeck) continue
            const removed = detachDeckInOrder({
              state: () => options.state.removeDeadDeck(deck.identity, !isAlive(attachedDeck.deckPid)),
              hub: () => {
                attached.delete(deckKey(deck.identity))
                highestGeneration.delete(deckKey(deck.identity))
                hub.detach(deck.identity)
              },
              inbox: () => options.inbox?.detach(deck.identity)
            })
            if (removed) {
              // Origin plus a short hash, never the URL: it may carry a signed query the log redactor does not know,
              // and two attachments of one Deck run can differ only by path.
              const brokerHash = createHash('sha256').update(deck.identity.broker_url).digest('hex').slice(0, 8)
              info(
                'avatar-server',
                `removed dead Deck ${deck.identity.deckRunId} (broker ${new URL(deck.identity.broker_url).origin} #${brokerHash}, pid ${attachedDeck.deckPid})`
              )
            }
          }
        },
        focusDeck: hub.focusDeck,
        sendInboxAction: hub.sendInboxAction,
        isDeckBound: hub.isDeckBound,
        boundRemotePort: hub.boundRemotePort,
        refreshNotificationStatus: hub.refreshNotificationStatus,
        close: () =>
          new Promise((resolveClose, rejectClose) => {
            hub.revokeNotificationStatuses()
            for (const socket of sockets) socket.terminate()
            server.close((serverError) => {
              wss.close((wssError) => {
                const error = serverError ?? wssError
                if (error) rejectClose(error)
                else resolveClose()
              })
            })
          })
      })
    })
  })
}

export function createAvatarSocketHub(options: AvatarSocketHubOptions): AvatarSocketHub {
  const boundSockets = new Map<string, BoundAvatarSocket>()
  const { report, bindTimeoutMs, commandResultTimeoutMs } = options
  // One trace per failing episode: every /state renews the status, so a provider that keeps throwing would trace each heartbeat.
  let availabilityFailing = false

  const isCurrent = (bound: BoundAvatarSocket): boolean => boundSockets.get(deckKey(bound.identity)) === bound

  const statusReplace = (bound: BoundAvatarSocket): boolean => {
    const notify = bound.notify
    const configuration = options.notification
    if (!notify || !configuration || !isCurrent(bound) || bound.ws.readyState !== WebSocket.OPEN) return false
    if (configuration.generation(bound.identity) !== notify.generation) return false
    try {
      const replace = canReplaceDeckNotifications(configuration.availability(), notify.projectionReady)
      availabilityFailing = false
      return replace
    } catch (error) {
      if (!availabilityFailing) report('avatar-server', 'the notification availability could not be read', error)
      availabilityFailing = true
      return false
    }
  }

  const sendStatus = (bound: BoundAvatarSocket, replace: boolean): void => {
    const notify = bound.notify
    const configuration = options.notification
    if (!notify || !configuration) return
    notify.seq += 1
    notify.replace = replace
    const frame: AvatarNotificationStatusFrame = {
      type: 'notification_status',
      protocol_version: AVATAR_PROTOCOL_VERSION,
      avatarRunId: configuration.avatarRunId,
      deckRunId: bound.identity.deckRunId,
      broker_url: bound.identity.broker_url,
      scope_generation: notify.generation,
      seq: notify.seq,
      replace,
      lease_ms: AVATAR_NOTIFICATION_LEASE_MS
    }
    try {
      bound.ws.send(JSON.stringify(frame), (error) => {
        if (error) report('avatar-server', 'a notification status could not be sent', error)
      })
    } catch (error) {
      report('avatar-server', 'a notification status could not be sent', error)
    }
  }

  const publishStatus = (bound: BoundAvatarSocket, always: boolean): void => {
    if (!bound.notify) return
    const replace = statusReplace(bound)
    if (always || replace !== bound.notify.replace) sendStatus(bound, replace)
  }

  const withdrawProjection = (bound: BoundAvatarSocket): void => {
    if (!bound.notify?.projectionReady) return
    bound.notify.projectionReady = false
    publishStatus(bound, false)
  }

  const releaseBoundSocket = (bound: BoundAvatarSocket, error: Error): void => {
    if (isCurrent(bound)) {
      boundSockets.delete(deckKey(bound.identity))
      options.inbox?.clear(bound.identity)
    }
    bound.notify = null
    for (const pending of bound.pending.values()) {
      clearTimeout(pending.timeout)
      pending.reject(error)
    }
    bound.pending.clear()
  }

  const unbind = (bound: BoundAvatarSocket, code: number, reason: string, error: Error): void => {
    if (bound.notify) sendStatus(bound, false)
    releaseBoundSocket(bound, error)
    bound.ws.close(code, reason)
  }

  const detach = (identity: AvatarDeckIdentity): void => {
    const bound = boundSockets.get(deckKey(identity))
    if (bound) unbind(bound, 4410, 'detached', new Error('Avatar Deck detached'))
  }

  const closeSocket = (socket: AvatarDeckSocket, code: number, reason: string, message: string, error?: unknown): void => {
    report('avatar-server', message, error)
    socket.close(code, reason)
  }

  const refuseInboxSnapshot = (bound: BoundAvatarSocket, message: string, error?: unknown): void => {
    if (bound.inboxRefusal === message) return
    bound.inboxRefusal = message
    report('avatar-server', message, error)
  }

  // A refused snapshot is dropped and the previous one kept: the socket also carries focus and open_question.
  const receiveInboxSnapshot = (bound: BoundAvatarSocket, input: unknown): void => {
    if (!isCurrent(bound)) return
    const generation = options.inboxGeneration?.(bound.identity)
    if (generation === undefined || !options.inbox) {
      refuseInboxSnapshot(bound, 'ignored an inbox snapshot from a Deck that did not negotiate a3_inbox')
      withdrawProjection(bound)
      return
    }
    let frame: AvatarInboxSnapshotFrame
    try {
      frame = parseAvatarInboxSnapshotFrame(input, validateQuestions)
    } catch (error) {
      refuseInboxSnapshot(bound, 'ignored an invalid inbox snapshot', error)
      withdrawProjection(bound)
      return
    }
    if (frame.deckRunId !== bound.identity.deckRunId || frame.broker_url !== bound.identity.broker_url) {
      refuseInboxSnapshot(bound, 'ignored an inbox snapshot addressed to another Deck')
      withdrawProjection(bound)
      return
    }
    if (frame.scope_generation !== generation) {
      refuseInboxSnapshot(bound, 'ignored an inbox snapshot from another scope generation')
      withdrawProjection(bound)
      return
    }
    if (frame.seq <= bound.inboxSeq) return
    bound.inboxSeq = frame.seq
    bound.inboxRefusal = null
    try {
      options.inbox.receive(bound.identity, frame)
    } catch (error) {
      report('avatar-server', 'the inbox could not take a snapshot', error)
      withdrawProjection(bound)
      return
    }
    if (!bound.notify || !isCurrent(bound)) return
    bound.notify.projectionReady = frame.truncated.approvals === 0 && frame.truncated.messages === 0
    publishStatus(bound, false)
  }

  const accept = (socket: AvatarDeckSocket, remotePort: number | null): void => {
    let bound: BoundAvatarSocket | undefined
    const bindDeadline = setTimeout(() => {
      if (!bound) closeSocket(socket, 4408, 'bind timeout', 'rejected Avatar WebSocket bind timeout')
    }, bindTimeoutMs)

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        closeSocket(socket, 4400, 'invalid frame', 'rejected invalid Avatar WebSocket frame')
        return
      }

      let input: unknown
      try {
        const text = Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : data instanceof ArrayBuffer
            ? Buffer.from(data).toString('utf8')
            : data.toString('utf8')
        input = JSON.parse(text) as unknown
      } catch (error) {
        closeSocket(socket, 4400, 'invalid frame', 'rejected invalid Avatar WebSocket frame', error)
        return
      }

      if (!bound && input && typeof input === 'object' && !Array.isArray(input) && (input as { type?: unknown }).type === 'command') {
        closeSocket(socket, 4401, 'bind required', 'rejected Avatar command before bind')
        return
      }

      if (bound && input && typeof input === 'object' && !Array.isArray(input) && (input as { type?: unknown }).type === 'inbox_snapshot') {
        receiveInboxSnapshot(bound, input)
        return
      }

      let frame: ReturnType<typeof parseAvatarDeckFrame>
      try {
        frame = parseAvatarDeckFrame(input)
      } catch (error) {
        const closeCode = error instanceof AvatarProtocolError && error.code === 'unsupported_protocol_version' ? 4409 : 4400
        closeSocket(
          socket,
          closeCode,
          closeCode === 4409 ? 'unsupported version' : 'invalid frame',
          error instanceof Error ? error.message : 'rejected invalid Avatar WebSocket frame',
          error
        )
        return
      }

      if (!bound) {
        if (frame.type !== 'bind') {
          closeSocket(socket, 4401, 'bind required', 'rejected Avatar WebSocket frame before bind')
          return
        }
        if (!options.isAttached(frame)) {
          closeSocket(socket, 4403, 'Deck not attached', 'rejected Avatar WebSocket bind for an unattached Deck')
          return
        }
        clearTimeout(bindDeadline)
        const current: BoundAvatarSocket = {
          ws: socket,
          identity: { deckRunId: frame.deckRunId, broker_url: frame.broker_url },
          pending: new Map(),
          remotePort,
          inboxSeq: 0,
          inboxRefusal: null,
          notify: null
        }
        bound = current
        const previous = boundSockets.get(deckKey(current.identity))
        if (previous) {
          report('avatar-server', 'replaced the Avatar WebSocket of a Deck that bound again')
          unbind(previous, 4410, 'superseded', new Error('Avatar Deck WebSocket superseded'))
        }
        boundSockets.set(deckKey(current.identity), current)
        socket.send(JSON.stringify({ type: 'bound' }))
        const notifyGeneration = options.notification?.generation(current.identity)
        if (notifyGeneration !== undefined) {
          current.notify = { generation: notifyGeneration, seq: 0, projectionReady: false, replace: null }
          sendStatus(current, false)
        }
        return
      }

      if (frame.type !== 'command_result') {
        closeSocket(socket, 4400, 'invalid frame', 'rejected a second Avatar WebSocket bind on a bound socket')
        return
      }
      const pending = bound.pending.get(frame.requestId)
      if (!pending) {
        report('avatar-server', 'ignored an Avatar command result with an unknown or expired requestId')
        return
      }
      bound.pending.delete(frame.requestId)
      clearTimeout(pending.timeout)
      const result: AvatarCommandResult = {
        requestId: frame.requestId,
        ok: frame.ok,
        ...(frame.error === undefined ? {} : { error: frame.error }),
        ...(frame.outcome === undefined ? {} : { outcome: frame.outcome }),
        ...(frame.reason === undefined ? {} : { reason: frame.reason })
      }
      pending.resolve(result)
    })

    socket.on('close', () => {
      clearTimeout(bindDeadline)
      if (bound) releaseBoundSocket(bound, new Error('Avatar Deck WebSocket disconnected'))
    })
    socket.on('error', (error) => report('avatar-server', 'Avatar WebSocket error', error))
  }

  const sendCommand = (identity: AvatarDeckIdentity, payload: Record<string, unknown>): Promise<AvatarCommandResult> => {
    if (!options.isAttached(identity)) return Promise.reject(new Error('Avatar Deck is not attached'))
    const bound = boundSockets.get(deckKey(identity))
    if (!bound || bound.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Avatar Deck is not bound'))
    }

    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        bound.pending.delete(requestId)
        reject(new Error('Avatar command result timed out'))
      }, commandResultTimeoutMs)
      bound.pending.set(requestId, { resolve, reject, timeout })
      try {
        bound.ws.send(
          JSON.stringify({ type: 'command', requestId, ...payload, deckRunId: identity.deckRunId, broker_url: identity.broker_url }),
          (error) => {
            if (!error) return
            const pending = bound.pending.get(requestId)
            if (!pending) return
            bound.pending.delete(requestId)
            clearTimeout(pending.timeout)
            pending.reject(error)
          }
        )
      } catch (error) {
        const pending = bound.pending.get(requestId)
        if (!pending) return
        bound.pending.delete(requestId)
        clearTimeout(pending.timeout)
        pending.reject(error instanceof Error ? error : new Error('Avatar command could not be sent'))
      }
    })
  }

  const focusDeck = (identity: AvatarDeckIdentity, command: AvatarCommand): Promise<AvatarCommandResult> =>
    sendCommand(identity, { command })

  const sendInboxAction = (identity: AvatarDeckIdentity, action: AvatarInboxAction): Promise<AvatarCommandResult> => {
    if (options.inboxGeneration?.(identity) === undefined) {
      return Promise.reject(new Error('Avatar Deck did not negotiate a3_inbox'))
    }
    return sendCommand(identity, { command: AVATAR_INBOX_COMMAND, inbox: action })
  }

  const isDeckBound = (identity: AvatarDeckIdentity): boolean =>
    boundSockets.get(deckKey(identity))?.ws.readyState === WebSocket.OPEN

  const boundRemotePort = (identity: AvatarDeckIdentity): number | null => {
    const bound = boundSockets.get(deckKey(identity))
    return bound && bound.ws.readyState === WebSocket.OPEN ? bound.remotePort : null
  }

  const refreshNotificationStatus = (): void => {
    for (const bound of boundSockets.values()) publishStatus(bound, false)
  }

  const renewNotificationStatus = (identity: AvatarDeckIdentity): void => {
    const bound = boundSockets.get(deckKey(identity))
    if (bound) publishStatus(bound, true)
  }

  const revokeNotificationStatuses = (): void => {
    for (const bound of boundSockets.values()) {
      if (bound.notify) sendStatus(bound, false)
    }
  }

  return {
    accept,
    focusDeck,
    sendInboxAction,
    detach,
    isDeckBound,
    boundRemotePort,
    refreshNotificationStatus,
    renewNotificationStatus,
    revokeNotificationStatuses
  }
}
