// CompanionServer.start(): it binds the selected (interface, address) pairs and nothing else.

import { test, expect, mock, spyOn, beforeAll, afterAll, beforeEach } from 'bun:test'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as httpsCreateServer, request as httpsRequest, type Server as HttpsServer } from 'node:https'
import { connect as netConnect, createServer as netServer, type AddressInfo } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generate as generateCert } from 'selfsigned'
import WebSocket from 'ws'
import { PtyReplayRing, ptyReplayHandler } from '../desktop/src/main/pty-replay-ring.ts'
import { REPLAY_BUSY } from '../desktop/src/shared/companion.ts'
import { createReplayFeed } from '../desktop/src/renderer/src/pty-replay-feed.ts'
import type { PtyDataEvent, PtyReplayPage } from '../desktop/src/shared/types.ts'
import { reachedWithin } from './_bounded-await'

// bun freezes a mocked specifier's export list for the whole process: this
// must stay the exact surface every other electron mock of the suite exports.
mock.module('electron', () => ({
  ipcMain: { handle: () => undefined, on: () => undefined }
}))

const { CompanionServer } = await import('../desktop/src/main/companion-server.ts')
const { onDeckError, initDeckLog } = await import('../desktop/src/main/log.ts')
const { broadcast, regHandle, regOn } = await import('../desktop/src/main/api-registry.ts')
const { parseCompanionQrV2Json } = await import('../desktop/src/shared/companion-pairing.ts')

const nic = (address: string): NetworkInterfaceInfo =>
  ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/24`
  }) as NetworkInterfaceInfo

type LanDeps = NonNullable<ConstructorParameters<typeof CompanionServer>[0]['lan']>

let root = ''
let events: Array<{ scope: string; text: string }> = []

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-server-'))
  mkdirSync(join(root, 'static'))
  mkdirSync(join(root, 'state'))
  writeFileSync(join(root, 'static', 'index.html'), '<!doctype html>')
})

beforeEach(() => {
  events = []
  onDeckError((scope, text) => events.push({ scope, text }))
})

afterAll(() => {
  onDeckError(() => undefined)
  rmSync(root, { recursive: true, force: true })
})

const isUtilityPty = (id: string): boolean => id === 'utility'

const serverWith = (lan: LanDeps, label?: { project: string; host: string }) =>
  new CompanionServer({
    staticDir: join(root, 'static'),
    stateDir: join(root, 'state'),
    journal: () => undefined,
    isUtilityPty,
    onStatus: () => undefined,
    label,
    lan
  })

const loopbackOnly: LanDeps['interfaces'] = () => ({ 'test-iface': [nic('127.0.0.1')] })
const ONLY = { lan: { iface: 'test-iface', address: '127.0.0.1' } }

test('start() binds the selected pair and names its interface, and stop() clears both', async () => {
  const server = serverWith({
    probe: async () => '127.0.0.1',
    interfaces: () => ({ decoy: [nic('10.255.255.1')], 'test-iface': [nic('127.0.0.1')] })
  })
  try {
    const info = await reachedWithin(server.start(ONLY), 'start()')
    expect(info.url?.startsWith('https://127.0.0.1:')).toBe(true)
    expect(info.lanInterface).toBe('test-iface')
    expect(server.info.lanInterface).toBe('test-iface')
  } finally {
    await reachedWithin(server.stop(true), 'stop()')
  }
  expect(server.info.url).toBeNull()
  expect(server.info.lanInterface).toBeNull()
})

test('a failing probe still marks the fallback as the default and traces the failure with its own literal message', async () => {
  const server = serverWith({
    probe: async () => {
      throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' })
    },
    interfaces: loopbackOnly
  })
  expect(await reachedWithin(server.interfaces(), 'interfaces()')).toEqual([{ ...ONLY.lan, isDefault: true }])
  expect(events.length).toBe(1)
  expect(events[0]?.scope).toBe('companion')
  expect(events[0]?.text).toContain('probe failed')
})

test('an unusable probe address is traced with its own literal message that does not quote the address', async () => {
  const server = serverWith({ probe: async () => '10.9.9.9', interfaces: loopbackOnly })
  await reachedWithin(server.interfaces(), 'interfaces()')
  expect(events.length).toBe(1)
  expect(events[0]?.scope).toBe('companion')
  expect(events[0]?.text).toContain('not a usable LAN address')
  expect(events[0]?.text).not.toContain('10.9.9.9')
})

// ----- the device-key listener: who is served, and what a revoked session still gets -----

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const idOf = (key: string) => ({ clientKeyFingerprint: key, addr: '127.0.0.1' })

// bun's server socket carries no peer certificate: the test chooses the identity
// the next request or upgrade is read as. The real read is proved in a node child below.
let who: ReturnType<typeof idOf> | null = null
let minted = 0
let journal: string[] = []

interface Started {
  server: InstanceType<typeof CompanionServer>
  info: Awaited<ReturnType<InstanceType<typeof CompanionServer>['start']>>
  wsUrl: string
}

async function withServer<T>(fn: (s: Started) => Promise<T>, extra: { httpTimeoutMs?: number } = {}): Promise<T> {
  journal = []
  const server = new CompanionServer({
    staticDir: join(root, 'static'),
    stateDir: join(root, 'state'),
    journal: (m) => journal.push(m),
    isUtilityPty,
    summary: () => ({ v: 1, working: 2, idle: 0, unknown: 1, background: 0, waiting: 3, unread: 4 }),
    onStatus: () => undefined,
    lan: { probe: async () => '127.0.0.1', interfaces: loopbackOnly },
    identityOf: () => who,
    mintCredential: () => `credential-${++minted}-0123456789`,
    ...extra
  })
  const info = await reachedWithin(server.start(ONLY), 'start()')
  try {
    return await fn({ server, info, wsUrl: `${info.url!.replace('https', 'wss')}/ws` })
  } finally {
    who = null
    await reachedWithin(server.stop(true), 'stop()')
  }
}

/** Admits `key` through the machine, as the operator's local confirmation would, and returns its credential. */
function admitKey(server: InstanceType<typeof CompanionServer>, token: string, key: string): string {
  const proposal = server.auth.proposeCandidate(token, idOf(key))
  if (!proposal.ok) throw new Error(`proposal refused: ${proposal.reason}`)
  expect(server.auth.confirm(proposal.ref)).toEqual({ ok: true })
  const status = server.auth.status(proposal.ref, idOf(key))
  if (status.state !== 'admitted') throw new Error(`not admitted: ${status.state}`)
  return status.credential
}

interface Session {
  ws: WebSocket
  frames: Array<Record<string, unknown>>
  closed: Promise<number>
  send: (frame: unknown) => void
}

function connect(wsUrl: string, key: string | null): Promise<Session> {
  who = key ? idOf(key) : null
  const ws = new WebSocket(wsUrl, { rejectUnauthorized: false })
  const frames: Session['frames'] = []
  ws.on('message', (data) => frames.push(JSON.parse(String(data))))
  ws.on('error', () => undefined)
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
  return reachedWithin(
    new Promise<Session>((resolve, reject) => {
      ws.once('open', () => resolve({ ws, frames, closed, send: (frame) => ws.send(JSON.stringify(frame)) }))
      ws.once('close', () => reject(new Error('closed before open')))
    }),
    'websocket open',
    1500
  )
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 1500
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what}: not reached within 1500 ms`)
    await Bun.sleep(5)
  }
}

