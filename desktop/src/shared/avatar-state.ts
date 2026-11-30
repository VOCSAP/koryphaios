export const AVATAR_HEARTBEAT_MS = 5_000
export const AVATAR_SUSPECT_AFTER_MS = 15_000

export type AvatarFace = 'panne' | 'reclame' | 'perdu' | 'courrier' | 'travaille' | 'fond' | 'endormi' | 'seul'

export interface AvatarDeckIdentity {
  deckRunId: string
  broker_url: string
}

export interface AvatarDeckCounters {
  working: number
  idle: number
  unknown: number
  waiting: number
  exited: number
  rateLimited: number
  /** The idle or unknown sessions that still run background shells or sub-agents: a subset, not a seventh bucket. */
  background: number
}

export interface AvatarDeckSnapshot {
  identity: AvatarDeckIdentity
  counters: AvatarDeckCounters
  unread: number
}

export interface AvatarStateTiming {
  heartbeatMs: number
  suspectAfterMs: number
}

export interface AvatarStateOptions {
  now(): number
  /**
   * The unread count an attachment that negotiated a3_inbox keeps locally, 0
   * included; undefined for an attachment on the legacy Deck counter. It
   * replaces the Deck's own unread, never adds to it.
   */
  localUnread?(identity: AvatarDeckIdentity): number | undefined
  heartbeatMs?: number
  suspectAfterMs?: number
}

export interface AvatarDeckStatus extends AvatarDeckSnapshot {
  suspect: boolean
  brokerReachable: boolean
  torchOut: boolean
}

export interface AvatarSummary {
  face: AvatarFace
  counters: AvatarDeckCounters
  unread: number
  decks: AvatarDeckStatus[]
  /**
   * The operator stopped the local broker on purpose: shown as panne whatever the Decks say.
   * Always set by AvatarState.summary(); optional because the renderer's view summary does not carry it.
   */
  manualStop?: boolean
}

interface StoredDeck {
  snapshot: AvatarDeckSnapshot
  lastStateAt: number
}

const ZERO_COUNTERS: AvatarDeckCounters = {
  working: 0,
  idle: 0,
  unknown: 0,
  waiting: 0,
  exited: 0,
  rateLimited: 0,
  background: 0
}

type UrgentAvatarFace = 'panne' | 'reclame' | 'perdu'
type UrgentFaceRule = readonly [UrgentAvatarFace, (deck: AvatarDeckStatus) => boolean]

const URGENT_FACE_RULES: readonly UrgentFaceRule[] = [
  ['panne', (deck) => deck.torchOut],
  ['reclame', (deck) => deck.counters.waiting > 0],
  ['perdu', (deck) => deck.counters.exited > 0 || deck.counters.rateLimited > 0]
]

function deckKey(identity: AvatarDeckIdentity): string {
  return JSON.stringify([identity.deckRunId, identity.broker_url])
}

function copySnapshot(snapshot: AvatarDeckSnapshot): AvatarDeckSnapshot {
  return {
    identity: { ...snapshot.identity },
    counters: { ...snapshot.counters },
    unread: snapshot.unread
  }
}

function addCounters(left: AvatarDeckCounters, right: AvatarDeckCounters): AvatarDeckCounters {
  return {
    working: left.working + right.working,
    idle: left.idle + right.idle,
    unknown: left.unknown + right.unknown,
    waiting: left.waiting + right.waiting,
    exited: left.exited + right.exited,
    rateLimited: left.rateLimited + right.rateLimited,
    background: left.background + right.background
  }
}

function urgentRule(decks: readonly AvatarDeckStatus[]): UrgentFaceRule | null {
  for (const rule of URGENT_FACE_RULES) {
    if (decks.some(rule[1])) return rule
  }
  return null
}

function compareIdentity(left: AvatarDeckIdentity, right: AvatarDeckIdentity): number {
  if (left.deckRunId < right.deckRunId) return -1
  if (left.deckRunId > right.deckRunId) return 1
  if (left.broker_url < right.broker_url) return -1
  if (left.broker_url > right.broker_url) return 1
  return 0
}

/** A Deck that waits on the operator wins even while another Deck shows the panne face. */
export function selectAvatarAttentionDeck(
  decks: readonly AvatarDeckStatus[],
  attached: readonly AvatarDeckIdentity[]
): AvatarDeckIdentity | null {
  const attachedKeys = new Set(attached.map(deckKey))
  const winner = decks
    .filter((deck) => attachedKeys.has(deckKey(deck.identity)) && deck.counters.waiting > 0)
    .sort((left, right) => compareIdentity(left.identity, right.identity))[0]
  return winner ? { ...winner.identity } : null
}

export class AvatarState {
  readonly timing: AvatarStateTiming
  private readonly decks = new Map<string, StoredDeck>()
  private readonly brokers = new Map<string, boolean>()
  private manualStop = false

  constructor(private readonly options: AvatarStateOptions) {
    this.timing = {
      heartbeatMs: options.heartbeatMs ?? AVATAR_HEARTBEAT_MS,
      suspectAfterMs: options.suspectAfterMs ?? AVATAR_SUSPECT_AFTER_MS
    }
  }

  receiveSnapshot(snapshot: AvatarDeckSnapshot): void {
    this.decks.set(deckKey(snapshot.identity), {
      snapshot: copySnapshot(snapshot),
      lastStateAt: this.options.now()
    })
  }

  setBrokerReachable(brokerUrl: string, reachable: boolean): void {
    this.brokers.set(brokerUrl, reachable)
  }

  brokerReachable(brokerUrl: string): boolean {
    return this.brokers.get(brokerUrl) ?? true
  }

  setManualStop(stopped: boolean): void {
    this.manualStop = stopped
  }

  detach(identity: AvatarDeckIdentity): boolean {
    return this.decks.delete(deckKey(identity))
  }

  removeDeadDeck(identity: AvatarDeckIdentity, confirmedDead: boolean): boolean {
    return confirmedDead && this.detach(identity)
  }

  summary(): AvatarSummary {
    const now = this.options.now()
    const decks = [...this.decks.values()].map(({ snapshot, lastStateAt }) => {
      const suspect = now - lastStateAt >= this.timing.suspectAfterMs
      const brokerReachable = this.brokers.get(snapshot.identity.broker_url) ?? true
      return {
        ...copySnapshot(snapshot),
        unread: this.options.localUnread?.(snapshot.identity) ?? snapshot.unread,
        suspect,
        brokerReachable,
        torchOut: suspect || !brokerReachable
      }
    })
    const counters = decks.reduce((total, deck) => addCounters(total, deck.counters), { ...ZERO_COUNTERS })
    const unread = decks.reduce((total, deck) => total + deck.unread, 0)
    const manualStop = this.manualStop

    if (manualStop) return { face: 'panne', counters, unread, decks, manualStop }
    if (decks.length === 0) return { face: 'seul', counters, unread, decks, manualStop }
    const urgent = urgentRule(decks)
    if (urgent !== null) return { face: urgent[0], counters, unread, decks, manualStop }
    if (unread > 0) return { face: 'courrier', counters, unread, decks, manualStop }
    if (counters.working > 0) return { face: 'travaille', counters, unread, decks, manualStop }
    if (counters.background > 0) return { face: 'fond', counters, unread, decks, manualStop }
    return { face: 'endormi', counters, unread, decks, manualStop }
  }
}
