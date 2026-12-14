// Which addresses the companion server binds to and pins in its certificate.
// No electron import, so bun can collect it. The OS routing table names the
// default choice: a UDP socket connected toward a reserved address reports the
// source address the OS would use, without sending a packet.

import { createSocket } from 'node:dgram'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { isPrivateAddress } from '../shared/companion'
import type { CompanionEndpoint, CompanionInterface, CompanionStartError } from '../shared/types'

/** RFC 5737 TEST-NET-1: never routed, so no host can answer. */
export const ROUTE_PROBE_TARGET = '192.0.2.1'
const ROUTE_PROBE_PORT = 9
const ROUTE_PROBE_TIMEOUT_MS = 2000

export interface ProbeSocket {
  on(event: 'error', listener: (err: Error) => void): unknown
  connect(port: number, address: string, callback: () => void): void
  address(): { address: string }
  close(): void
}

export interface ProbeDeps {
  createSocket?: () => ProbeSocket
  timeoutMs?: number
}

export interface LanChoice {
  address: string
  iface: string
  /** False when the address came from the deterministic fallback. */
  viaRoute: boolean
}

export type LanFallbackReason = 'probe-failed' | 'probe-unusable'

export interface LanDeps {
  report: (reason: LanFallbackReason, err?: unknown) => void
  probe?: () => Promise<string>
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
}

/** Rejects on a socket error, a synchronous throw or the timeout; always closes the socket. */
export function probeDefaultRouteAddress(deps: ProbeDeps = {}): Promise<string> {
  const timeoutMs = deps.timeoutMs ?? ROUTE_PROBE_TIMEOUT_MS
  return new Promise<string>((resolve, reject) => {
    const socket = (deps.createSocket ?? (() => createSocket('udp4')))()
    let settled = false
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.close()
      finish()
    }
    const timer = setTimeout(
      () => settle(() => reject(new Error(`default-route probe timed out after ${timeoutMs} ms`))),
      timeoutMs
    )
    socket.on('error', (err) => settle(() => reject(err)))
    try {
      socket.connect(ROUTE_PROBE_PORT, ROUTE_PROBE_TARGET, () => {
        try {
          const { address } = socket.address()
          settle(() => resolve(address))
        } catch (err) {
          settle(() => reject(err))
        }
      })
    } catch (err) {
      settle(() => reject(err))
    }
  })
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Every pair a listener may bind, ordered by interface name then address. */
export function lanCandidates(nets: NodeJS.Dict<NetworkInterfaceInfo[]>): Array<{ iface: string; address: string }> {
  const candidates: Array<{ iface: string; address: string }> = []
  for (const [iface, entries] of Object.entries(nets)) {
    for (const net of entries ?? []) {
      if (net.family === 'IPv4' && !net.internal && isPrivateAddress(net.address)) {
        candidates.push({ iface, address: net.address })
      }
    }
  }
  return candidates.sort((a, b) => compare(a.iface, b.iface) || compare(a.address, b.address))
}

/**
 * The route address wins when a non-internal private IPv4 carries it. Otherwise
 * the first candidate by interface name then address: arbitrary, but it never
 * depends on the enumeration order.
 */
export function pickLanChoice(
  nets: NodeJS.Dict<NetworkInterfaceInfo[]>,
  routeAddr: string | null
): LanChoice | null {
  const candidates = lanCandidates(nets)
  const viaRoute = routeAddr === null ? undefined : candidates.find((c) => c.address === routeAddr)
  if (viaRoute) return { ...viaRoute, viaRoute: true }
  const first = candidates[0]
  return first ? { ...first, viaRoute: false } : null
}

export async function detectLan(deps: LanDeps): Promise<LanChoice | null> {
  let routeAddr: string | null = null
  try {
    routeAddr = await (deps.probe ?? probeDefaultRouteAddress)()
  } catch (err) {
    deps.report('probe-failed', err)
  }
  const choice = pickLanChoice((deps.interfaces ?? networkInterfaces)(), routeAddr)
  if (routeAddr !== null && choice && !choice.viaRoute) {
    deps.report('probe-unusable')
  }
  return choice
}

/** What the operator may select, with the pair to offer first. */
export async function listCompanionInterfaces(deps: LanDeps): Promise<CompanionInterface[]> {
  const nets = (deps.interfaces ?? networkInterfaces)()
  const fallback = await detectLan({ ...deps, interfaces: () => nets })
  return lanCandidates(nets).map((c) => ({
    ...c,
    isDefault: c.iface === fallback?.iface && c.address === fallback.address
  }))
}

export interface LanEndpoint {
  role: CompanionEndpoint['role']
  iface: string
  address: string
}

export type SelectionResult =
  | { ok: true; endpoints: LanEndpoint[] }
  | { ok: false; error: Exclude<CompanionStartError, 'companion-bind-failed'> }

function choiceOf(value: unknown): { iface: string; address: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const { iface, address } = value as Record<string, unknown>
  return typeof iface === 'string' && typeof address === 'string' ? { iface, address } : null
}

/**
 * HOSTILE INPUT: a selection comes from the renderer. Each pair must be one the
 * OS enumerates now, so a wildcard, a public or a vanished address never reaches
 * a bind, and nothing is substituted for it.
 */
export function resolveSelection(nets: NodeJS.Dict<NetworkInterfaceInfo[]>, selection: unknown): SelectionResult {
  const { lan, vpn } = (typeof selection === 'object' && selection !== null ? selection : {}) as Record<string, unknown>
  const chosen = vpn === undefined ? [choiceOf(lan)] : [choiceOf(lan), choiceOf(vpn)]
  const candidates = lanCandidates(nets)
  const endpoints: LanEndpoint[] = []
  for (const [i, pair] of chosen.entries()) {
    if (!pair) return { ok: false, error: 'companion-selection-invalid' }
    if (!candidates.some((c) => c.iface === pair.iface && c.address === pair.address)) {
      return { ok: false, error: 'companion-interface-unavailable' }
    }
    // A bind names an address only: one that two cards carry cannot be tied to the chosen card.
    if (candidates.some((c) => c.address === pair.address && c.iface !== pair.iface)) {
      return { ok: false, error: 'companion-selection-invalid' }
    }
    if (endpoints.some((e) => e.address === pair.address)) return { ok: false, error: 'companion-selection-invalid' }
    endpoints.push({ role: i === 0 ? 'lan' : 'vpn', ...pair })
  }
  return { ok: true, endpoints }
}

export const COMPANION_INTERFACE_POLL_MS = 5_000

/** Node raises no event for an interface coming or going: the caller re-reads on a timer. */
export function pollInterfaces(check: () => void): () => void {
  const timer = setInterval(check, COMPANION_INTERFACE_POLL_MS)
  return () => clearInterval(timer)
}
