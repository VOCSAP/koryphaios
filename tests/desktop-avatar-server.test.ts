import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { generateAvatarRunCertificate } from '../desktop/src/main/avatar-certificate.ts'
import { createAvatarInboxService } from '../desktop/src/main/avatar-inbox-service.ts'
import { initDeckLog } from '../desktop/src/main/log.ts'
import type { AvatarNotificationAvailability } from '../desktop/src/main/avatar-notification-policy.ts'
import {
  createAvatarSocketHub,
  deckSocketEndpoints,
  detachDeckInOrder,
  notificationGenerationOf,
  inboxGenerationOf,
  installAvatarServerErrorReporter,
  MAX_AVATAR_REQUEST_BYTES,
  observeAvatarRequest,
  startAvatarServer,
  type AvatarDeckSocket,
  type AvatarInboxSink,
  type AvatarServer,
  type AvatarSocketHub,
  type AvatarSocketHubOptions
} from '../desktop/src/main/avatar-server.ts'
import { AvatarState } from '../desktop/src/shared/avatar-state.ts'
import { MAX_AVATAR_ATTACHMENTS, MAX_AVATAR_COUNTER, resolveAvatarBubbleTheme } from '../desktop/src/shared/avatar-protocol.ts'

const certificate = generateAvatarRunCertificate()
const token = 'avatar-test-token'
const attach = {
  protocol_version: 1,
  deckRunId: 'deck-run-1',
  deckPid: 4242,
  broker_url: 'http://127.0.0.1:7899',
  projectDir: 'C:/work/example',
  deckName: 'Example'
}

interface AvatarResponse {
  status: number
  body: Record<string, unknown>
}

async function openServer(
  options: {
    allowedBrokerUrls?: readonly string[]
    inbox?: AvatarInboxSink
    notificationAvailability?: () => AvatarNotificationAvailability
    deckThemeChanged?: () => void
    info?: (scope: string, message: string) => void
    createHub?: (hubOptions: AvatarSocketHubOptions) => AvatarSocketHub
  } = {}
): Promise<{ server: AvatarServer; state: AvatarState; reports: string[]; setNow(now: number): void }> {
  let now = 0
  const state = new AvatarState({ now: () => now })
  const reports: string[] = []
  const server = await startAvatarServer({
    avatarRunId: 'avatar-run-1',
    certificate: await certificate,
    state,
    token,
    report: (_scope, message) => reports.push(message),
    allowedBrokerUrls: () => options.allowedBrokerUrls ?? [attach.broker_url],
    ...(options.inbox ? { inbox: options.inbox } : {}),
    ...(options.notificationAvailability ? { notificationAvailability: options.notificationAvailability } : {}),
    ...(options.deckThemeChanged ? { deckThemeChanged: options.deckThemeChanged } : {}),
    ...(options.info ? { info: options.info } : {}),
    ...(options.createHub ? { createHub: options.createHub } : {})
  })
  return { server, state, reports, setNow: (next) => { now = next } }
}

test('reports a rejected Avatar request handler', async () => {
  const reports: string[] = []
  observeAvatarRequest(Promise.reject(new Error('handler failed')), (_scope, message) => reports.push(message))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(reports).toEqual(['request failed'])
})

test('reports an Avatar server error after it has started', () => {
  const reports: string[] = []
  const server = new EventEmitter()
  installAvatarServerErrorReporter(server, (_scope, message) => reports.push(message))
  server.emit('error', new Error('listener failed'))
  expect(reports).toEqual(['server error'])
})

function post(
  server: AvatarServer,
  path: string,
  body: string,
  options: { token?: string; origin?: string } = {}
): Promise<AvatarResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token ?? token}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body))
    }
    if (options.origin !== undefined) headers.origin = options.origin

    const client = request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        path,
        method: 'POST',
        rejectUnauthorized: false,
        headers
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          })
        })
      }
    )
    client.on('error', reject)
    client.end(body)
  })
}

function postChunked(server: AvatarServer, path: string, body: string): Promise<AvatarResponse> {
  return new Promise((resolve, reject) => {
    const halfway = Math.floor(body.length / 2)
    const first = body.slice(0, halfway)
    const second = body.slice(halfway)
    const socket = connect({ host: '127.0.0.1', port: server.port, rejectUnauthorized: false }, () => {
      socket.write([
        `POST ${path} HTTP/1.1`,
        'Host: 127.0.0.1',
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        'Connection: close',
        '',
        Buffer.byteLength(first).toString(16),
        first,
        Buffer.byteLength(second).toString(16),
        second,
        '0',
        '',
        ''
      ].join('\r\n'))
    })
    let response = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      response += chunk
    })
    socket.on('end', () => {
      const divider = response.indexOf('\r\n\r\n')
      const status = /^HTTP\/1\.1 (\d{3})/.exec(response)?.[1]
      if (divider < 0 || !status) {
        reject(new Error('Avatar server returned an invalid HTTP response'))
        return
      }
      resolve({
        status: Number(status),
        body: JSON.parse(response.slice(divider + 4)) as Record<string, unknown>
      })
    })
    socket.on('error', reject)
  })
}

function postHeadersOnly(server: AvatarServer, path: string, contentLength: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = connect({ host: '127.0.0.1', port: server.port, rejectUnauthorized: false }, () => {
      socket.write([
        `POST ${path} HTTP/1.1`,
        'Host: 127.0.0.1',
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        `Content-Length: ${contentLength}`,
        'Connection: close',
        '',
        ''
      ].join('\r\n'))
    })
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('Avatar server did not reject oversized Content-Length before the request body'))
    }, 1_000)
    socket.setEncoding('utf8')
    socket.once('data', (response: string) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.destroy()
      const status = /^HTTP\/1\.1 (\d{3})/.exec(response)?.[1]
      if (!status) {
        reject(new Error('Avatar server returned an invalid HTTP response'))
        return
      }
      resolve(Number(status))
    })
    socket.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
  })
}

test('attaches one Deck per identity, receives state, and makes detach idempotent', async () => {
  const { server, state } = await openServer()
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toEqual({
      status: 200,
      body: { ok: true, protocol_version: 1, avatarRunId: 'avatar-run-1' }
    })

    expect(await post(server, '/state', JSON.stringify({
      identity: { deckRunId: attach.deckRunId, broker_url: attach.broker_url },
      counters: { working: 2, idle: 1, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0 },
      unread: 3
    }))).toEqual({ status: 200, body: { ok: true } })
    expect(state.summary()).toMatchObject({
      face: 'courrier',
      counters: { working: 2, idle: 1 },
      unread: 3
    })

    expect(await post(server, '/attach', JSON.stringify({ ...attach, deckName: 'Renamed' }))).toMatchObject({
      status: 200
    })
    expect(server.attachedDecks()).toEqual([{ ...attach, deckName: 'Renamed' }])

    expect(await post(server, '/detach', JSON.stringify({
      deckRunId: attach.deckRunId,
      broker_url: attach.broker_url
    }))).toEqual({ status: 200, body: { ok: true, detached: true } })
    expect(await post(server, '/detach', JSON.stringify({
      deckRunId: attach.deckRunId,
      broker_url: attach.broker_url
    }))).toEqual({ status: 200, body: { ok: true, detached: false } })
    expect(state.summary().face).toBe('seul')
  } finally {
    await server.close()
  }
})

test('keeps the Deck theme on its attachment and signals only an attach that sets or changes it', async () => {
  let signals = 0
  const { server } = await openServer({ deckThemeChanged: () => { signals += 1 } })
  try {
    expect((await post(server, '/attach', JSON.stringify(attach))).status).toBe(200)
    expect(signals, 'an older Deck sends no theme').toBe(0)
    expect((await post(server, '/attach', JSON.stringify({ ...attach, theme: 'light' }))).status).toBe(200)
    expect(signals).toBe(1)
    expect(server.attachedDecks()).toEqual([{ ...attach, theme: 'light' }])
    expect((await post(server, '/attach', JSON.stringify({ ...attach, theme: 'light' }))).status).toBe(200)
    expect(signals, 'same theme again').toBe(1)
    expect((await post(server, '/attach', JSON.stringify({ ...attach, theme: 'dark' }))).status).toBe(200)
    expect(signals).toBe(2)
    expect((await post(server, '/attach', JSON.stringify({ ...attach, theme: 'purple' }))).status).toBe(400)
    expect(server.attachedDecks()).toEqual([{ ...attach, theme: 'dark' }])
    expect(signals, 'a refused attach signals nothing').toBe(2)
  } finally {
    await server.close()
  }
})