async function resumedSession(s: Started, key: string, credential: string): Promise<Session> {
  const session = await connect(s.wsUrl, key)
  session.send({ t: 'hello', cred: credential })
  await until(() => session.frames.some((f) => f.t === 'welcome'), 'welcome')
  return session
}

let counted = 0
regHandle('test:companion-count', () => {
  counted += 1
  return 'counted'
})

function httpsCall(url: string, method: string, path: string, body?: unknown): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return reachedWithin(
    new Promise((resolve, reject) => {
      const req = httpsRequest(`${url}${path}`, { method, rejectUnauthorized: false, agent: false }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    }),
    `${method} ${path}`,
    1500
  )
}

test('a socket from a key that is not admitted never opens, nor one without a readable certificate', async () => {
  await withServer(async (s) => {
    await expect(connect(s.wsUrl, KEY_A)).rejects.toThrow('closed before open')
    await expect(connect(s.wsUrl, null)).rejects.toThrow('closed before open')
    expect(s.info.clients).toBe(0)
  })
})

test('a hello carrying the pairing token pairs nothing; the credential of the admitted key resumes', async () => {
  await withServer(async (s) => {
    const credential = admitKey(s.server, s.info.pairingToken!, KEY_A)
    const withToken = await connect(s.wsUrl, KEY_A)
    withToken.send({ t: 'hello', token: s.info.pairingToken })
    expect(await reachedWithin(withToken.closed, 'close', 1500)).toBe(4401)
    const wrong = await connect(s.wsUrl, KEY_A)
    wrong.send({ t: 'hello', cred: 'credential-0-wrongwrongwrong' })
    expect(await reachedWithin(wrong.closed, 'close', 1500)).toBe(4401)
    const ok = await resumedSession(s, KEY_A, credential)
    expect(ok.frames.find((f) => f.t === 'welcome')).toEqual({ t: 'welcome', cred: '' })
    expect(s.server.info.clients).toBe(1)
  })
})

test('a resumed remote client is refused the candidate list and the local decisions', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    for (const [id, ch] of [[1, 'companion:candidates'], [2, 'companion:confirm'], [3, 'companion:reject']] as const) {
      session.send({ t: 'req', id, ch, args: [] })
      await until(() => session.frames.some((f) => f.t === 'res' && f.id === id), ch)
      expect(session.frames.find((f) => f.t === 'res' && f.id === id)).toEqual({ t: 'res', id, ok: false, error: 'remote-blocked' })
    }
  })
})

const VERDICTS = ['approvals:reply', 'approvals:decline', 'approvals:ack', 'approvals:allow', 'approvals:answers', 'approvals:handback']
const APPROVAL = '3f2b9c1e-7a4d-4e0b-9c55-1d2e3f4a5b6c'
const ANSWER = 'answer-text-that-stays-out'

async function request(session: Session, id: number, ch: string, args: unknown[]): Promise<unknown> {
  session.send({ t: 'req', id, ch, args })
  await until(() => session.frames.some((f) => f.t === 'res' && f.id === id), ch)
  return session.frames.find((f) => f.t === 'res' && f.id === id)
}

const verdictLines = () => journal.filter((line) => line.includes('verdict'))

test('an admitted device reaches each verdict channel, and the journal names the device but not what it answered', async () => {
  const reached: string[] = []
  for (const ch of VERDICTS) regHandle(ch, () => (reached.push(ch), true))
  await withServer(async (s) => {
    const credential = admitKey(s.server, s.info.pairingToken!, KEY_A)
    const session = await resumedSession(s, KEY_A, credential)
    const device = s.server.listDevices()[0]!.id
    for (const [index, ch] of VERDICTS.entries()) {
      const args = ch === 'approvals:answers' ? [APPROVAL, { 'Which?': [ANSWER] }] : [APPROVAL, ANSWER]
      expect(await request(session, index + 1, ch, args)).toEqual({ t: 'res', id: index + 1, ok: true, value: true })
    }
    expect(reached).toEqual(VERDICTS)
    expect(verdictLines()).toEqual(
      VERDICTS.flatMap((ch) =>
        ['requested', 'settled'].map((step) => `companion: verdict ${step}: ${ch} ${APPROVAL} by device ${device} at 127.0.0.1`)
      )
    )
    expect(journal.join('\n')).not.toContain(ANSWER)
    expect(journal.join('\n')).not.toContain(credential)
  })
})

test('a lost or failed verdict is journaled as such, and neither a broker error nor a malformed id is copied', async () => {
  regHandle('approvals:allow', () => false)
  regHandle('approvals:decline', () => Promise.reject(new Error(`broker said: ${ANSWER}`)))
  regHandle('approvals:ack', () => true)
  const consoleError = spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    await withServer(async (s) => {
      const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
      const device = s.server.listDevices()[0]!.id
      const line = (step: string, ch: string, id: string) => `companion: verdict ${step}: ${ch} ${id} by device ${device} at 127.0.0.1`
      await request(session, 1, 'approvals:allow', [APPROVAL])
      expect(await request(session, 2, 'approvals:decline', [APPROVAL])).toEqual({ t: 'res', id: 2, ok: false, error: 'verdict-failed' })
      expect(journal.join('\n')).not.toContain(ANSWER)
      const malformed: unknown[][] = [[`${ANSWER}\n${APPROVAL}`], [`${APPROVAL} ${ANSWER}`], [[APPROVAL]], []]
      for (const [index, args] of malformed.entries()) await request(session, 3 + index, 'approvals:ack', args)
      expect(verdictLines()).toEqual([
        line('requested', 'approvals:allow', APPROVAL),
        line('not settled', 'approvals:allow', APPROVAL),
        line('requested', 'approvals:decline', APPROVAL),
        line('failed', 'approvals:decline', APPROVAL),
        ...malformed.flatMap(() => [line('requested', 'approvals:ack', '(invalid id)'), line('settled', 'approvals:ack', '(invalid id)')])
      ])
    })
    expect(consoleError.mock.calls.flat().join('\n'), 'the failure reaches the log').toContain('remote verdict failed')
    expect(events, 'a reported error would put the broker text in the journal').toEqual([])
  } finally {
    consoleError.mockRestore()
  }
})

