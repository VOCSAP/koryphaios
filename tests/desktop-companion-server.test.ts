// CompanionServer.start(): the address it binds comes from detectLan.

import { test, expect, mock, beforeAll, afterAll, beforeEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'
import { reachedWithin } from './_bounded-await'

// bun freezes a mocked specifier's export list for the whole process: this
// must stay the exact surface every other electron mock of the suite exports.
mock.module('electron', () => ({
  ipcMain: { handle: () => undefined, on: () => undefined }
}))

const { CompanionServer } = await import('../desktop/src/main/companion-server.ts')
const { onDeckError } = await import('../desktop/src/main/log.ts')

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

const serverWith = (lan: LanDeps) =>
  new CompanionServer({
    staticDir: join(root, 'static'),
    stateDir: join(root, 'state'),
    journal: () => undefined,
    onStatus: () => undefined,
    lan
  })

const loopbackOnly: LanDeps['interfaces'] = () => ({ 'test-iface': [nic('127.0.0.1')] })

test('start() binds the address detectLan retains and names its interface, and stop() clears both', async () => {
  const server = serverWith({
    probe: async () => '127.0.0.1',
    interfaces: () => ({ decoy: [nic('10.255.255.1')], 'test-iface': [nic('127.0.0.1')] })
  })
  try {
    const info = await reachedWithin(server.start(), 'start()')
    expect(info.url?.startsWith('https://127.0.0.1:')).toBe(true)
    expect(info.lanInterface).toBe('test-iface')
    expect(server.info.lanInterface).toBe('test-iface')
  } finally {
    await reachedWithin(server.stop(true), 'stop()')
  }
  expect(server.info.url).toBeNull()
  expect(server.info.lanInterface).toBeNull()
})

test('a failing probe still starts on the fallback address and traces the failure with its own literal message', async () => {
  const server = serverWith({
    probe: async () => {
      throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' })
    },
    interfaces: loopbackOnly
  })
  try {
    const info = await reachedWithin(server.start(), 'start()')
    expect(info.lanInterface).toBe('test-iface')
  } finally {
    await reachedWithin(server.stop(true), 'stop()')
  }
  expect(events.length).toBe(1)
  expect(events[0]?.scope).toBe('companion')
  expect(events[0]?.text).toContain('probe failed')
})

test('an unusable probe address is traced with its own literal message that does not quote the address', async () => {
  const server = serverWith({ probe: async () => '10.9.9.9', interfaces: loopbackOnly })
  try {
    await reachedWithin(server.start(), 'start()')
  } finally {
    await reachedWithin(server.stop(true), 'stop()')
  }
  expect(events.length).toBe(1)
  expect(events[0]?.scope).toBe('companion')
  expect(events[0]?.text).toContain('not a usable LAN address')
  expect(events[0]?.text).not.toContain('10.9.9.9')
})

test('start() refuses to start when no interface qualifies and leaves no interface name behind', async () => {
  const server = serverWith({ probe: async () => '127.0.0.1', interfaces: () => ({}) })
  await expect(reachedWithin(server.start(), 'start()')).rejects.toThrow('no private LAN interface detected')
  expect(server.info.running).toBe(false)
  expect(server.info.lanInterface).toBeNull()
})