test('signals the first explicit theme of each new Deck identity, once that Deck is already attached', async () => {
  const seen: Array<Array<{ deckRunId: string; theme?: string }>> = []
  let observe: () => Array<{ deckRunId: string; theme?: string }> = () => []
  const { server } = await openServer({ deckThemeChanged: () => { seen.push(observe()) } })
  observe = () => server.attachedDecks().map((deck) => ({ deckRunId: deck.deckRunId, ...(deck.theme === undefined ? {} : { theme: deck.theme }) }))
  try {
    expect((await post(server, '/attach', JSON.stringify({ ...attach, deckRunId: 'deck-run-a', theme: 'light' }))).status).toBe(200)
    expect((await post(server, '/attach', JSON.stringify({ ...attach, deckRunId: 'deck-run-b', theme: 'dark' }))).status).toBe(200)
    expect(seen, 'each new identity signals, and the callback already sees its Deck').toEqual([
      [{ deckRunId: 'deck-run-a', theme: 'light' }],
      [{ deckRunId: 'deck-run-a', theme: 'light' }, { deckRunId: 'deck-run-b', theme: 'dark' }]
    ])
  } finally {
    await server.close()
  }
})

test('negotiates A3 context only with a capable Deck while preserving A1 attachments', async () => {
  const { server } = await openServer()
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 1 }
  try {
    expect(await post(server, '/attach', JSON.stringify({ ...attach, capabilities: ['a3_context'], context }))).toEqual({
      status: 200,
      body: { ok: true, protocol_version: 1, avatarRunId: 'avatar-run-1', capabilities: ['a3_context'] }
    })
    expect(server.attachedDecks()).toEqual([{ ...attach, capabilities: ['a3_context'], context }])
    expect(await post(server, '/attach', JSON.stringify({ ...attach, capabilities: ['future_avatar_capability'] }))).toEqual({
      status: 200,
      body: { ok: true, protocol_version: 1, avatarRunId: 'avatar-run-1' }
    })
    expect(server.attachedDecks()).toEqual([{ ...attach, capabilities: [] }])
  } finally {
    await server.close()
  }
})

test('refuses a reattach from another process or with an older scope generation, and keeps the attached entry', async () => {
  const { server } = await openServer()
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 2 }
  const a3 = { ...attach, capabilities: ['a3_context' as const] }
  try {
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context }))).status).toBe(200)
    expect(await post(server, '/attach', JSON.stringify({ ...a3, deckPid: attach.deckPid + 1, context }))).toEqual({
      status: 409,
      body: { error: 'deck_pid_mismatch' }
    })
    expect(await post(server, '/attach', JSON.stringify({ ...a3, context: { ...context, scope_generation: 1 } }))).toEqual({
      status: 409,
      body: { error: 'stale_scope_generation' }
    })
    expect(server.attachedDecks()).toEqual([{ ...a3, context }])

    expect((await post(server, '/attach', JSON.stringify({ ...a3, context }))).status, 'same generation and process').toBe(200)
    const next = { ...context, scope_generation: 3 }
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context: next }))).status, 'newer generation').toBe(200)
    expect(server.attachedDecks()).toEqual([{ ...a3, context: next }])
  } finally {
    await server.close()
  }
})

test('a context-free reattach does not lower the generation floor of the Deck', async () => {
  const { server } = await openServer()
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 5 }
  const a3 = { ...attach, capabilities: ['a3_context' as const] }
  try {
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context }))).status).toBe(200)
    expect((await post(server, '/attach', JSON.stringify(a3))).status, 'context-free reattach').toBe(200)
    expect(await post(server, '/attach', JSON.stringify({ ...a3, context: { ...context, scope_generation: 1 } }))).toEqual({
      status: 409,
      body: { error: 'stale_scope_generation' }
    })
    expect((await post(server, '/detach', JSON.stringify({ deckRunId: attach.deckRunId, broker_url: attach.broker_url }))).status).toBe(200)
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context: { ...context, scope_generation: 1 } }))).status, 'a detach ends the attachment').toBe(200)
  } finally {
    await server.close()
  }
})

test('a detach runs the state step, then the hub, then the inbox, and a refused state step stops it', () => {
  const log: string[] = []
  const steps = (stateAccepts: boolean) => ({
    state: () => {
      log.push('state')
      return stateAccepts
    },
    hub: () => void log.push('hub'),
    inbox: () => void log.push('inbox')
  })
  expect(detachDeckInOrder(steps(true))).toBe(true)
  expect(log).toEqual(['state', 'hub', 'inbox'])
  log.length = 0
  expect(detachDeckInOrder(steps(false))).toBe(false)
  expect(log).toEqual(['state'])
})

test('with the real inbox service, a detached or swept Deck makes one refresh that no longer lists it, bound socket or reads or not', async () => {
  const listed: number[] = []
  const watched: { state: AvatarState | null } = { state: null }
  const inbox = createAvatarInboxService({
    send: async () => ({ requestId: 'r', ok: true }),
    report: () => undefined,
    changed: () => void listed.push(watched.state!.summary().decks.length)
  })
  const { server, state, setNow } = await openServer({ inbox })
  watched.state = state
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    expect(state.summary().decks).toHaveLength(1)
    expect((await post(server, '/detach', JSON.stringify({ deckRunId: attach.deckRunId, broker_url: attach.broker_url }))).status).toBe(200)
    expect(listed, 'after /detach').toEqual([0])

    listed.length = 0
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    setNow(15_000)
    server.sweepDeadDecks(() => false)
    expect(listed, 'after the sweep').toEqual([0])
  } finally {
    await server.close()
  }
})

test('when the last Deck with an explicit theme detaches or is swept, the refresh resolves the Windows theme', async () => {
  const themes: string[] = []
  const watched: { server: AvatarServer | null } = { server: null }
  const inbox = createAvatarInboxService({
    send: async () => ({ requestId: 'r', ok: true }),
    report: () => undefined,
    changed: () => void themes.push(resolveAvatarBubbleTheme(watched.server!.attachedDecks(), 'dark'))
  })
  const { server, setNow } = await openServer({ inbox })
  watched.server = server
  try {
    expect((await post(server, '/attach', JSON.stringify({ ...attach, theme: 'light' }))).status).toBe(200)
    expect(resolveAvatarBubbleTheme(server.attachedDecks(), 'dark'), 'attached').toBe('light')
    expect((await post(server, '/detach', JSON.stringify({ deckRunId: attach.deckRunId, broker_url: attach.broker_url }))).status).toBe(200)
    expect(themes, 'the refresh of /detach').toEqual(['dark'])

    themes.length = 0
    expect((await post(server, '/attach', JSON.stringify({ ...attach, theme: 'light' }))).status).toBe(200)
    setNow(15_000)
    server.sweepDeadDecks(() => false)
    expect(themes, 'the refresh of the sweep').toEqual(['dark'])
  } finally {
    await server.close()
  }
})

test('an accepted attach on another scope generation empties the inbox at once, one on the same generation does not', async () => {
  const { sink, calls } = inboxLog()
  const { server } = await openServer({ inbox: sink })
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 2 }
  const a3 = { ...attach, capabilities: ['a3_context' as const, 'a3_inbox' as const] }
  const purged = [`clear ${attach.deckRunId} ${attach.broker_url}`, `detach ${attach.deckRunId} ${attach.broker_url}`]
  try {
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context }))).status).toBe(200)
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context }))).status).toBe(200)
    expect(calls, 'first attach and a same-generation reattach').toEqual([])
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context: { ...context, scope_generation: 1 } }))).status).toBe(409)
    expect(calls, 'a refused attach').toEqual([])
    expect((await post(server, '/attach', JSON.stringify({ ...a3, context: { ...context, scope_generation: 3 } }))).status).toBe(200)
    expect(calls).toEqual(purged)
    calls.length = 0
    expect((await post(server, '/attach', JSON.stringify(a3))).status).toBe(200)
    expect(calls, 'a reattach without a context after a generation with an inbox').toEqual(purged)
  } finally {
    await server.close()
  }
})