test('a token-only hello, a key that is not admitted and a revoked session reach no verdict handler', async () => {
  let reached = 0
  for (const ch of VERDICTS) regHandle(ch, () => (reached += 1))
  await withServer(async (s) => {
    const credential = admitKey(s.server, s.info.pairingToken!, KEY_A)
    const byToken = await connect(s.wsUrl, KEY_A)
    byToken.send({ t: 'hello', token: s.info.pairingToken })
    byToken.send({ t: 'req', id: 1, ch: 'approvals:allow', args: [APPROVAL] })
    expect(await reachedWithin(byToken.closed, 'close', 1500)).toBe(4401)
    await expect(connect(s.wsUrl, KEY_B)).rejects.toThrow('closed before open')
    const session = await resumedSession(s, KEY_A, credential)
    s.server.auth.revoke(KEY_A)
    session.send({ t: 'req', id: 1, ch: 'approvals:allow', args: [APPROVAL] })
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(reached).toBe(0)
    expect(verdictLines()).toEqual([])
  })
})

/** A tile's record, its `pty:replay` handler and the live emission, as the Deck wires them. */
function recordedTile() {
  const ring = new PtyReplayRing(() => ({ cols: 80, rows: 24 }))
  ring.open('tile')
  regHandle('pty:replay', ptyReplayHandler({ ptyReplay: (id, afterSeq, skip) => ring.read(id, afterSeq, skip) }))
  return (data: string) => {
    const e: PtyDataEvent = { id: 'tile', data }
    ring.stamp(e)
    broadcast('pty:data', e)
  }
}

const liveData = (session: Session): string[] =>
  session.frames.flatMap((f) => (f.t === 'ev' && f.ch === 'pty:data' ? [(f.payload as PtyDataEvent).data] : []))

test('an admitted viewer writes each output of a tile once and in order: recorded before it attached, produced during the replay, and missed in light mode', async () => {
  const emit = recordedTile()
  emit('before-attach ')
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    let written = ''
    let requests = 0
    let duringFetch = true
    let settled = 0
    const feed = createReplayFeed({
      term: {
        write: (data, done) => {
          written += data
          done?.()
        },
        resize: () => undefined,
        reset: () => undefined
      },
      fetch: async (afterSeq, skip) => {
        const id = ++requests
        const answer = request(session, id, 'pty:replay', ['tile', afterSeq, skip])
        if (duringFetch) emit('in-the-snapshot ')
        const res = (await answer) as { value: PtyReplayPage }
        if (duringFetch) {
          duringFetch = false
          emit('after-the-snapshot ')
          await until(() => liveData(session).includes('after-the-snapshot '), 'the live frame')
        }
        return res.value
      },
      onSettled: () => (settled += 1),
      reportError: (message) => {
        throw new Error(message)
      }
    })
    session.ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as { t: string; ch: string; payload: PtyDataEvent }
      if (frame.t === 'ev' && frame.ch === 'pty:data') feed.live(frame.payload)
    })

    emit('before-first-shown ')
    feed.catchUp()
    await until(() => settled === 1, 'the first replay')
    expect(written).toBe('before-attach before-first-shown in-the-snapshot after-the-snapshot ')

    session.send({ t: 'mode', mode: 'light' })
    await request(session, ++requests, 'test:companion-count', [])
    emit('in-light-mode ')
    session.send({ t: 'mode', mode: 'full' })
    feed.catchUp()
    await until(() => settled === 2, 'the catch up')
    expect(liveData(session), 'light mode withheld the live frame').not.toContain('in-light-mode ')
    emit('live-again ')
    await until(() => liveData(session).includes('live-again '), 'the live frame')
    expect(written).toBe('before-attach before-first-shown in-the-snapshot after-the-snapshot in-light-mode live-again ')
  })
})

test('a replay asked before the hello closes the socket and sends nothing', async () => {
  recordedTile()('recorded-output')
  await withServer(async (s) => {
    admitKey(s.server, s.info.pairingToken!, KEY_A)
    const session = await connect(s.wsUrl, KEY_A)
    session.send({ t: 'req', id: 1, ch: 'pty:replay', args: ['tile', 0, 0] })
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4401)
    expect(session.frames).toEqual([])
  })
})

/** The two send handlers of a PTY, as the Deck registers them, recording what reaches them. */
function ptySendHandlers() {
  const resized: unknown[][] = []
  const typed: unknown[][] = []
  regOn('pty:resize', (_e: unknown, ...args: unknown[]) => void resized.push(args))
  regOn('pty:input', (_e: unknown, ...args: unknown[]) => void typed.push(args))
  return { resized, typed }
}

test('a pty:resize frame of an admitted client never reaches its handler, while a pty:input frame does', async () => {
  const { resized, typed } = ptySendHandlers()
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    session.send({ t: 'send', ch: 'pty:resize', args: ['tile', 20, 5] })
    session.send({ t: 'send', ch: 'pty:input', args: ['tile', 'ls'] })
    await request(session, 1, 'test:companion-count', [])
    expect(typed, 'the frames are read in order: input reached its handler').toEqual([['tile', 'ls']])
    expect(resized).toEqual([])
  })
})

test('the output of a utility PTY is never sent to an admitted client, and a tile is', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    broadcast('pty:data', { id: 'utility', data: 'sign-in-code-123' })
    broadcast('pty:data', { data: 'no-id-chunk' })
    broadcast('pty:data', { id: 42, data: 'numeric-id-chunk' })
    broadcast('pty:data', null)
    await request(session, 1, 'test:companion-count', [])
    broadcast('pty:data', { id: 'tile', data: 'tile-chunk' })
    await until(() => liveData(session).includes('tile-chunk'), 'the tile frame')
    expect(liveData(session)).toEqual(['tile-chunk'])
  })
})

test('a pty:input frame aimed at a utility PTY, or at no string id, never reaches its handler', async () => {
  const { typed } = ptySendHandlers()
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    for (const args of [['utility', 'claude auth'], [], [42, 'x'], [null, 'x']]) session.send({ t: 'send', ch: 'pty:input', args })
    session.send({ t: 'send', ch: 'pty:input', args: ['tile', 'ls'] })
    await request(session, 1, 'test:companion-count', [])
    expect(typed, 'only the tile received what the phone typed').toEqual([['tile', 'ls']])
  })
})

test('the exit of a utility PTY is never sent to an admitted client, and the exit of a tile is', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    const exits = (): unknown[] => session.frames.flatMap((f) => (f.t === 'ev' && f.ch === 'pty:exit' ? [f.payload] : []))
    broadcast('pty:exit', { id: 'utility', exitCode: 1 })
    broadcast('pty:exit', { exitCode: 0 })
    await request(session, 1, 'test:companion-count', [])
    broadcast('pty:exit', { id: 'tile', exitCode: 0 })
    await until(() => exits().length > 0, 'the tile exit')
    expect(exits()).toEqual([{ id: 'tile', exitCode: 0 }])
  })
})

test('a refused pty:input to a utility PTY is logged once, until an input to a tile is accepted', async () => {
  const { typed } = ptySendHandlers()
  const main = initDeckLog(join(root, 'log'))
  const refusals = (): number => (readFileSync(main.file, 'utf-8').match(/pty:input to a utility terminal refused/g) ?? []).length
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    for (let i = 0; i < 3; i++) session.send({ t: 'send', ch: 'pty:input', args: ['utility', 'x'] })
    await request(session, 1, 'test:companion-count', [])
    expect(refusals(), 'three refused frames, one line').toBe(1)
    session.send({ t: 'send', ch: 'pty:input', args: ['tile', 'ls'] })
    session.send({ t: 'send', ch: 'pty:input', args: ['utility', 'x'] })
    await request(session, 2, 'test:companion-count', [])
    expect(typed).toEqual([['tile', 'ls']])
    expect(refusals(), 'a refusal after an accepted input is a new episode').toBe(2)
  })
})

