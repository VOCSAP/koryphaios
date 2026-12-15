import type { AnnounceDeps, BrokerEndpoint, SendAnnounceParams } from './broker-client'
import { PEER_ID_RE } from './directive'
import { joinAnnounceTargets } from '../shared/announce'
import { bandOf, effectiveThresholds, type ContextBand, type ContextThresholds } from '../shared/context-thresholds'
import type { SessionRuntime } from '../shared/types'

export const CONTEXT_ALERT_REMINDER_TOKENS = 50_000
/** One hanging announce holds the next tick, so every alert, for this long at most. */
export const ANNOUNCE_TIMEOUT_MS = 2_000

const RANK: Record<ContextBand, number> = { warn: 1, high: 2, critical: 3 }

export interface ContextCriticalNotice {
  tileId: string
  tileName: string
  tokens: number
}

export interface ContextAlertHost {
  sessions: {
    list: () => readonly SessionRuntime[]
    hasDeckLeadTools: (id: string) => boolean
  }
  thresholds: () => ContextThresholds
  scope: () => { groupId: string; secret: string }
  endpoint: () => BrokerEndpoint
  sendAnnounce: (params: SendAnnounceParams, deps: AnnounceDeps) => Promise<{ sent: number }>
  notifyOperator: (notice: ContextCriticalNotice) => void
  journal: (line: string) => void
  /** A lead that could not be told, once per outage. */
  reportRefusal: (error: unknown) => void
  now: () => Date
}

interface Told {
  band: ContextBand
  tokens: number
}

interface Heard {
  band: ContextBand
  tokens: number
  peers: Map<string, Told>
}

function capped(record: Told, now: Heard, fell = false): Told {
  return RANK[record.band] > RANK[now.band] || (fell && record.band === now.band) ? { band: now.band, tokens: now.tokens } : record
}

/** The peer ids that can act on an alert: the live team leads among the tiles holding the lead tools, else their supervisors. */
export function recipientsOf(able: readonly SessionRuntime[]): string[] {
  const targets = joinAnnounceTargets('lead', able)
  return targets.kind === 'targets' ? [...new Set(targets.peerIds)] : []
}

const CRITICAL_OWN =
  'Act before starting anything else. 1) "$KORY_SESSION_HELPER" context, alone in its Bash call, names where the handoff goes. 2) Write the full handoff there, under a workstream ([a-z0-9-]). 3) Store it as storage.mode says: kory, run "$KORY_SESSION_HELPER" publish, alone, and check it exits 0; custom, follow storage.instructions. If storing fails, stop and clear nothing. 4) deck_run_directive clear_reload on your own peer_id with that workstream, then end the turn. Never clear without a handoff.'
const CRITICAL_PEER =
  'Act before starting anything else: ask that peer for its handoff (by its "$KORY_SESSION_HELPER" if it has one, else a Kleos handoff with project = the non-empty output of kleos-cli space resolve (run alone), under a workstream named after its peer_id; if that fails it stops and answers you), then, once it confirms, deck_run_directive clear_reload on it with that workstream, in the same turn. Never clear without a handoff, and never reload yourself with that reload half done.'

function alertText(alert: {
  own: boolean
  peerId: string
  sharedBy: number
  band: ContextBand
  reminder: boolean
  tokens: number
  threshold: number
  at: Date
}): string {
  // The peer id lands in a message an agent reads: anything outside its grammar is withheld.
  const id = PEER_ID_RE.test(alert.peerId) ? alert.peerId : 'unreadable'
  const subject = alert.own ? `your own context (peer_id "${id}")` : `peer "${id}"`
  const title =
    alert.band === 'critical' ? 'Critical context alert' : alert.reminder ? 'Context reminder (high)' : `Context alert (${alert.band})`
  return [
    `${title}: ${subject} holds ${alert.tokens} tokens, past the ${alert.band} threshold of ${alert.threshold}. Sent ${alert.at.toISOString()}.`,
    ...(alert.sharedBy > 1 ? [`${alert.sharedBy} tiles carry this peer_id: check the Deck before acting on it.`] : []),
    alert.band === 'critical'
      ? alert.own
        ? CRITICAL_OWN
        : CRITICAL_PEER
      : 'You judge the moment: a handoff then clear_reload, a compaction, or nothing.',
    'Notification from the Deck: do not reply to it.'
  ].join('\n')
}

