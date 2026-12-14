// The LAN address the companion server binds to and pins in its certificate.

import { test, expect } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { NetworkInterfaceInfo } from 'node:os'
import {
  detectLan,
  listCompanionInterfaces,
  pickLanChoice,
  probeDefaultRouteAddress,
  resolveSelection,
  ROUTE_PROBE_TARGET,
  type ProbeSocket
} from '../desktop/src/main/companion-lan'

type Nets = Record<string, NetworkInterfaceInfo[]>

const nic = (address: string, opts: { internal?: boolean; family?: 'IPv4' | 'IPv6' } = {}): NetworkInterfaceInfo =>
  ({
    address,
    netmask: '255.255.255.0',
    family: opts.family ?? 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: opts.internal ?? false,
    cidr: `${address}/24`
  }) as NetworkInterfaceInfo

const HYPERV = 'vEthernet (Default Switch)'
const WIFI = 'Wi-Fi'

const workstation = (): Nets => ({
  [HYPERV]: [nic('172.31.64.1')],
  [WIFI]: [nic('192.168.10.100')],
  Loopback: [nic('127.0.0.1', { internal: true })]
})

const reversed = (nets: Nets): Nets => Object.fromEntries(Object.entries(nets).reverse())

test('the address the default route uses wins over the enumeration order', () => {
  const choice = pickLanChoice(workstation(), '192.168.10.100')
  expect(choice?.address).toBe('192.168.10.100')
  expect(choice?.viaRoute).toBe(true)
})

test('the interface name returned is the one carrying the retained address', () => {
  expect(pickLanChoice(workstation(), '192.168.10.100')?.iface).toBe(WIFI)
  expect(pickLanChoice(workstation(), '172.31.64.1')?.iface).toBe(HYPERV)
})

test('an interface that also carries an IPv6 entry still resolves by its IPv4 address', () => {
  const nets: Nets = { [HYPERV]: [nic('172.31.64.1')], [WIFI]: [nic('fe80::1', { family: 'IPv6' }), nic('192.168.10.100')] }
  expect(pickLanChoice(nets, '192.168.10.100')?.iface).toBe(WIFI)
})

test('without a usable probe address the choice does not depend on the enumeration order', () => {
  const a = pickLanChoice(workstation(), null)
  const b = pickLanChoice(reversed(workstation()), null)
  expect(a).not.toBeNull()
  expect(a).toEqual(b)
  expect(a?.viaRoute).toBe(false)
})

test('a probe address absent from every interface falls back instead of being trusted', () => {
  const choice = pickLanChoice(workstation(), '10.9.9.9')
  expect(choice?.viaRoute).toBe(false)
  expect(['172.31.64.1', '192.168.10.100']).toContain(choice?.address ?? '')
})

test('a probe address on an internal interface is refused', () => {
  const choice = pickLanChoice(workstation(), '127.0.0.1')
  expect(choice?.viaRoute).toBe(false)
  expect(choice?.address).not.toBe('127.0.0.1')
})

test('a probe address that is public is refused even when an interface carries it', () => {
  const nets: Nets = { Uplink: [nic('203.0.113.7')], [WIFI]: [nic('192.168.10.100')] }
  const choice = pickLanChoice(nets, '203.0.113.7')
  expect(choice).toEqual({ address: '192.168.10.100', iface: WIFI, viaRoute: false })
})

test('the same address on two interfaces resolves to the same name whatever the order', () => {
  const nets: Nets = { Zeta: [nic('192.168.1.5')], Alpha: [nic('192.168.1.5')] }
  expect(pickLanChoice(nets, '192.168.1.5')?.iface).toBe('Alpha')
  expect(pickLanChoice(reversed(nets), '192.168.1.5')?.iface).toBe('Alpha')
})

test('no non-internal private IPv4 yields null', () => {
  const nets: Nets = {
    Loopback: [nic('127.0.0.1', { internal: true })],
    Uplink: [nic('203.0.113.7')],
    V6: [nic('fe80::1', { family: 'IPv6' })]
  }
  expect(pickLanChoice(nets, '203.0.113.7')).toBeNull()
  expect(pickLanChoice({}, null)).toBeNull()
})

test('detectLan returns the probe address and reports nothing when the probe works', async () => {
  const reports: string[] = []
  const lan = await detectLan({
    probe: async () => '192.168.10.100',
    interfaces: workstation,
    report: (reason) => reports.push(reason)
  })
  expect(lan?.iface).toBe(WIFI)
  expect(reports).toEqual([])
})

test('a probe that rejects falls back deterministically and is traced once with its error', async () => {
  const reports: Array<{ reason: string; err: unknown }> = []
  const failure = Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' })
  const lan = await detectLan({
    probe: async () => {
      throw failure
    },
    interfaces: workstation,
    report: (reason, err) => reports.push({ reason, err })
  })
  expect(lan).not.toBeNull()
  expect(lan?.viaRoute).toBe(false)
  expect(reports.length).toBe(1)
  expect(reports[0]?.reason).toBe('probe-failed')
  expect(reports[0]?.err).toBe(failure)
})