const REPLAY_ARGS = ['tile', 0, 0]

test('a client has one replay pending at a time, whether the last one succeeded or failed', async () => {
  const gates: { resolve: () => void; reject: () => void }[] = []
  regHandle('pty:replay', () => new Promise((resolve, reject) => gates.push({ resolve: () => resolve(null), reject: () => reject(new Error('gone')) })))
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    const answered = (id: number) => session.frames.find((f) => f.t === 'res' && f.id === id)
    for (const [id, settle] of [[1, 'reject'], [3, 'resolve']] as const) {
      session.send({ t: 'req', id, ch: 'pty:replay', args: REPLAY_ARGS })
      expect(await request(session, id + 1, 'pty:replay', REPLAY_ARGS)).toEqual({ t: 'res', id: id + 1, ok: false, error: REPLAY_BUSY })
      expect(await request(session, 100 + id, 'test:companion-count', [])).toMatchObject({ ok: true })
      expect(gates, 'the refused request produces no page').toHaveLength((id + 1) / 2)
      gates.at(-1)![settle]()
      await until(() => answered(id) !== undefined, 'the pending replay')
    }
    expect(answered(3)).toEqual({ t: 'res', id: 3, ok: true, value: null })
  })
})

test('a client whose socket is at the backpressure cap is refused a replay until it drains', async () => {
  let produced = 0
  regHandle('pty:replay', () => ((produced += 1), null))
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    const [ctx] = (s.server as unknown as { clients: Set<{ ws: object }> }).clients
    let buffered = 4 * 1024 * 1024
    Object.defineProperty(ctx!.ws, 'bufferedAmount', { configurable: true, get: () => buffered })
    expect(await request(session, 1, 'pty:replay', REPLAY_ARGS)).toEqual({ t: 'res', id: 1, ok: false, error: REPLAY_BUSY })
    expect(produced).toBe(0)
    buffered -= 1
    expect(await request(session, 2, 'pty:replay', REPLAY_ARGS)).toEqual({ t: 'res', id: 2, ok: true, value: null })
    expect(produced).toBe(1)
  })
})

test('once the admission ends, a broadcast event and a late async result are not sent and the socket closes', async () => {
  let release!: (v: string) => void
  const gate = new Promise<string>((resolve) => (release = resolve))
  regHandle('test:companion-slow', () => gate)
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    session.send({ t: 'req', id: 1, ch: 'companion:candidates', args: [] })
    session.send({ t: 'req', id: 7, ch: 'test:companion-slow', args: [] })
    await until(() => session.frames.some((f) => f.t === 'res' && f.id === 1), 'ordered round trip')
    s.server.auth.revoke(KEY_A)
    broadcast('sessions:changed', { n: 1 })
    release('late')
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(session.frames.filter((f) => f.t === 'ev' || (f.t === 'res' && f.id === 7))).toEqual([])
  })
})

test('a heartbeat sends a live session its ping and hb, and a revoked one no frame at all', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    let pings = 0
    session.ws.on('ping', () => (pings += 1))
    const beat = () => (s.server as unknown as { heartbeat(): void }).heartbeat()
    beat()
    await until(() => pings === 1 && session.frames.some((f) => f.t === 'hb'), 'ping and hb of a live session')
    s.server.auth.revoke(KEY_A)
    beat()
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(pings, 'the revoked session is not even pinged').toBe(1)
    expect(session.frames.filter((f) => f.t === 'hb')).toHaveLength(1)
  })
})

test('a POST body or a header block that never ends is cut within the HTTP timeout, and the cut is traced', async () => {
  await withServer(async (s) => {
    who = idOf(KEY_B)
    const port = Number(new URL(s.info.url!).port)
    for (const partial of [
      'POST /companion/v2/propose HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nhello',
      'POST /companion/v2/propose HTTP/1.1\r\nHost: x\r\n'
    ]) {
      const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => socket.write(partial))
      socket.on('error', () => undefined)
      socket.resume()
      await reachedWithin(new Promise<void>((resolve) => socket.on('close', () => resolve())), 'the request being cut', 3000)
    }
    expect(events.some((e) => e.scope === 'companion' && e.text.includes('enrolment request failed'))).toBe(true)
  }, { httpTimeoutMs: 300 })
})

test('an oversized body is a 413 the client reads, an invalid one a 400', async () => {
  await withServer(async (s) => {
    who = idOf(KEY_B)
    const big = await httpsCall(s.info.url!, 'POST', '/companion/v2/propose', { token: 'x'.repeat(8192) })
    expect(big.status).toBe(413)
    const bad = await httpsCall(s.info.url!, 'POST', '/companion/v2/propose', '{')
    expect(bad.status).toBe(400)
  })
})

test('the frame after a revoke is not dispatched and closes the socket', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    const before = counted
    s.server.auth.revoke(KEY_A)
    session.send({ t: 'req', id: 1, ch: 'test:companion-count', args: [] })
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(counted).toBe(before)
  })
})

test('a new admission of the same key does not bring the old session back to life', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    const before = counted
    const token2 = 'N'.repeat(43)
    s.server.auth.arm(token2)
    admitKey(s.server, token2, KEY_A)
    expect(s.server.auth.isCurrentlyAdmitted(idOf(KEY_A))).toBe(true)
    session.send({ t: 'req', id: 1, ch: 'test:companion-count', args: [] })
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(counted).toBe(before)
  })
})

test('a heartbeat does not bring the old session back to life when the same key is admitted again', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    let pings = 0
    session.ws.on('ping', () => (pings += 1))
    const token2 = 'N'.repeat(43)
    s.server.auth.arm(token2)
    admitKey(s.server, token2, KEY_A)
    expect(s.server.auth.isCurrentlyAdmitted(idOf(KEY_A))).toBe(true)
    ;(s.server as unknown as { heartbeat(): void }).heartbeat()
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(pings, 'the old session is not pinged although its key is admitted again').toBe(0)
    expect(session.frames.filter((f) => f.t === 'hb')).toEqual([])
  })
})

test('revoking one device, or all of them, closes its sockets and empties the list', async () => {
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    const [device] = s.server.listDevices()
    expect(device).toMatchObject({ addr: '127.0.0.1' })
    expect(s.server.revokeDevice('nope')).toBe(false)
    expect(s.server.revokeDevice(device!.id)).toBe(true)
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(s.server.listDevices()).toEqual([])
  })
  await withServer(async (s) => {
    const session = await resumedSession(s, KEY_A, admitKey(s.server, s.info.pairingToken!, KEY_A))
    expect(s.server.revokeAllDevices()).toBe(1)
    expect(await reachedWithin(session.closed, 'close', 1500)).toBe(4403)
    expect(s.server.revokeAllDevices()).toBe(0)
  })
})