export function createContextAlertWatcher(host: ContextAlertHost): { tick: () => Promise<void>; remembered: () => number } {
  // Subject tile, then recipient peer id, to what that peer was last told. A tile id outlives its peer ids.
  const told = new Map<string, Heard>()
  const operatorTold = new Set<string>()
  const sending = new Set<string>()
  const failing = new Set<string>()
  // The last peer id seen on each lead tile: it stays while the id is unresolved.
  const leadPeers = new Map<string, string>()

  const forget = (subjectId: string): void => {
    told.delete(subjectId)
    operatorTold.delete(subjectId)
  }

  /** What a peer heard follows its lead tile to the next peer id. */
  const follow = (able: readonly SessionRuntime[]): void => {
    for (const { peers } of told.values()) {
      const before = new Map(peers)
      for (const { id, peerId } of able) {
        const record = before.get(leadPeers.get(id) ?? '')
        if (peerId && record && !peers.has(peerId)) peers.set(peerId, record)
      }
    }
    for (const { id, peerId } of able) if (peerId) leadPeers.set(id, peerId)
  }

  const prune = (open: ReadonlySet<string>): void => {
    for (const id of [...told.keys(), ...operatorTold]) if (!open.has(id)) forget(id)
    for (const id of leadPeers.keys()) if (!open.has(id)) leadPeers.delete(id)
    const carried = new Set(leadPeers.values())
    for (const { peers } of told.values()) for (const peer of peers.keys()) if (!carried.has(peer)) peers.delete(peer)
    for (const pair of failing) {
      const cut = pair.indexOf(' ')
      if (!open.has(pair.slice(0, cut)) || !carried.has(pair.slice(cut + 1))) failing.delete(pair)
    }
  }

  const deliver = async (pair: string, heard: Heard, record: Told, toPeerId: string, text: string): Promise<void> => {
    sending.add(pair)
    try {
      const { groupId, secret } = host.scope()
      const deps = { endpoint: host.endpoint(), signal: AbortSignal.timeout(ANNOUNCE_TIMEOUT_MS) }
      const { sent } = await host.sendAnnounce({ groupId, secret, text, toPeerId }, deps)
      if (sent < 1) throw new Error(`the announce to ${toPeerId} reached no peer`)
      // A map dropped meanwhile was re-armed: this delivery says nothing of the new climb.
      heard.peers.set(toPeerId, capped(record, heard))
      failing.delete(pair)
      host.journal(`context ${record.band} alert (${record.tokens} tokens) told to ${toPeerId}`)
    } catch (error) {
      if (!failing.has(pair)) {
        failing.add(pair)
        host.reportRefusal(error)
      }
    } finally {
      sending.delete(pair)
    }
  }

  const tick = async (): Promise<void> => {
    const sessions = host.sessions.list()
    const able = sessions.filter((s) => host.sessions.hasDeckLeadTools(s.id))
    follow(able)
    prune(new Set(sessions.map((s) => s.id)))
    const thresholds = host.thresholds()
    const recipients = recipientsOf(able)
    const deliveries: Promise<void>[] = []
    for (const subject of sessions) {
      const tokens = subject.liveStatus?.contextTokens ?? null
      if (subject.status === 'exited' || tokens === null) continue
      const effective = effectiveThresholds(thresholds, subject.liveStatus!.contextWindow)
      const band = bandOf(tokens, effective)
      if (band === null) {
        forget(subject.id)
        continue
      }
      if (band !== 'critical') operatorTold.delete(subject.id)
      else if (!operatorTold.has(subject.id)) {
        operatorTold.add(subject.id)
        host.notifyOperator({ tileId: subject.id, tileName: subject.name, tokens })
      }
      const peerId = subject.peerId
      const heard = told.get(subject.id) ?? { band, tokens, peers: new Map<string, Told>() }
      const fell = RANK[heard.band] > RANK[band]
      heard.band = band
      heard.tokens = tokens
      told.set(subject.id, heard)
      for (const [to, prior] of heard.peers) heard.peers.set(to, capped(prior, heard, fell))
      if (!peerId) continue
      for (const to of recipients) {
        const prior = heard.peers.get(to)
        const crossed = !prior || RANK[band] > RANK[prior.band]
        const reminder =
          !crossed && band === 'high' && prior!.band === 'high' && tokens >= prior!.tokens + CONTEXT_ALERT_REMINDER_TOKENS
        const pair = `${subject.id} ${to}`
        if ((!crossed && !reminder) || sending.has(pair)) continue
        const text = alertText({
          own: to === peerId,
          peerId,
          sharedBy: sessions.filter((s) => s.status !== 'exited' && s.peerId === peerId).length,
          band,
          reminder,
          tokens,
          threshold: effective[band],
          at: host.now()
        })
        deliveries.push(deliver(pair, heard, { band, tokens }, to, text))
      }
    }
    await Promise.all(deliveries)
  }

  const remembered = (): number =>
    [...told.values()].reduce((sum, heard) => sum + 1 + heard.peers.size, operatorTold.size + failing.size + leadPeers.size)

  return { tick, remembered }
}

export interface ContextAlertTickDeps {
  sessions: ContextAlertHost['sessions']
  config: () => { contextAlertThresholds: ContextThresholds }
  scope: ContextAlertHost['scope']
  endpoint: ContextAlertHost['endpoint']
  sendAnnounce: ContextAlertHost['sendAnnounce']
  journal: { add: (kind: 'announce', text: string) => void }
  reportError: (scope: string, message: string, error: unknown) => void
  notifyOperator: ContextAlertHost['notifyOperator']
}

/** A call made while the previous one is still running is skipped. */
export function singleFlight(run: () => Promise<void>, report: (error: unknown) => void): () => Promise<void> {
  let running = false
  return async () => {
    if (running) return
    running = true
    await run()
      .catch(report)
      .finally(() => {
        running = false
      })
  }
}

export function createContextAlertTick(deps: ContextAlertTickDeps): () => Promise<void> {
  const watcher = createContextAlertWatcher({
    sessions: deps.sessions,
    thresholds: () => deps.config().contextAlertThresholds,
    scope: deps.scope,
    endpoint: deps.endpoint,
    sendAnnounce: deps.sendAnnounce,
    notifyOperator: deps.notifyOperator,
    journal: (line) => deps.journal.add('announce', line),
    reportRefusal: (error) => deps.reportError('announce', 'a context alert could not be told to the lead', error),
    now: () => new Date()
  })
  return singleFlight(watcher.tick, (error) => deps.reportError('announce', 'the context alert tick failed', error))
}