test('rejects an attach PID that cannot prove Deck process ownership', async () => {
  const { server } = await openServer()
  try {
    for (const deckPid of [undefined, '4242', 42.5, 0]) {
      expect(await post(server, '/attach', JSON.stringify({ ...attach, deckPid }))).toEqual({
        status: 400,
        body: { error: 'invalid_request' }
      })
    }
  } finally {
    await server.close()
  }
})

function inboxLog(): { sink: AvatarInboxSink; calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    sink: {
      receive: () => undefined,
      clear: (identity) => calls.push(`clear ${identity.deckRunId} ${identity.broker_url}`),
      detach: (identity) => calls.push(`detach ${identity.deckRunId} ${identity.broker_url}`)
    }
  }
}

test('removes a suspect Deck only when its PID confirms it is dead, and its read states go with it', async () => {
  const { sink, calls } = inboxLog()
  const { server, state, setNow } = await openServer({ inbox: sink })
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    setNow(15_000)

    const probed: number[] = []
    server.sweepDeadDecks((pid) => {
      probed.push(pid)
      return true
    })
    expect(calls).toEqual([])

    server.sweepDeadDecks((pid) => {
      probed.push(pid)
      return false
    })

    expect(probed).toEqual([attach.deckPid, attach.deckPid])
    expect(calls).toEqual([`detach ${attach.deckRunId} ${attach.broker_url}`])
    expect(server.attachedDecks()).toEqual([])
    expect(state.summary()).toMatchObject({ face: 'seul', decks: [] })
  } finally {
    await server.close()
  }
})

test('retains a live suspect Deck and does not probe a fresh Deck', async () => {
  const { server, state, setNow } = await openServer()
  const fresh = { ...attach, deckRunId: 'deck-run-fresh', deckPid: 5252 }
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    setNow(14_999)
    expect(await post(server, '/attach', JSON.stringify(fresh))).toMatchObject({ status: 200 })
    setNow(15_000)

    const probed: number[] = []
    server.sweepDeadDecks((pid) => {
      probed.push(pid)
      return true
    })

    expect(probed).toEqual([attach.deckPid])
    expect(server.attachedDecks()).toEqual([attach, fresh])
    expect(state.summary().face).toBe('panne')
  } finally {
    await server.close()
  }
})

test('writes one info line per Deck the sweep removes, none for a live suspect Deck', async () => {
  const infos: string[] = []
  const scopes: string[] = []
  const gone = {
    ...attach,
    deckRunId: 'deck-run-gone',
    deckPid: 5252,
    broker_url: 'https://127.0.0.1:7900/hook/path-secret?sig=query-secret'
  }
  const { server, setNow } = await openServer({
    allowedBrokerUrls: [attach.broker_url, gone.broker_url],
    info: (scope, message) => {
      scopes.push(scope)
      infos.push(message)
    }
  })
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    expect(await post(server, '/attach', JSON.stringify(gone))).toMatchObject({ status: 200 })
    setNow(15_000)

    server.sweepDeadDecks(() => true)
    expect(infos, 'both suspect Decks are alive').toEqual([])

    server.sweepDeadDecks((pid) => pid === attach.deckPid)
    expect(infos, 'only the dead one is named').toHaveLength(1)
    expect(scopes, 'the scope of the Avatar server').toEqual(['avatar-server'])
    expect(infos[0], 'by the origin of its broker and a short hash').toMatch(
      /^removed dead Deck deck-run-gone \(broker https:\/\/127\.0\.0\.1:7900 #[0-9a-f]{8}, pid 5252\)$/
    )
    expect(infos.join('\n'), 'no path or query of the broker URL').not.toMatch(/path-secret|query-secret/)

    infos.length = 0
    server.sweepDeadDecks(() => false)
    expect(infos, 'the last Deck gets its own line').toHaveLength(1)
    expect(infos[0]).toMatch(/^removed dead Deck deck-run-1 \(broker http:\/\/127\.0\.0\.1:7899 #[0-9a-f]{8}, pid 4242\)$/)
  } finally {
    await server.close()
  }
})

test('two attachments of one Deck run that differ only by broker path get distinct lines, without the path or query', async () => {
  const infos: string[] = []
  const first = { ...attach, broker_url: 'http://127.0.0.1:7899/first-secret?sig=one-secret' }
  const second = { ...attach, broker_url: 'http://127.0.0.1:7899/second-secret?sig=two-secret' }
  const { server, setNow } = await openServer({
    allowedBrokerUrls: [first.broker_url, second.broker_url],
    info: (_scope, message) => infos.push(message)
  })
  try {
    expect(await post(server, '/attach', JSON.stringify(first))).toMatchObject({ status: 200 })
    expect(await post(server, '/attach', JSON.stringify(second))).toMatchObject({ status: 200 })
    setNow(15_000)

    server.sweepDeadDecks(() => false)

    expect(infos, 'one line per attachment').toHaveLength(2)
    const hashes = infos.map((line) => /#([0-9a-f]{8}), pid/.exec(line)?.[1])
    expect(hashes.every((hash) => hash !== undefined), 'each line carries a hash').toBe(true)
    expect(new Set(hashes).size, 'the two hashes differ').toBe(2)
    expect(infos.join('\n'), 'no path or query of either URL').not.toMatch(/first-secret|second-secret|one-secret|two-secret/)
  } finally {
    await server.close()
  }
})

test('two attachments of one Deck run that differ only by the query of the broker URL get distinct lines', async () => {
  const infos: string[] = []
  const first = { ...attach, broker_url: 'http://127.0.0.1:7899/same-path?sig=alpha-secret' }
  const second = { ...attach, broker_url: 'http://127.0.0.1:7899/same-path?sig=beta-secret' }
  const { server, setNow } = await openServer({
    allowedBrokerUrls: [first.broker_url, second.broker_url],
    info: (_scope, message) => infos.push(message)
  })
  try {
    expect(await post(server, '/attach', JSON.stringify(first))).toMatchObject({ status: 200 })
    expect(await post(server, '/attach', JSON.stringify(second))).toMatchObject({ status: 200 })
    setNow(15_000)

    server.sweepDeadDecks(() => false)

    expect(infos, 'one line per attachment').toHaveLength(2)
    const hashes = infos.map((line) => /#([0-9a-f]{8}), pid/.exec(line)?.[1])
    expect(hashes.every((hash) => hash !== undefined), 'each line carries a hash').toBe(true)
    expect(new Set(hashes).size, 'the two hashes differ').toBe(2)
    expect(infos.join('\n'), 'no path or query of either URL').not.toMatch(/same-path|alpha-secret|beta-secret/)
  } finally {
    await server.close()
  }
})

test('a server started without an info sink writes the removal as an INFO line of the Deck log, not as an error', async () => {
  const logsDir = mkdtempSync(join(tmpdir(), 'cp-avatar-server-logs-'))
  const main = initDeckLog(logsDir)
  const { server, setNow } = await openServer()
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    setNow(15_000)

    server.sweepDeadDecks(() => false)

    const lines = readFileSync(main.file, 'utf-8').split('\n').filter((line) => line.includes('removed dead Deck'))
    expect(lines, 'one line for the removed Deck').toHaveLength(1)
    expect(lines[0]).toMatch(/ INFO {2}\[avatar-server\] removed dead Deck deck-run-1 /)
  } finally {
    await server.close()
    rmSync(logsDir, { recursive: true, force: true })
  }
})

test('keeps distinct broker identities with the same Deck run id attached', async () => {
  const otherBroker = 'https://127.0.0.1:7900'
  const { server, state } = await openServer({ allowedBrokerUrls: [attach.broker_url, otherBroker] })
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    expect(await post(server, '/attach', JSON.stringify({ ...attach, broker_url: otherBroker }))).toMatchObject({
      status: 200
    })
    expect(server.attachedDecks()).toHaveLength(2)
    const counters = {
      working: MAX_AVATAR_COUNTER,
      idle: MAX_AVATAR_COUNTER,
      unknown: MAX_AVATAR_COUNTER,
      waiting: MAX_AVATAR_COUNTER,
      exited: MAX_AVATAR_COUNTER,
      rateLimited: MAX_AVATAR_COUNTER, background: MAX_AVATAR_COUNTER
    }
    for (const broker_url of [attach.broker_url, otherBroker]) {
      expect(await post(server, '/state', JSON.stringify({
        identity: { deckRunId: attach.deckRunId, broker_url },
        counters,
        unread: MAX_AVATAR_COUNTER
      }))).toEqual({ status: 200, body: { ok: true } })
    }
    expect(MAX_AVATAR_ATTACHMENTS * MAX_AVATAR_COUNTER).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER)
    expect(state.summary()).toMatchObject({
      counters: { working: 2 * MAX_AVATAR_COUNTER },
      unread: 2 * MAX_AVATAR_COUNTER
    })
    expect(state.summary().decks.map((deck) => deck.identity.broker_url).sort()).toEqual([
      attach.broker_url,
      otherBroker
    ])
  } finally {
    await server.close()
  }
})

test('keeps an unlisted broker attached in A1 while refusing its A3 context', async () => {
  const { server, reports } = await openServer()
  const broker_url = 'https://untrusted.example.test'
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 1 }
  try {
    expect(await post(server, '/attach', JSON.stringify({ ...attach, broker_url, capabilities: ['a3_context'] }))).toEqual({
      status: 200,
      body: { ok: true, protocol_version: 1, avatarRunId: 'avatar-run-1' }
    })
    expect(await post(server, '/attach', JSON.stringify({ ...attach, broker_url, capabilities: ['a3_context'], context }))).toEqual({
      status: 403,
      body: { error: 'broker_not_allowed' }
    })
    expect(server.attachedDecks()).toEqual([{ ...attach, broker_url, capabilities: [] }])
    expect(reports).toEqual(['rejected Avatar context for a broker not authorized by Avatar main'])
  } finally {
    await server.close()
  }
})