test('the QR carries the Deck names cleaned, and a name that cannot be written is left out without breaking the status', async () => {
  const labelOf = async (label?: { project: string; host: string }) => {
    const server = serverWith({ probe: async () => '127.0.0.1', interfaces: loopbackOnly }, label)
    try {
      const info = await reachedWithin(server.start(ONLY), 'start()')
      const parsed = parseCompanionQrV2Json(info.qr!)
      if (!parsed.ok) throw new Error(`QR refused: ${parsed.reason}`)
      return parsed.qr.label
    } finally {
      await reachedWithin(server.stop(true), 'stop()')
    }
  }
  expect(await labelOf({ project: ' my "app"‮ ', host: 'DESKTOP-1' })).toEqual({ project: 'my app', host: 'DESKTOP-1' })
  expect(await labelOf({ project: '', host: 'DESKTOP-1' })).toBeUndefined()
  expect(await labelOf()).toBeUndefined()
})

test('the QR names this Deck, this arming, this address and this certificate until the token is consumed', async () => {
  let deckId = ''
  await withServer(async (s) => {
    const parsed = parseCompanionQrV2Json(s.info.qr!)
    if (!parsed.ok) throw new Error(`QR refused: ${parsed.reason}`)
    expect(s.info.qr!.includes('\\')).toBe(false)
    expect(parsed.qr.token).toBe(s.info.pairingToken!)
    expect(parsed.qr.armEpoch).toBe(s.server.auth.currentEpoch!)
    expect(parsed.qr.endpoints).toEqual([{ origin: s.info.url!, serverCertFingerprint: s.info.certFingerprint }])
    deckId = parsed.qr.deckId
    admitKey(s.server, s.info.pairingToken!, KEY_A)
    expect(s.server.info.qr).toBeNull()
    expect(s.server.info.pairingToken).toBeNull()
  })
  const server = serverWith({ probe: async () => '127.0.0.1', interfaces: loopbackOnly })
  const qrOfNextStart = async () => {
    const info = await reachedWithin(server.start(ONLY), 'start()')
    const parsed = parseCompanionQrV2Json(info.qr!)
    if (!parsed.ok) throw new Error(`QR refused: ${parsed.reason}`)
    return parsed.qr
  }
  try {
    const first = await qrOfNextStart()
    const second = await qrOfNextStart()
    expect(second.deckId, 'one Deck keeps its identity across a companion restart').toBe(first.deckId)
    expect(second.token).not.toBe(first.token)
    expect(second.armEpoch).not.toBe(first.armEpoch)
    expect(first.deckId, 'another Deck instance is another deckId').not.toBe(deckId)
  } finally {
    await reachedWithin(server.stop(true), 'stop()')
  }
})

test('a stopped server publishes no QR', async () => {
  const server = serverWith({ probe: async () => '127.0.0.1', interfaces: loopbackOnly })
  expect(server.info.qr).toBeNull()
  await reachedWithin(server.start(ONLY), 'start()')
  expect(server.info.qr).not.toBeNull()
  await reachedWithin(server.stop(true), 'stop()')
  expect(server.info.qr).toBeNull()
})

test('the credential reaches neither the status, the device list nor the journal', async () => {
  await withServer(async (s) => {
    const credential = admitKey(s.server, s.info.pairingToken!, KEY_A)
    const session = await resumedSession(s, KEY_A, credential)
    session.ws.close()
    await reachedWithin(session.closed, 'close', 1500)
    expect(JSON.stringify([s.server.info, s.server.listDevices(), journal])).not.toContain(credential)
  })
})

test('over the real listener, a browser reads the explainer, an admitted key the bundle, and a candidate key enrols', async () => {
  await withServer(async (s) => {
    who = null
    const browser = await httpsCall(s.info.url!, 'GET', '/')
    expect(browser.body).toContain('Parastatès')
    expect(browser.headers['cache-control']).toBe('no-store')

    who = idOf(KEY_B)
    const proposed = await httpsCall(s.info.url!, 'POST', '/companion/v2/propose', { token: s.info.pairingToken })
    expect(proposed.status).toBe(200)
    expect(s.server.auth.pendingCandidates().map((c) => c.ref.clientKeyFingerprint)).toEqual([KEY_B])
    expect((await httpsCall(s.info.url!, 'GET', '/')).body, 'a candidate is not an admitted key').toContain('Parastatès')

    const ref = JSON.parse(proposed.body).ref
    expect(s.server.auth.confirm(ref)).toEqual({ ok: true })
    const status = await httpsCall(s.info.url!, 'POST', '/companion/v2/status', { ref })
    expect(JSON.parse(status.body).credential).toMatch(/^credential-/)
    expect(status.headers['cache-control']).toBe('no-store')
    const bundle = await httpsCall(s.info.url!, 'GET', '/')
    expect(bundle.body).toBe('<!doctype html>')
  })
})

test('over the real listener, the summary is read by an admitted key only and carries counts and nothing else', async () => {
  await withServer(async (s) => {
    admitKey(s.server, s.info.pairingToken!, KEY_A)
    for (const key of [null, KEY_B]) {
      who = key ? idOf(key) : null
      const refused = await httpsCall(s.info.url!, 'POST', '/companion/summary', {})
      expect(refused.headers['content-type'], `as ${key}`).toContain('text/html')
      expect(refused.body).not.toContain('"working"')
    }
    who = idOf(KEY_A)
    const read = await httpsCall(s.info.url!, 'POST', '/companion/summary', {})
    expect(read.status).toBe(200)
    expect(read.headers['content-type']).toContain('application/json')
    expect(JSON.parse(read.body)).toEqual({ v: 1, working: 2, idle: 0, unknown: 1, background: 0, waiting: 3, unread: 4 })
  })
})