test('a probe address that is not a usable LAN address is traced and falls back', async () => {
  const reports: unknown[][] = []
  const lan = await detectLan({
    probe: async () => '10.9.9.9',
    interfaces: workstation,
    report: (...args) => reports.push(args)
  })
  expect(lan?.viaRoute).toBe(false)
  expect(reports).toEqual([['probe-unusable']])
})

test('detectLan resolves to null when there is no candidate, still without throwing', async () => {
  const lan = await detectLan({ probe: async () => null as unknown as string, interfaces: () => ({}), report: () => undefined })
  expect(lan).toBeNull()
})

test('a selectable interface is each non-internal private pair, the default one marked', async () => {
  const listed = await listCompanionInterfaces({
    probe: async () => '192.168.10.100',
    interfaces: () => ({ ...workstation(), Public: [nic('8.8.8.8')] }),
    report: () => undefined
  })
  expect(listed).toEqual([
    { iface: WIFI, address: '192.168.10.100', isDefault: true },
    { iface: HYPERV, address: '172.31.64.1', isDefault: false }
  ].sort((a, b) => (a.iface < b.iface ? -1 : 1)))
})

test('a selection resolves to the chosen pairs only, LAN then VPN', () => {
  const nets: Nets = { ...workstation(), WireGuard: [nic('100.64.0.7')] }
  const lan = { iface: WIFI, address: '192.168.10.100' }
  expect(resolveSelection(nets, { lan, vpn: { iface: 'WireGuard', address: '100.64.0.7' }, extra: { iface: HYPERV } })).toEqual({
    ok: true,
    endpoints: [
      { role: 'lan', ...lan },
      { role: 'vpn', iface: 'WireGuard', address: '100.64.0.7' }
    ]
  })
  expect(resolveSelection(nets, { lan })).toEqual({ ok: true, endpoints: [{ role: 'lan', ...lan }] })
})

test('an address a second card also carries is refused in either position', () => {
  const nets: Nets = { ...workstation(), WireGuard: [nic('100.64.0.7')], Decoy: [nic('100.64.0.7')] }
  const lan = { iface: WIFI, address: '192.168.10.100' }
  const shared = { iface: 'WireGuard', address: '100.64.0.7' }
  const refused = { ok: false, error: 'companion-selection-invalid' } as const
  expect(resolveSelection(nets, { lan: shared })).toEqual(refused)
  expect(resolveSelection(nets, { lan, vpn: shared })).toEqual(refused)
})

class FakeSocket extends EventEmitter {
  closed = 0
  connectedTo: { port: number; address: string } | null = null
  constructor(private readonly mode: 'connect' | 'error' | 'silent' | 'throw-connect' | 'throw-address') {
    super()
  }
  connect(port: number, address: string, callback: () => void): void {
    this.connectedTo = { port, address }
    if (this.mode === 'throw-connect') throw new Error('ERR_SOCKET_BAD_PORT')
    if (this.mode === 'error') {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' })))
    } else if (this.mode !== 'silent') {
      queueMicrotask(callback)
    }
  }
  address(): { address: string } {
    if (this.mode === 'throw-address') throw new Error('ERR_SOCKET_DGRAM_NOT_CONNECTED')
    return { address: '192.168.10.100' }
  }
  close(): void {
    this.closed += 1
  }
}

const probeWith = (socket: FakeSocket, timeoutMs = 20): Promise<string> =>
  probeDefaultRouteAddress({ createSocket: () => socket as unknown as ProbeSocket, timeoutMs })

const outcome = async (p: Promise<string>): Promise<string> => {
  const hang = new Promise<string>((resolve) => setTimeout(() => resolve('HANG'), 1000))
  return Promise.race([p.then((v) => `ok:${v}`, (e: Error) => `err:${e.message}`), hang])
}

test('the probe connects toward the reserved documentation address and returns the source address', async () => {
  const socket = new FakeSocket('connect')
  expect(await outcome(probeWith(socket))).toBe('ok:192.168.10.100')
  expect(socket.connectedTo?.address).toBe(ROUTE_PROBE_TARGET)
  expect(ROUTE_PROBE_TARGET).toBe('192.0.2.1')
  expect(socket.closed).toBe(1)
})

test('a socket error rejects the probe and still closes the socket', async () => {
  const socket = new FakeSocket('error')
  expect(await outcome(probeWith(socket))).toContain('err:connect ENETUNREACH')
  expect(socket.closed).toBe(1)
})

test('a connect that never completes rejects on the timeout instead of hanging', async () => {
  const socket = new FakeSocket('silent')
  expect(await outcome(probeWith(socket, 10))).toContain('err:')
  expect(socket.closed).toBe(1)
})

test('a connect that throws synchronously rejects and closes the socket', async () => {
  const socket = new FakeSocket('throw-connect')
  expect(await outcome(probeWith(socket))).toContain('err:ERR_SOCKET_BAD_PORT')
  expect(socket.closed).toBe(1)
})

test('an address() that throws after connect rejects and closes the socket', async () => {
  const socket = new FakeSocket('throw-address')
  expect(await outcome(probeWith(socket))).toContain('err:ERR_SOCKET_DGRAM_NOT_CONNECTED')
  expect(socket.closed).toBe(1)
})