test('refuses and traces the attach beyond sixty-four Decks while re-attaching a known Deck', async () => {
  const { server, reports } = await openServer()
  try {
    expect(MAX_AVATAR_ATTACHMENTS).toBe(64)
    for (let index = 0; index < MAX_AVATAR_ATTACHMENTS; index += 1) {
      expect((await post(server, '/attach', JSON.stringify({ ...attach, deckRunId: `deck-run-${index}` }))).status).toBe(200)
    }
    expect(await post(server, '/attach', JSON.stringify({ ...attach, deckRunId: 'deck-run-overflow' }))).toEqual({
      status: 409,
      body: { error: 'too_many_attached_decks' }
    })
    expect((await post(server, '/attach', JSON.stringify({ ...attach, deckRunId: 'deck-run-0' }))).status).toBe(200)
    expect(server.attachedDecks()).toHaveLength(MAX_AVATAR_ATTACHMENTS)
    expect(reports).toEqual(['rejected Avatar attachment limit'])
  } finally {
    await server.close()
  }
})

test('binds the Avatar server to IPv4 loopback only', async () => {
  const { server } = await openServer()
  try {
    expect(server.host).toBe('127.0.0.1')
  } finally {
    await server.close()
  }
})

test('traces an unsupported version without stopping the Avatar server', async () => {
  const { server, reports } = await openServer()
  try {
    expect(await post(server, '/attach', JSON.stringify({ ...attach, protocol_version: 2 }))).toEqual({
      status: 409,
      body: {
        error: 'unsupported_protocol_version',
        protocol_version: 1,
        supported_protocol_versions: [1],
        avatarRunId: 'avatar-run-1'
      }
    })
    expect(reports).toContain('unsupported Avatar protocol version 2')
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
  } finally {
    await server.close()
  }
})

test('classifies malformed and unsupported protocol versions at the HTTP boundary', async () => {
  const { server } = await openServer()
  const cases = [
    { protocol_version: undefined, status: 400, error: 'invalid_request' },
    { protocol_version: null, status: 400, error: 'invalid_request' },
    { protocol_version: '1', status: 400, error: 'invalid_request' },
    { protocol_version: 1.5, status: 400, error: 'invalid_request' },
    { protocol_version: 'abc', status: 400, error: 'invalid_request' },
    { protocol_version: {}, status: 400, error: 'invalid_request' },
    { protocol_version: Number.MAX_SAFE_INTEGER + 1, status: 400, error: 'invalid_request' },
    { protocol_version: 2, status: 409, error: 'unsupported_protocol_version' }
  ]
  try {
    for (const expected of cases) {
      expect(await post(server, '/attach', JSON.stringify({ ...attach, protocol_version: expected.protocol_version }))).toMatchObject({
        status: expected.status,
        body: { error: expected.error }
      })
    }
  } finally {
    await server.close()
  }
})

test('rejects and traces untrusted, malformed, oversized, and unattached requests', async () => {
  const { server, reports } = await openServer()
  try {
    expect(await post(server, '/attach', JSON.stringify(attach), { token: 'wrong-token' })).toMatchObject({
      status: 401,
      body: { error: 'unauthorized' }
    })
    expect(await post(server, '/attach', JSON.stringify(attach), { origin: 'https://example.test' })).toMatchObject({
      status: 403,
      body: { error: 'origin_not_allowed' }
    })
    expect(await post(server, '/attach', '{')).toMatchObject({
      status: 400,
      body: { error: 'invalid_request' }
    })
    expect(await postChunked(server, '/attach', 'x'.repeat(MAX_AVATAR_REQUEST_BYTES + 1))).toMatchObject({
      status: 413,
      body: { error: 'payload_too_large' }
    })
    expect(await post(server, '/state', JSON.stringify({
      identity: { deckRunId: attach.deckRunId, broker_url: attach.broker_url },
      counters: { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0 },
      unread: 0
    }))).toMatchObject({
      status: 409,
      body: { error: 'deck_not_attached' }
    })
    expect(reports).toEqual([
      'rejected unauthorized Avatar request',
      'rejected Avatar request with an Origin header',
      'invalid_request',
      'payload_too_large',
      'rejected state for an unattached Deck'
    ])
  } finally {
    await server.close()
  }
})

test('rejects an oversized Content-Length before the request body arrives', async () => {
  const { server } = await openServer()
  try {
    expect(await postHeadersOnly(server, '/attach', MAX_AVATAR_REQUEST_BYTES + 1)).toBe(413)
  } finally {
    await server.close()
  }
})

const deck = { deckRunId: attach.deckRunId, broker_url: attach.broker_url }
const otherDeck = { deckRunId: 'deck-run-2', broker_url: 'http://127.0.0.1:7900' }
const bindFrame = (identity: { deckRunId: string; broker_url: string }) => ({ type: 'bind', protocol_version: 1, ...identity })

class FakeDeckSocket extends EventEmitter implements AvatarDeckSocket {
  readyState = 1
  sent: Record<string, unknown>[] = []
  closed: { code: number; reason: string } | undefined

  send(data: string, callback?: (error?: Error) => void): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
    callback?.()
  }

  close(code: number, reason: string): void {
    if (this.closed) return
    this.closed = { code, reason }
    this.readyState = 3
    this.emit('close')
  }

  receive(frame: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(frame)), false)
  }
}

function openHub(options: Partial<AvatarSocketHubOptions> = {}): {
  hub: AvatarSocketHub
  reports: string[]
  attachedDecks: Array<{ deckRunId: string; broker_url: string }>
} {
  const reports: string[] = []
  const attachedDecks = [deck, otherDeck]
  const hub = createAvatarSocketHub({
    isAttached: (identity) =>
      attachedDecks.some((candidate) => candidate.deckRunId === identity.deckRunId && candidate.broker_url === identity.broker_url),
    report: (_scope, message) => reports.push(message),
    bindTimeoutMs: 1_000,
    commandResultTimeoutMs: 1_000,
    ...options
  })
  return { hub, reports, attachedDecks }
}