test('the production listener uses the device key read from its request socket', async () => {
  const expectedSummary = { v: 1 as const, working: 2, idle: 0, unknown: 1, background: 0, waiting: 3, unread: 4 }
  let handleRequest: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
  const server = new CompanionServer({
    staticDir: join(root, 'static'),
    stateDir: join(root, 'state'),
    journal: () => undefined,
    isUtilityPty,
    summary: () => expectedSummary,
    onStatus: () => undefined,
    lan: { probe: async () => '127.0.0.1', interfaces: loopbackOnly },
    createServer: ((...args: Parameters<typeof httpsCreateServer>) => {
      handleRequest = args[1] as typeof handleRequest
      return httpsCreateServer(...args)
    }) as typeof httpsCreateServer
  })
  const device = await generateCert([{ name: 'commonName', value: 'device' }], { keySize: 2048, algorithm: 'sha256' })
  const certificate = new X509Certificate(device.cert)
  const fingerprint = createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
  const info = await reachedWithin(server.start(ONLY), 'start()')
  try {
    admitKey(server, info.pairingToken!, fingerprint)
    const requestHandler = handleRequest
    if (!requestHandler) throw new Error('the production listener did not install its request handler')
    const readSummary = (raw?: Buffer) => {
      let status = 0
      let headers: Record<string, string> = {}
      let body = ''
      const getPeerCertificate = mock((_detailed: boolean) => (raw ? { raw } : {}))
      const response = {
        headersSent: false,
        writeHead(code: number, nextHeaders: Record<string, string>) {
          status = code
          headers = nextHeaders
          this.headersSent = true
          return this
        },
        end(chunk = '') {
          body += String(chunk)
          return this
        }
      }
      requestHandler(
        { method: 'POST', url: '/companion/summary', socket: { remoteAddress: '127.0.0.1', getPeerCertificate } } as unknown as IncomingMessage,
        response as unknown as ServerResponse
      )
      return { status, headers, body, getPeerCertificate }
    }

    const admitted = readSummary(certificate.raw)
    expect(admitted.getPeerCertificate).toHaveBeenCalledWith(true)
    expect(admitted.status).toBe(200)
    expect(admitted.headers['content-type']).toContain('application/json')
    expect(JSON.parse(admitted.body)).toEqual(expectedSummary)

    const refused = readSummary()
    expect(refused.getPeerCertificate).toHaveBeenCalledWith(true)
    expect(refused.headers['content-type']).toContain('text/html')
    expect(refused.body).not.toContain('"working"')
  } finally {
    await reachedWithin(server.stop(true), 'stop()')
  }
})

// ----- two listeners, one Deck -----

const LAN_IP = '127.0.0.1'
const VPN_IP = '127.0.0.2'
// macOS answers only 127.0.0.1 on loopback unless an alias is added.
const secondLoopback = await new Promise<boolean>((resolve) => {
  const probe = netServer()
  probe.once('error', () => resolve(false))
  probe.listen(0, VPN_IP, () => probe.close(() => resolve(true)))
})

type Nets = NonNullable<LanDeps['interfaces']> extends () => infer R ? R : never
const bothNics = (): Nets => ({ Ethernet: [nic(LAN_IP)], WireGuard: [nic(VPN_IP)] })
const BOTH = { lan: { iface: 'Ethernet', address: LAN_IP }, vpn: { iface: 'WireGuard', address: VPN_IP } }

interface Rig {
  server: InstanceType<typeof CompanionServer>
  nets: Nets
  /** Every listener ever created, listening or not, in creation order. */
  listeners: HttpsServer[]
  /** The port of each successful bind, in order. */
  ports: number[]
  /** Stands for the interface timer; returns once the lifecycle queue has drained. */
  check: () => Promise<void>
  unwatched: number
}

function rig(nets: Nets = bothNics()): Rig {
  let check: () => void = () => {
    throw new Error('the interfaces are not watched')
  }
  const r = { nets, listeners: [] as HttpsServer[], ports: [] as number[], unwatched: 0 } as Rig
  r.server = new CompanionServer({
    staticDir: join(root, 'static'),
    stateDir: join(root, 'state'),
    journal: (m) => journal.push(m),
    isUtilityPty,
    onStatus: () => undefined,
    lan: { probe: async () => LAN_IP, interfaces: () => r.nets },
    identityOf: () => who,
    mintCredential: () => `credential-${++minted}-0123456789`,
    watchInterfaces: (tick) => {
      check = tick
      return () => {
        r.unwatched += 1
      }
    },
    createServer: ((...args: Parameters<typeof httpsCreateServer>) => {
      const created = httpsCreateServer(...args)
      r.listeners.push(created as HttpsServer)
      created.on('listening', () => r.ports.push((created.address() as AddressInfo).port))
      return created
    }) as typeof httpsCreateServer
  })
  r.check = async () => {
    check()
    await reachedWithin(r.server.settled(), 'interface check')
  }
  return r
}

async function withRig(fn: (r: Rig) => Promise<void>, nets?: Nets): Promise<void> {
  journal = []
  const r = rig(nets)
  try {
    await fn(r)
  } finally {
    who = null
    await reachedWithin(r.server.stop(true), 'stop()')
  }
}

const startBoth = (r: Rig) => reachedWithin(r.server.start(BOTH), 'start()')
const wsOf = (url: string) => `${url.replace('https', 'wss')}/ws`
const listening = (r: Rig) => r.listeners.filter((s) => s.listening)
const boundAddress = (s: HttpsServer) => s.address() as AddressInfo

function refusedOrAccepted(url: string): Promise<string> {
  const { hostname, port } = new URL(url)
  return reachedWithin(
    new Promise<string>((resolve) => {
      const socket = netConnect(Number(port), hostname, () => {
        socket.destroy()
        resolve('accepted')
      })
      socket.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'))
    }),
    `connect ${url}`,
    3000
  )
}

function servedCertificate(url: string): Promise<{ sha256: string; names: string }> {
  const { hostname, port } = new URL(url)
  return reachedWithin(
    new Promise((resolve, reject) => {
      const socket = tlsConnect({ host: hostname, port: Number(port), rejectUnauthorized: false }, () => {
        const peer = socket.getPeerCertificate()
        socket.destroy()
        resolve({ sha256: peer.fingerprint256.replace(/:/g, '').toLowerCase(), names: peer.subjectaltname ?? '' })
      })
      socket.on('error', reject)
    }),
    `certificate of ${url}`,
    3000
  )
}

test.skipIf(!secondLoopback)('a key enrolled on the LAN listener resumes on the VPN one, and revoking cuts both (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const info = await startBoth(r)
    const [lan, vpn] = info.endpoints
    expect(info.endpoints.map((e) => [e.role, e.iface, e.state, new URL(e.url).hostname])).toEqual([
      ['lan', 'Ethernet', 'listening', LAN_IP],
      ['vpn', 'WireGuard', 'listening', VPN_IP]
    ])
    expect([info.url, info.lanInterface]).toEqual([lan!.url, 'Ethernet'])
    const qr = parseCompanionQrV2Json(info.qr!)
    if (!qr.ok) throw new Error(`QR refused: ${qr.reason}`)
    expect(qr.qr.endpoints).toEqual([
      { origin: lan!.url, serverCertFingerprint: info.certFingerprint },
      { origin: vpn!.url, serverCertFingerprint: info.certFingerprint }
    ])

    const credential = admitKey(r.server, info.pairingToken!, KEY_A)
    const onLan = await resumedSession({ wsUrl: wsOf(lan!.url) } as Started, KEY_A, credential)
    const onVpn = await resumedSession({ wsUrl: wsOf(vpn!.url) } as Started, KEY_A, credential)
    expect(r.server.info.clients).toBe(2)

    expect(r.server.revokeDevice(r.server.listDevices()[0]!.id)).toBe(true)
    expect(await reachedWithin(onLan.closed, 'LAN close', 1500)).toBe(4403)
    expect(await reachedWithin(onVpn.closed, 'VPN close', 1500)).toBe(4403)
    for (const endpoint of [lan!, vpn!]) {
      await expect(connect(wsOf(endpoint.url), KEY_A), endpoint.role).rejects.toThrow('closed before open')
    }
  })
})