function boundSocket(hub: AvatarSocketHub, identity = deck, remotePort: number | null = 50_000): FakeDeckSocket {
  const socket = new FakeDeckSocket()
  hub.accept(socket, remotePort)
  socket.receive(bindFrame(identity))
  return socket
}

function settledWithin<T>(promise: Promise<T>, ms = 500): Promise<T> {
  return Promise.race([
    promise,
    Bun.sleep(ms).then(() => {
      throw new Error(`focusDeck was still pending after ${ms} ms`)
    })
  ])
}

function lastRequestId(socket: FakeDeckSocket): string {
  const requestId = socket.sent.at(-1)?.requestId
  if (typeof requestId !== 'string') throw new Error('the Avatar sent no command with a requestId')
  return requestId
}

test('binds an attached Deck then relays its focus command result', async () => {
  const { hub } = openHub()
  const socket = boundSocket(hub)
  try {
    expect(socket.sent).toEqual([{ type: 'bound' }])
    const focus = hub.focusDeck(deck, 'focus')
    expect(socket.sent[1]).toMatchObject({ type: 'command', command: 'focus', ...deck })
    const requestId = lastRequestId(socket)
    socket.receive({ type: 'command_result', requestId, ok: false, error: 'window gone' })
    await expect(settledWithin(focus)).resolves.toEqual({ requestId, ok: false, error: 'window gone' })
  } finally {
    socket.close(1000, 'test done')
  }
})

test('sends the command it is given, and relays its result', async () => {
  const { hub } = openHub()
  const socket = boundSocket(hub)
  try {
    const opening = hub.focusDeck(deck, 'open_question')
    expect(socket.sent[1]).toMatchObject({ type: 'command', command: 'open_question', ...deck })
    const requestId = lastRequestId(socket)
    socket.receive({ type: 'command_result', requestId, ok: true })
    await expect(settledWithin(opening)).resolves.toEqual({ requestId, ok: true })
  } finally {
    socket.close(1000, 'test done')
  }
})

test('traces then closes a bind whose protocol version is unsupported', () => {
  const { hub, reports } = openHub()
  const socket = new FakeDeckSocket()
  hub.accept(socket, 50_000)
  socket.receive({ ...bindFrame(deck), protocol_version: 2 })
  expect(socket.closed).toEqual({ code: 4409, reason: 'unsupported version' })
  expect(socket.sent).toEqual([])
  expect(reports).toEqual(['unsupported Avatar protocol version 2'])
})

test('traces then closes a command received before bound', () => {
  const { hub, reports } = openHub()
  const socket = new FakeDeckSocket()
  hub.accept(socket, 50_000)
  socket.receive({ type: 'command', requestId: 'request-1', command: 'focus', ...deck })
  expect(socket.closed).toEqual({ code: 4401, reason: 'bind required' })
  expect(reports).toEqual(['rejected Avatar command before bind'])
})

test('traces then closes a bind for a Deck that was never attached', () => {
  const { hub, reports } = openHub()
  const socket = new FakeDeckSocket()
  hub.accept(socket, 50_000)
  socket.receive(bindFrame({ deckRunId: 'deck-run-unknown', broker_url: deck.broker_url }))
  expect(socket.closed).toEqual({ code: 4403, reason: 'Deck not attached' })
  expect(socket.sent).toEqual([])
  expect(reports).toEqual(['rejected Avatar WebSocket bind for an unattached Deck'])
})

test('traces then closes a socket that misses the bind deadline', async () => {
  const { hub, reports } = openHub({ bindTimeoutMs: 10 })
  const socket = new FakeDeckSocket()
  hub.accept(socket, 50_000)
  await Bun.sleep(40)
  expect(socket.closed).toEqual({ code: 4408, reason: 'bind timeout' })
  expect(reports).toEqual(['rejected Avatar WebSocket bind timeout'])
})

test('rejects a focus whose command_result misses its deadline', async () => {
  const { hub } = openHub({ commandResultTimeoutMs: 10 })
  const socket = boundSocket(hub)
  try {
    await expect(settledWithin(hub.focusDeck(deck, 'focus'))).rejects.toThrow('Avatar command result timed out')
  } finally {
    socket.close(1000, 'test done')
  }
})

test('never replays a command to the socket that reconnects after a disconnect', async () => {
  const { hub } = openHub()
  const first = boundSocket(hub)
  const focus = hub.focusDeck(deck, 'focus')
  first.close(1006, 'lost')
  await expect(settledWithin(focus)).rejects.toThrow('Avatar Deck WebSocket disconnected')

  const second = boundSocket(hub)
  try {
    await Bun.sleep(20)
    expect(second.sent).toEqual([{ type: 'bound' }])
  } finally {
    second.close(1000, 'test done')
  }
})

test('a second bind of the same Deck supersedes the first socket, traced, with its own close code', async () => {
  const { hub, reports } = openHub()
  const first = boundSocket(hub)
  const stranded = hub.focusDeck(deck, 'focus')
  const second = boundSocket(hub)
  try {
    expect(first.closed).toEqual({ code: 4410, reason: 'superseded' })
    expect(reports).toEqual(['replaced the Avatar WebSocket of a Deck that bound again'])
    await expect(settledWithin(stranded)).rejects.toThrow('Avatar Deck WebSocket superseded')
    const focus = hub.focusDeck(deck, 'focus')
    expect(first.sent).toHaveLength(2)
    const requestId = lastRequestId(second)
    second.receive({ type: 'command_result', requestId, ok: true })
    await expect(settledWithin(focus)).resolves.toEqual({ requestId, ok: true })
  } finally {
    second.close(1000, 'test done')
  }
})

test('traces and ignores a late or unknown command_result without closing the channel', async () => {
  const { hub, reports } = openHub({ commandResultTimeoutMs: 10 })
  const socket = boundSocket(hub)
  try {
    const expired = hub.focusDeck(deck, 'focus')
    const expiredId = lastRequestId(socket)
    await expect(settledWithin(expired)).rejects.toThrow('Avatar command result timed out')
    const live = hub.focusDeck(deck, 'focus')
    const liveId = lastRequestId(socket)
    socket.receive({ type: 'command_result', requestId: expiredId, ok: true })
    socket.receive({ type: 'command_result', requestId: 'never-issued', ok: true })
    socket.receive({ type: 'command_result', requestId: liveId, ok: true })
    await expect(settledWithin(live)).resolves.toEqual({ requestId: liveId, ok: true })
    expect(socket.closed).toBeUndefined()
    expect(reports).toEqual([
      'ignored an Avatar command result with an unknown or expired requestId',
      'ignored an Avatar command result with an unknown or expired requestId'
    ])
  } finally {
    socket.close(1000, 'test done')
  }
})

test('detach closes the bound socket, rejects its pending commands, and focusDeck then refuses the Deck', async () => {
  const { hub, attachedDecks } = openHub()
  const socket = boundSocket(hub)
  const pending = hub.focusDeck(deck, 'focus')
  attachedDecks.splice(attachedDecks.indexOf(deck), 1)
  hub.detach(deck)
  expect(socket.closed).toEqual({ code: 4410, reason: 'detached' })
  await expect(settledWithin(pending)).rejects.toThrow('Avatar Deck detached')
  await expect(settledWithin(hub.focusDeck(deck, 'focus'))).rejects.toThrow('Avatar Deck is not attached')
})

test('focusDeck refuses a Deck no longer attached even while its socket is still bound', async () => {
  const { hub, attachedDecks } = openHub()
  const socket = boundSocket(hub)
  try {
    attachedDecks.splice(attachedDecks.indexOf(deck), 1)
    await expect(settledWithin(hub.focusDeck(deck, 'focus'))).rejects.toThrow('Avatar Deck is not attached')
    expect(socket.sent).toEqual([{ type: 'bound' }])
  } finally {
    socket.close(1000, 'test done')
  }
})

test('closes and traces a second bind on an already bound socket', () => {
  const { hub, reports } = openHub()
  const socket = boundSocket(hub)
  socket.receive(bindFrame(deck))
  expect(socket.closed).toEqual({ code: 4400, reason: 'invalid frame' })
  expect(reports).toEqual(['rejected a second Avatar WebSocket bind on a bound socket'])
})

test('reports a Deck bound only between its bind and its disconnect', () => {
  const { hub } = openHub()
  expect(hub.isDeckBound(deck)).toBe(false)
  const socket = boundSocket(hub)
  expect(hub.isDeckBound(deck)).toBe(true)
  expect(hub.isDeckBound(otherDeck)).toBe(false)
  socket.close(1000, 'test done')
  expect(hub.isDeckBound(deck)).toBe(false)
})

test('the Deck-side port of the current bound socket is the one reported, and only while it is open', () => {
  const { hub } = openHub()
  expect(hub.boundRemotePort(deck)).toBeNull()
  const first = boundSocket(hub, deck, 50_001)
  expect(hub.boundRemotePort(deck)).toBe(50_001)
  expect(hub.boundRemotePort(otherDeck)).toBeNull()
  const second = boundSocket(hub, deck, 50_002)
  expect(first.closed, 'the superseded socket is closed').not.toBeNull()
  expect(hub.boundRemotePort(deck), 'a re-bound Deck is checked on its new socket').toBe(50_002)
  second.close(1000, 'test done')
  expect(hub.boundRemotePort(deck)).toBeNull()
})

test('A1 binds any attached identity a socket declares, without proving Deck ownership', () => {
  const { hub } = openHub()
  const socket = boundSocket(hub, otherDeck)
  try {
    expect(socket.sent).toEqual([{ type: 'bound' }])
  } finally {
    socket.close(1000, 'test done')
  }
})

test('the Deck side of a bound socket is the local end netstat must read, the Avatar side the remote end', () => {
  const server = { port: 50_100, boundRemotePort: (identity: { deckRunId: string }) => (identity.deckRunId === deck.deckRunId ? 50_123 : null) }
  expect(deckSocketEndpoints(server, deck)).toEqual({
    local: { address: '127.0.0.1', port: 50_123 },
    remote: { address: '127.0.0.1', port: 50_100 }
  })
  expect(deckSocketEndpoints(server, otherDeck)).toBeNull()
})

test.each([
  ['an empty allow-list', { allowedBrokerUrls: [] as string[] }, attach.broker_url],
  ['a broker URL that an allowed one is only a prefix of', { allowedBrokerUrls: ['http://127.0.0.1:78'] }, attach.broker_url],
  ['a broker URL extending an allowed one with a path', {}, `${attach.broker_url}/evil`]
])('refuses the A3 context of a broker outside the allow-list: %s', async (_what, options, broker_url) => {
  const { server } = await openServer(options)
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 1 }
  try {
    expect(await post(server, '/attach', JSON.stringify({ ...attach, broker_url, capabilities: ['a3_context'], context }))).toEqual({
      status: 403,
      body: { error: 'broker_not_allowed' }
    })
  } finally {
    await server.close()
  }
})

const a3Context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 1 }

test('grants a3_inbox only with a3_context to an allowed broker', async () => {
  const { server } = await openServer()
  try {
    expect((await post(server, '/attach', JSON.stringify({ ...attach, capabilities: ['a3_context', 'a3_inbox'], context: a3Context }))).body.capabilities).toEqual([
      'a3_context',
      'a3_inbox'
    ])
    expect((await post(server, '/attach', JSON.stringify({ ...attach, capabilities: ['a3_inbox'] }))).body.capabilities).toBeUndefined()
  } finally {
    await server.close()
  }
})

test('inbox frames are expected only from an attachment that negotiated a3_inbox with a context', () => {
  const withContext = { ...attach, context: a3Context }
  expect(inboxGenerationOf({ ...withContext, capabilities: ['a3_context', 'a3_inbox'] })).toBe(1)
  expect(inboxGenerationOf({ ...withContext, capabilities: ['a3_context'] })).toBeUndefined()
  expect(inboxGenerationOf({ ...attach, capabilities: ['a3_context', 'a3_inbox'] })).toBeUndefined()
  expect(inboxGenerationOf(undefined)).toBeUndefined()
})

function inboxFrame(seq: number, generation = 3, identity = deck): Record<string, unknown> {
  return {
    type: 'inbox_snapshot',
    protocol_version: 1,
    ...identity,
    scope_generation: generation,
    seq,
    approvals: [],
    messages: [],
    closed: [],
    truncated: { approvals: 0, messages: 0, closed: 0 }
  }
}

function inboxHub(negotiated = true) {
  const received: Array<[string, number]> = []
  const cleared: string[] = []
  const opened = openHub({
    inboxGeneration: (identity) => (negotiated && identity.deckRunId === deck.deckRunId ? 3 : undefined),
    inbox: {
      receive: (identity, frame) => received.push([identity.deckRunId, frame.seq]),
      clear: (identity) => cleared.push(identity.deckRunId),
      detach: () => undefined
    }
  })
  return { ...opened, received, cleared }
}

test('hands an a3_inbox snapshot to the inbox in seq order and ignores a stale or foreign one', () => {
  const { hub, received, reports } = inboxHub()
  const socket = boundSocket(hub)
  socket.receive(inboxFrame(1))
  socket.receive(inboxFrame(1))
  socket.receive(inboxFrame(2, 4))
  socket.receive(inboxFrame(3, 3, otherDeck))
  socket.receive(inboxFrame(3))
  expect(received).toEqual([
    ['deck-run-1', 1],
    ['deck-run-1', 3]
  ])
  expect(reports).toContain('ignored an inbox snapshot from another scope generation')
  expect(reports).toContain('ignored an inbox snapshot addressed to another Deck')
  expect(socket.closed).toBeUndefined()
})

test('drops an invalid inbox snapshot, traced once, without closing the socket that carries focus', async () => {
  const { hub, received, reports } = inboxHub()
  const socket = boundSocket(hub)
  socket.receive({ ...inboxFrame(1), run_ref: 'leak' })
  socket.receive({ ...inboxFrame(2), run_ref: 'leak' })
  expect(received).toEqual([])
  expect(reports.filter((r) => r === 'ignored an invalid inbox snapshot')).toHaveLength(1)
  expect(socket.closed).toBeUndefined()
  const focus = hub.focusDeck(deck, 'focus')
  socket.receive({ type: 'command_result', requestId: lastRequestId(socket), ok: true })
  expect((await settledWithin(focus)).ok).toBe(true)
})

test('ignores a snapshot from a Deck that did not negotiate a3_inbox, and refuses to send it an inbox action', async () => {
  const { hub, received, reports } = inboxHub(false)
  const socket = boundSocket(hub)
  socket.receive(inboxFrame(1))
  expect(received).toEqual([])
  expect(reports).toContain('ignored an inbox snapshot from a Deck that did not negotiate a3_inbox')
  expect(socket.closed).toBeUndefined()
  await expect(hub.sendInboxAction(deck, { approval_id: '00000000-0000-4000-8000-000000000001', action: 'allow' })).rejects.toThrow(/a3_inbox/)
})

test('erases the box when the bound socket closes or the Deck detaches', () => {
  const { hub, cleared } = inboxHub()
  boundSocket(hub).close(1000, 'gone')
  expect(cleared).toEqual(['deck-run-1'])
  boundSocket(hub)
  hub.detach(deck)
  expect(cleared).toEqual(['deck-run-1', 'deck-run-1'])
})