test.skipIf(!secondLoopback)('both listeners serve the certificate the QR pins, naming both addresses (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const info = await startBoth(r)
    for (const endpoint of info.endpoints) {
      const served = await servedCertificate(endpoint.url)
      expect(served.sha256, endpoint.role).toBe(info.certFingerprint)
      expect(served.names).toContain(`IP Address:${LAN_IP}`)
      expect(served.names).toContain(`IP Address:${VPN_IP}`)
    }
  })
})

test('a second listener that cannot bind closes the first, arms nothing and publishes no QR', async () => {
  await withRig(
    async (r) => {
      const armed = spyOn(r.server.auth, 'arm')
      const start = r.server.start({ lan: BOTH.lan, vpn: { iface: 'WireGuard', address: '10.255.255.1' } })
      await expect(reachedWithin(start, 'start()')).rejects.toThrow('companion-bind-failed')
      expect(r.ports, 'the first listener did bind before the second failed').toHaveLength(1)
      expect(listening(r)).toEqual([])
      expect(await refusedOrAccepted(`https://${LAN_IP}:${r.ports[0]}`)).toBe('ECONNREFUSED')
      expect(armed).not.toHaveBeenCalled()
      expect([r.server.info.running, r.server.info.qr, r.server.info.endpoints]).toEqual([false, null, []])
      expect(events.map((e) => e.text).join('\n')).toContain('could not bind')
    },
    { Ethernet: [nic(LAN_IP)], WireGuard: [nic('10.255.255.1')] }
  )
})

test('a missing, malformed or unenumerated selection is refused and nothing is bound in its place', async () => {
  await withRig(
    async (r) => {
      const table: Array<[unknown, string]> = [
        [undefined, 'companion-selection-invalid'],
        [null, 'companion-selection-invalid'],
        [{ lan: { iface: 'Ethernet', address: '10.9.9.9' } }, 'companion-interface-unavailable'],
        [{ lan: { iface: 'WireGuard', address: LAN_IP } }, 'companion-interface-unavailable'],
        [{ lan: { iface: 'Ethernet', address: '0.0.0.0' } }, 'companion-interface-unavailable'],
        [{ lan: { iface: 'Public', address: '8.8.8.8' } }, 'companion-interface-unavailable'],
        [{ lan: BOTH.lan, vpn: { iface: 'WireGuard', address: '10.9.9.9' } }, 'companion-interface-unavailable'],
        [{ lan: BOTH.lan, vpn: BOTH.lan }, 'companion-selection-invalid'],
        [{ vpn: BOTH.vpn }, 'companion-selection-invalid'],
        [{ lan: LAN_IP }, 'companion-selection-invalid'],
        ['Ethernet', 'companion-selection-invalid']
      ]
      for (const [selection, code] of table) {
        await expect(reachedWithin(r.server.start(selection), 'start()'), JSON.stringify(selection)).rejects.toThrow(code)
      }
      expect(r.listeners).toEqual([])
      expect(r.server.info.running).toBe(false)
    },
    { ...bothNics(), Public: [nic('8.8.8.8')] }
  )
})

test.skipIf(!secondLoopback)('only the selected pairs are bound, however many private cards there are (needs a second loopback address)', async () => {
  await withRig(
    async (r) => {
      await startBoth(r)
      expect(listening(r).map((s) => boundAddress(s).address)).toEqual([LAN_IP, VPN_IP])
      await reachedWithin(r.server.start({ lan: BOTH.lan }), 'start() on the LAN only')
      expect(listening(r).map((s) => boundAddress(s).address)).toEqual([LAN_IP])
      expect(r.server.info.endpoints.map((e) => e.role)).toEqual(['lan'])
    },
    { ...bothNics(), 'vEthernet (WSL)': [nic('172.31.64.1')] }
  )
})

test.skipIf(!secondLoopback)('losing the VPN closes its listener and sockets only, and the same address returns on the same port (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const info = await startBoth(r)
    const [lan, vpn] = info.endpoints
    const epoch = r.server.auth.currentEpoch
    r.nets = { Ethernet: [nic(LAN_IP)] }
    await r.check()
    expect(r.server.info.qr, 'the descriptor is frozen for the arming').toBe(info.qr)
    r.nets = bothNics()
    await r.check()

    const credential = admitKey(r.server, info.pairingToken!, KEY_A)
    const onLan = await resumedSession({ wsUrl: wsOf(lan!.url) } as Started, KEY_A, credential)
    const onVpn = await resumedSession({ wsUrl: wsOf(vpn!.url) } as Started, KEY_A, credential)
    r.nets = { Ethernet: [nic(LAN_IP)] }
    await r.check()
    await reachedWithin(onVpn.closed, 'VPN close', 1500)
    expect(await refusedOrAccepted(vpn!.url)).toBe('ECONNREFUSED')
    expect(onLan.ws.readyState).toBe(WebSocket.OPEN)
    expect(r.server.info.endpoints.map((e) => [e.url, e.state])).toEqual([
      [lan!.url, 'listening'],
      [vpn!.url, 'interface-lost']
    ])
    expect([r.server.info.running, r.server.auth.currentEpoch, r.server.listDevices().length]).toEqual([true, epoch, 1])

    r.nets = bothNics()
    await r.check()
    expect(r.server.info.endpoints.map((e) => [e.url, e.state])).toEqual([
      [lan!.url, 'listening'],
      [vpn!.url, 'listening']
    ])
    await resumedSession({ wsUrl: wsOf(vpn!.url) } as Started, KEY_A, credential)
  })
})

test.skipIf(!secondLoopback)('a new VPN address adds nothing: the endpoint stays lost until another start (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const info = await startBoth(r)
    r.nets = { Ethernet: [nic(LAN_IP)], WireGuard: [nic('127.0.0.3')] }
    await r.check()
    expect(r.listeners).toHaveLength(2)
    expect(r.server.info.endpoints.map((e) => [e.url, e.state])).toEqual([
      [info.endpoints[0]!.url, 'listening'],
      [info.endpoints[1]!.url, 'interface-lost']
    ])
    expect(r.server.info.qr).toBe(info.qr)
  })
})

test.skipIf(!secondLoopback)('the VPN address moving to another card loses the endpoint and is not rebound (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const info = await startBoth(r)
    r.nets = { Ethernet: [nic(LAN_IP)], Decoy: [nic(VPN_IP)] }
    await r.check()
    await r.check()
    expect(r.server.info.endpoints.map((e) => [e.iface, e.state])).toEqual([
      ['Ethernet', 'listening'],
      ['WireGuard', 'interface-lost']
    ])
    expect(await refusedOrAccepted(info.endpoints[1]!.url)).toBe('ECONNREFUSED')
    expect(r.listeners, 'no listener was created after the start').toHaveLength(2)
  })
})

const ambiguousVpn = (): Nets => ({ ...bothNics(), Decoy: [nic(VPN_IP)] })