test('sends an inbox action as a command carrying its payload and returns the Deck outcome', async () => {
  const { hub } = inboxHub()
  const socket = boundSocket(hub)
  const action = { approval_id: '00000000-0000-4000-8000-000000000001', action: 'text' as const, text: 'go' }
  const sent = hub.sendInboxAction(deck, action)
  expect(socket.sent.at(-1)).toMatchObject({ type: 'command', command: 'inbox_action', inbox: action, ...deck })
  socket.receive({ type: 'command_result', requestId: lastRequestId(socket), ok: true, outcome: 'refused', reason: 'informational' })
  expect(await settledWithin(sent)).toMatchObject({ ok: true, outcome: 'refused', reason: 'informational' })
})

test('a /detach reaches the inbox sink, whose read states live as long as the attachment', async () => {
  const detached: string[] = []
  const server = await startAvatarServer({
    avatarRunId: 'avatar-run-1',
    certificate: await certificate,
    state: new AvatarState({ now: () => 0 }),
    token,
    report: () => undefined,
    inbox: { receive: () => undefined, clear: () => undefined, detach: (identity) => detached.push(identity.deckRunId) }
  })
  try {
    expect((await post(server, '/attach', JSON.stringify(attach))).status).toBe(200)
    expect(detached).toEqual([])
    await post(server, '/detach', JSON.stringify({ deckRunId: attach.deckRunId, broker_url: attach.broker_url }))
    expect(detached).toEqual([attach.deckRunId])
  } finally {
    await server.close()
  }
})

test('refuses the A3 context when the server was given no broker allow-list', async () => {
  const server = await startAvatarServer({
    avatarRunId: 'avatar-run-1',
    certificate: await certificate,
    state: new AvatarState({ now: () => 0 }),
    token,
    report: () => undefined
  })
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 1 }
  try {
    expect(await post(server, '/attach', JSON.stringify({ ...attach, capabilities: ['a3_context'], context }))).toEqual({
      status: 403,
      body: { error: 'broker_not_allowed' }
    })
  } finally {
    await server.close()
  }
})

function notifyHub(availability: Partial<AvatarNotificationAvailability> = {}) {
  const live = {
    availability: { serviceReady: true, maskReady: true, maskVisible: true, rendererAlive: true, dndActive: false, ...availability },
    generation: 3 as number | undefined,
    providerThrows: false,
    receiveThrows: false
  }
  const received: number[] = []
  const atReceive: number[] = []
  const sockets: FakeDeckSocket[] = []
  const opened = openHub({
    inboxGeneration: (identity) => (identity.deckRunId === deck.deckRunId ? 3 : undefined),
    inbox: {
      receive: (_identity, frame) => {
        atReceive.push(statuses(sockets[0]!).length)
        if (live.receiveThrows) throw new Error('the inbox refused')
        received.push(frame.seq)
      },
      clear: () => undefined,
      detach: () => undefined
    },
    notification: {
      avatarRunId: 'avatar-run-1',
      generation: (identity) => (identity.deckRunId === deck.deckRunId ? live.generation : undefined),
      availability: () => {
        if (live.providerThrows) throw new Error('the provider failed')
        return live.availability
      }
    }
  })
  const bind = (identity = deck): FakeDeckSocket => {
    const socket = boundSocket(opened.hub, identity)
    sockets.push(socket)
    return socket
  }
  return { ...opened, live, received, atReceive, bind }
}

const statuses = (socket: FakeDeckSocket): Array<Record<string, unknown>> => socket.sent.filter((frame) => frame.type === 'notification_status')
const replaces = (socket: FakeDeckSocket): unknown[] => statuses(socket).map((frame) => frame.replace)

test('a negotiated socket gets a negative status of exactly nine keys right after bound, and an other socket gets none', () => {
  const { hub, bind } = notifyHub()
  const socket = bind()
  expect(socket.sent.map((frame) => frame.type)).toEqual(['bound', 'notification_status'])
  expect(socket.sent[1]).toEqual({
    type: 'notification_status',
    protocol_version: 1,
    avatarRunId: 'avatar-run-1',
    ...deck,
    scope_generation: 3,
    seq: 1,
    replace: false,
    lease_ms: 15_000
  })
  const other = boundSocket(hub, otherDeck)
  expect(other.sent, 'a Deck that did not negotiate it hears nothing').toEqual([{ type: 'bound' }])
})

test('a hub without a notification provider never sends a status, an a3_inbox snapshot or not', () => {
  const { hub } = openHub({ inboxGeneration: () => 3, inbox: { receive: () => undefined, clear: () => undefined, detach: () => undefined } })
  const socket = boundSocket(hub)
  socket.receive(inboxFrame(1))
  hub.refreshNotificationStatus()
  hub.renewNotificationStatus(deck)
  expect(socket.sent).toEqual([{ type: 'bound' }])
})

test('the status turns true only once the inbox took a complete snapshot, and truncation of approvals or messages keeps it false', () => {
  const { bind, received, atReceive } = notifyHub()
  const socket = bind()
  expect(replaces(socket), 'service ready but no projection yet').toEqual([false])
  socket.receive(inboxFrame(1))
  expect(received).toEqual([1])
  expect(atReceive, 'no true was sent before the inbox took the snapshot').toEqual([1])
  expect(replaces(socket)).toEqual([false, true])

  socket.receive({ ...inboxFrame(2), truncated: { approvals: 1, messages: 0, closed: 0 } })
  expect(replaces(socket).at(-1), 'approvals truncated').toBe(false)
  socket.receive({ ...inboxFrame(3), truncated: { approvals: 0, messages: 4, closed: 0 } })
  expect(replaces(socket).at(-1), 'messages truncated').toBe(false)
  socket.receive({ ...inboxFrame(4), truncated: { approvals: 0, messages: 0, closed: 9 } })
  expect(replaces(socket).at(-1), 'closed truncated alone still replaces').toBe(true)
})

test('a refused, foreign, stale-generation or failing snapshot withdraws the status, and a replayed one renews nothing', () => {
  const { bind, live, received } = notifyHub()
  const socket = bind()
  socket.receive(inboxFrame(1))
  expect(replaces(socket).at(-1)).toBe(true)
  const sentBefore = statuses(socket).length

  socket.receive(inboxFrame(2))
  socket.receive(inboxFrame(2))
  socket.receive(inboxFrame(1))
  expect(statuses(socket), 'a duplicate or older sequence changes nothing').toHaveLength(sentBefore)

  socket.receive({ ...inboxFrame(2), run_ref: 'leak' })
  expect(replaces(socket).at(-1), 'invalid shape').toBe(false)
  socket.receive(inboxFrame(3))
  expect(replaces(socket).at(-1)).toBe(true)
  socket.receive(inboxFrame(4, 3, otherDeck))
  expect(replaces(socket).at(-1), 'addressed to another Deck').toBe(false)
  socket.receive(inboxFrame(5))
  socket.receive(inboxFrame(6, 9))
  expect(replaces(socket).at(-1), 'another scope generation').toBe(false)
  socket.receive(inboxFrame(7))
  expect(replaces(socket).at(-1)).toBe(true)
  live.receiveThrows = true
  socket.receive(inboxFrame(8))
  expect(replaces(socket).at(-1), 'the inbox threw').toBe(false)
  expect(received).not.toContain(8)
})

test('each availability condition revokes the status the moment the server is told, and an unchanged one sends nothing', () => {
  const { hub, bind, live } = notifyHub()
  const socket = bind()
  socket.receive(inboxFrame(1))
  hub.refreshNotificationStatus()
  const steady = statuses(socket).length
  hub.refreshNotificationStatus()
  expect(statuses(socket), 'nothing changed, nothing sent').toHaveLength(steady)
  for (const condition of ['serviceReady', 'maskReady', 'maskVisible', 'rendererAlive'] as const) {
    live.availability = { ...live.availability, [condition]: false }
    hub.refreshNotificationStatus()
    expect(replaces(socket).at(-1), condition).toBe(false)
    live.availability = { ...live.availability, [condition]: true }
    hub.refreshNotificationStatus()
    expect(replaces(socket).at(-1), `${condition} back`).toBe(true)
  }
  live.availability = { ...live.availability, dndActive: true }
  hub.refreshNotificationStatus()
  expect(replaces(socket).at(-1), 'dndActive').toBe(false)
})