test.skipIf(!secondLoopback)('an address a second card starts carrying loses the endpoint and closes its listener (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const info = await startBoth(r)
    r.nets = ambiguousVpn()
    await r.check()
    await r.check()
    expect(r.server.info.endpoints.map((e) => [e.iface, e.state])).toEqual([
      ['Ethernet', 'listening'],
      ['WireGuard', 'interface-lost']
    ])
    expect(await refusedOrAccepted(info.endpoints[1]!.url)).toBe('ECONNREFUSED')
    expect(r.listeners, 'no listener was created after the start').toHaveLength(2)
  })
})

test.skipIf(!secondLoopback)('once the chosen card alone carries the address again, the endpoint is rebound on the same port (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const vpn = (await startBoth(r)).endpoints[1]!
    r.nets = ambiguousVpn()
    await r.check()
    expect(r.server.info.endpoints[1]).toEqual({ ...vpn, state: 'interface-lost' })
    r.nets = bothNics()
    await r.check()
    expect(r.server.info.endpoints[1]).toEqual(vpn)
    expect(listening(r)).toHaveLength(2)
  })
})

test.skipIf(!secondLoopback)('a saved port taken meanwhile leaves the endpoint unavailable, on no other port (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    const vpn = (await startBoth(r)).endpoints[1]!
    r.nets = { Ethernet: [nic(LAN_IP)] }
    await r.check()
    const squatter = netServer()
    await new Promise<void>((resolve) => squatter.listen(Number(new URL(vpn.url).port), VPN_IP, resolve))
    try {
      r.nets = bothNics()
      await r.check()
      await r.check()
      expect(r.server.info.endpoints[1]).toEqual({ ...vpn, state: 'port-unavailable' })
      expect(listening(r)).toHaveLength(1)
      expect(events.filter((e) => e.text.includes('rebind')), 'traced once, not at every check').toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()))
    }
    await r.check()
    expect(r.server.info.endpoints[1]).toEqual(vpn)
  })
})

test.skipIf(!secondLoopback)('Stop cancels a rebind in flight and a check arriving afterwards (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    await startBoth(r)
    r.nets = { Ethernet: [nic(LAN_IP)] }
    await r.check()
    r.nets = bothNics()
    const rebind = r.check()
    await reachedWithin(r.server.stop(true), 'stop()')
    await rebind
    expect(listening(r)).toEqual([])
    await r.check()
    expect(listening(r)).toEqual([])
    expect([r.server.info.running, r.unwatched]).toEqual([false, 1])
  })
})

test.skipIf(!secondLoopback)('with every endpoint lost the server still runs, and Stop disarms once (needs a second loopback address)', async () => {
  await withRig(async (r) => {
    await startBoth(r)
    r.nets = {}
    await r.check()
    expect([r.server.info.running, ...r.server.info.endpoints.map((e) => e.state)]).toEqual([true, 'interface-lost', 'interface-lost'])
    const disarmed = spyOn(r.server.auth, 'disarm')
    await reachedWithin(r.server.stop(true), 'stop()')
    await reachedWithin(r.server.stop(true), 'stop() again')
    expect(disarmed).toHaveBeenCalledTimes(1)
    expect(r.server.info.endpoints).toEqual([])
  })
})

// A real handshake needs node: bun's server socket has no getPeerCertificate.
const nodeBin = Bun.which('node')

test.skipIf(!nodeBin)('a node listener reads the device key from a real mTLS handshake, and a resumed session still presents it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-mtls-'))
  try {
    const device = await generateCert([{ name: 'commonName', value: 'device' }], { keySize: 2048, algorithm: 'sha256' })
    const host = await generateCert([{ name: 'commonName', value: 'host' }], { keySize: 2048, algorithm: 'sha256' })
    writeFileSync(join(dir, 'client.key'), device.private)
    writeFileSync(join(dir, 'client.crt'), device.cert)
    writeFileSync(join(dir, 'server.key'), host.private)
    writeFileSync(join(dir, 'server.crt'), host.cert)
    writeFileSync(join(dir, 'child.mjs'), NODE_CHILD)
    const spki = new X509Certificate(device.cert).publicKey.export({ type: 'spki', format: 'der' })
    const expected = createHash('sha256').update(spki).digest('hex')
    const tlsModule = pathToFileURL(join(import.meta.dir, '..', 'desktop', 'src', 'main', 'companion-tls.ts')).href
    const run = Bun.spawnSync([nodeBin!, join(dir, 'child.mjs'), dir, tlsModule], { stdout: 'pipe', stderr: 'pipe' })
    expect(run.exitCode, run.stderr.toString()).toBe(0)
    const out = JSON.parse(run.stdout.toString())
    expect(out.withCert.identity).toEqual({ clientKeyFingerprint: expected, addr: '127.0.0.1' })
    expect(out.withoutCert.identity).toBeNull()
    expect(out.first.identity.clientKeyFingerprint).toBe(expected)
    expect(out.second.reused, 'the second request resumed the first TLS session').toBe(true)
    expect(out.second.identity.clientKeyFingerprint, 'a resumed session still presents the key: the live check decides').toBe(expected)
    expect(out.errors).toEqual([])
    expect(out.slowClosedMs, 'node cut a body that never ends within the injected timeout (-1: still open after 3 s)').toBeGreaterThan(0)
    expect(out.slowClosedMs).toBeLessThan(3000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const NODE_CHILD = `
import https from 'node:https'
import tls from 'node:tls'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const [dir, tlsModule] = process.argv.slice(2)
const { companionTlsOptions, identityFromSocket } = await import(tlsModule)
const read = (f) => readFileSync(join(dir, f), 'utf8')
const errors = []
const server = https.createServer(companionTlsOptions(read('server.key'), read('server.crt'), 300), (req, res) => {
  if (req.url === '/slow') {
    req.on('data', () => {})
    req.on('error', () => {})
    return
  }
  const identity = identityFromSocket(req.socket, (e) => errors.push(String(e)))
  res.end(JSON.stringify({ identity, reused: req.socket.isSessionReused() }))
})
await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
const port = server.address().port
const get = (extra) => new Promise((ok) => {
  const q = https.get({ host: '127.0.0.1', port, path: '/', rejectUnauthorized: false, ...extra }, (res) => {
    let b = ''
    res.on('data', (c) => (b += c))
    res.on('end', () => ok(JSON.parse(b)))
  })
  q.on('error', (e) => ok({ error: String(e.code || e) }))
})
const mine = { key: read('client.key'), cert: read('client.crt') }
const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 4, ...mine })
const slowClosedMs = await new Promise((ok) => {
  const t0 = Date.now()
  const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
    s.write('POST /slow HTTP/1.1\\r\\nHost: x\\r\\nContent-Length: 100\\r\\n\\r\\nhello')
  })
  s.on('error', () => {})
  s.resume()
  s.on('close', () => ok(Date.now() - t0))
  setTimeout(() => ok(-1), 3000)
})
const out = {
  slowClosedMs,
  withCert: await get({ ...mine, agent: false }),
  withoutCert: await get({ agent: false }),
  first: await get({ agent }),
  second: await get({ agent }),
  errors
}
console.log(JSON.stringify(out))
server.close()
process.exit(0)
`