test('every status carries a strictly increasing sequence, and a renewal sends a fresh one even when nothing changed', () => {
  const { hub, bind } = notifyHub()
  const socket = bind()
  socket.receive(inboxFrame(1))
  hub.renewNotificationStatus(deck)
  hub.renewNotificationStatus(deck)
  const seqs = statuses(socket).map((frame) => frame.seq as number)
  expect(seqs).toEqual([1, 2, 3, 4])
  expect(replaces(socket)).toEqual([false, true, true, true])
})

test('a failing provider yields false with a trace, and a different scope generation than the bound one can no longer yield true', () => {
  const { hub, bind, live, reports } = notifyHub()
  const socket = bind()
  socket.receive(inboxFrame(1))
  live.providerThrows = true
  hub.refreshNotificationStatus()
  expect(replaces(socket).at(-1)).toBe(false)
  expect(reports).toContain('the notification availability could not be read')
  live.providerThrows = false
  hub.refreshNotificationStatus()
  expect(replaces(socket).at(-1)).toBe(true)

  live.generation = 4
  hub.refreshNotificationStatus()
  expect(replaces(socket).at(-1), 'the attachment moved to another scope').toBe(false)
  socket.receive(inboxFrame(2))
  hub.renewNotificationStatus(deck)
  expect(replaces(socket).at(-1), 'a new snapshot does not bring it back on this binding').toBe(false)
})

test('a rebind starts negative with its own sequence, the old socket is revoked and ignored, and a detach revokes before closing', () => {
  const { hub, bind, received } = notifyHub()
  const first = bind()
  first.receive(inboxFrame(1))
  expect(replaces(first).at(-1)).toBe(true)

  const second = bind()
  expect(replaces(first).at(-1), 'the superseded socket is revoked').toBe(false)
  expect(first.closed?.reason).toBe('superseded')
  expect(statuses(second).map((frame) => [frame.seq, frame.replace])).toEqual([[1, false]])
  first.receive(inboxFrame(9))
  expect(received, 'an old socket fills nothing').toEqual([1])
  hub.renewNotificationStatus(deck)
  expect(replaces(second).at(-1), 'the first projection is not recycled').toBe(false)
  second.receive(inboxFrame(1))
  expect(replaces(second).at(-1)).toBe(true)

  hub.detach(deck)
  expect(second.sent.at(-1)).toMatchObject({ type: 'notification_status', replace: false })
  expect(second.closed?.reason).toBe('detached')
  const sent = second.sent.length
  hub.refreshNotificationStatus()
  hub.renewNotificationStatus(deck)
  expect(second.sent, 'nothing goes to a released socket').toHaveLength(sent)
})

test('a status that cannot be sent is traced, and the stop revokes every negotiated socket', () => {
  const { hub, bind, reports } = notifyHub()
  const socket = bind()
  socket.receive(inboxFrame(1))
  hub.revokeNotificationStatuses()
  expect(replaces(socket).at(-1), 'revoked at the stop').toBe(false)
  socket.send = () => {
    throw new Error('socket gone')
  }
  hub.renewNotificationStatus(deck)
  expect(reports).toContain('a notification status could not be sent')
})

test('a3_notify_replace needs a3_inbox, a context scope generation and the notify capability on the attachment', () => {
  const withContext = { ...attach, context: a3Context }
  expect(notificationGenerationOf({ ...withContext, capabilities: ['a3_context', 'a3_inbox', 'a3_notify_replace'] })).toBe(1)
  expect(notificationGenerationOf({ ...withContext, capabilities: ['a3_context', 'a3_inbox'] }), 'a3_inbox alone is no authorisation').toBeUndefined()
  expect(notificationGenerationOf({ ...withContext, capabilities: ['a3_context', 'a3_notify_replace'] })).toBeUndefined()
  expect(notificationGenerationOf({ ...attach, capabilities: ['a3_context', 'a3_inbox', 'a3_notify_replace'] })).toBeUndefined()
  expect(notificationGenerationOf(undefined)).toBeUndefined()
})

test('the server grants a3_notify_replace only with a context, a3_inbox, an inbox sink and an availability provider', async () => {
  const context = { group_id: '11111111111111111111111111111111', project_key: 'project-1', scope_generation: 1 }
  const sink = { receive: () => undefined, clear: () => undefined, detach: () => undefined }
  const availability = () => ({ serviceReady: true, maskReady: true, maskVisible: true, rendererAlive: true, dndActive: false })
  const wanted = ['a3_context', 'a3_inbox', 'a3_notify_replace']
  const granted = async (options: Parameters<typeof openServer>[0], body: Record<string, unknown>): Promise<unknown> => {
    const { server } = await openServer(options)
    try {
      const response = await post(server, '/attach', JSON.stringify({ ...attach, ...body }))
      return response.body.capabilities
    } finally {
      await server.close()
    }
  }
  expect(await granted({ inbox: sink, notificationAvailability: availability }, { capabilities: wanted, context })).toEqual(wanted)
  expect(await granted({ inbox: sink }, { capabilities: wanted, context }), 'no availability provider').toEqual(['a3_context', 'a3_inbox'])
  expect(await granted({ notificationAvailability: availability }, { capabilities: wanted, context }), 'no inbox sink').toEqual(['a3_context', 'a3_inbox'])
  expect(await granted({ inbox: sink, notificationAvailability: availability }, { capabilities: ['a3_context', 'a3_inbox'], context }), 'an Avatar-only a3_inbox request').toEqual([
    'a3_context',
    'a3_inbox'
  ])
  expect(await granted({ inbox: sink, notificationAvailability: availability }, { capabilities: wanted }), 'no context').toEqual(['a3_context', 'a3_inbox'])
  expect(await granted({ inbox: sink, notificationAvailability: availability }, { capabilities: ['a3_context', 'a3_notify_replace'], context }), 'no a3_inbox').toEqual(['a3_context'])
})

test('an accepted /state asks the hub to renew its Deck, a refused one does not, and close revokes the statuses', async () => {
  const calls: string[] = []
  const createHub = (hubOptions: AvatarSocketHubOptions): AvatarSocketHub => {
    const real = createAvatarSocketHub(hubOptions)
    return {
      ...real,
      renewNotificationStatus: (identity) => {
        calls.push(`renew ${identity.deckRunId}`)
        real.renewNotificationStatus(identity)
      },
      revokeNotificationStatuses: () => {
        calls.push('revoke')
        real.revokeNotificationStatuses()
      }
    }
  }
  const { server } = await openServer({ createHub })
  let closed = false
  const counters = { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0 }
  try {
    expect(await post(server, '/attach', JSON.stringify(attach))).toMatchObject({ status: 200 })
    expect(calls, 'an attach alone renews nothing').toEqual([])
    expect((await post(server, '/state', JSON.stringify({ identity: deck, counters, unread: 0 }))).status).toBe(200)
    expect(calls, 'the heartbeat renews the lease').toEqual(['renew deck-run-1'])
    expect((await post(server, '/state', JSON.stringify({ identity: otherDeck, counters, unread: 0 }))).status, 'a Deck that is not attached').toBe(409)
    expect(calls).toEqual(['renew deck-run-1'])
    await server.close()
    closed = true
    expect(calls, 'the stop revokes').toEqual(['renew deck-run-1', 'revoke'])
  } finally {
    if (!closed) await server.close()
  }
})

test('a provider that keeps failing is traced once per episode, and again after it recovered', () => {
  const { hub, bind, live, reports } = notifyHub()
  const socket = bind()
  socket.receive(inboxFrame(1))
  const traces = (): number => reports.filter((message) => message === 'the notification availability could not be read').length
  live.providerThrows = true
  hub.renewNotificationStatus(deck)
  hub.renewNotificationStatus(deck)
  expect(traces(), 'two failing renewals, one trace').toBe(1)
  live.providerThrows = false
  hub.renewNotificationStatus(deck)
  expect(traces()).toBe(1)
  live.providerThrows = true
  hub.renewNotificationStatus(deck)
  hub.renewNotificationStatus(deck)
  expect(traces(), 'a new episode is traced again').toBe(2)
})
