import type { AnnounceDeps, BrokerEndpoint, SendAnnounceParams } from './broker-client'
import { ANNOUNCE_TIMEOUT_MS, recipientsOf, singleFlight } from './context-alert'
import { PEER_ID_RE } from './directive'
import { acceptsProtection, type ObserverIds, type Reading, type ThalposObservationV1 } from './thalpos-state'
import type { SessionRuntime, ThalposStatus } from '../shared/types'

export const CACHE_ALERT_IDLE_MS = 45 * 60_000
export const CACHE_ALERT_MIN_TOKENS = 100_000
const CLAUDE_MODEL_PREFIX = 'claude-'

export interface CacheExpiryHost {
  sessions: {
    list: () => readonly SessionRuntime[]
    hasDeckLeadTools: (id: string) => boolean
    /** The observation the tile's current process publishes, or null while its conversation is unknown. */
    observedIds: (id: string) => ObserverIds | null
  }
  readObservation: (ids: ObserverIds) => Reading
  /** An observation file that was refused, once until it reads otherwise. */
  reportObservation: (error: Error) => void
  /** Called only when a message is about to be sent. */
  thalposManual: () => ThalposStatus
  scope: () => { groupId: string; secret: string }
  endpoint: () => BrokerEndpoint
  sendAnnounce: (params: SendAnnounceParams, deps: AnnounceDeps) => Promise<{ sent: number }>
  journal: (line: string) => void
  /** A lead that could not be told, once per outage. */
  reportRefusal: (error: unknown) => void
  now: () => number
}

function alertText(alert: {
  peerId: string
  sharedBy: number
  minutes: number
  tokens: number
  manual: ThalposStatus
  at: number
}): string {
  // The peer id lands in a message an agent reads: anything outside its grammar is withheld.
  const id = PEER_ID_RE.test(alert.peerId) ? alert.peerId : 'unreadable'
  const keepWarm = alert.manual.usable
    ? `thalpos can keep it warm: run deck_run_directive keep_warm on that peer with hours (1 to ${alert.manual.maxHours}, a ping about every 50 minutes); keep_warm_stop ends it. It only helps a cache that lives one hour; on an API key without promptCacheTtl "1h" the cache lives 5 minutes and keep-warm stops at its first ping.`
    : `thalpos cannot be started by hand on this machine (${alert.manual.reason}).`
  return [
    `Prompt cache alert: peer "${id}" has been idle ${alert.minutes} minutes and holds ${alert.tokens} tokens. Its prompt cache expires after one hour without a request, and the next turn would then re-read the whole context at full price. Sent ${new Date(alert.at).toISOString()}.`,
    ...(alert.sharedBy > 1 ? [`${alert.sharedBy} tiles carry this peer_id: check the Deck before acting on it.`] : []),
    keepWarm,
    'You judge: keep it warm, send it a short message, or let it cool (/clear if its context is no longer needed).',
    'Notification from the Deck: do not reply to it.'
  ].join('\n')
}

export function createCacheExpiryWatcher(host: CacheExpiryHost): {
  tick: () => Promise<void>
  remembered: () => number
} {
  const last = new Map<string, SessionRuntime['activity']>()
  // Set only on an observed working to idle front: a tile first seen idle has no start and is never told.
  const idleSince = new Map<string, number>()
  // Tile, then recipient peer id, to the idle start of the episode that peer was told about.
  const told = new Map<string, Map<string, number>>()
  const sending = new Set<string>()
  const failing = new Set<string>()
  // Tile to the protecting document of its last reading, which vouches for one tick without a file.
  const lastProtecting = new Map<string, ThalposObservationV1>()
  // Tiles protected at the last reading of the episode, and those whose episode already had its re-send.
  const shielded = new Set<string>()
  const rearmed = new Set<string>()
  const refused = new Set<string>()

  const forgetEpisode = (id: string): void => {
    idleSince.delete(id)
    told.delete(id)
    lastProtecting.delete(id)
    shielded.delete(id)
    rearmed.delete(id)
  }

  const prune = (open: ReadonlySet<string>, recipients: ReadonlySet<string>): void => {
    for (const id of [...last.keys(), ...refused]) {
      if (open.has(id)) continue
      last.delete(id)
      refused.delete(id)
      forgetEpisode(id)
    }
    for (const pair of failing) {
      const cut = pair.indexOf(' ')
      if (!open.has(pair.slice(0, cut)) || !recipients.has(pair.slice(cut + 1))) failing.delete(pair)
    }
  }

  const deliver = async (
    pair: string,
    heard: Map<string, number>,
    since: number,
    toPeerId: string,
    text: string,
    note: string
  ): Promise<void> => {
    sending.add(pair)
    try {
      const { groupId, secret } = host.scope()
      const deps = { endpoint: host.endpoint(), signal: AbortSignal.timeout(ANNOUNCE_TIMEOUT_MS) }
      const { sent } = await host.sendAnnounce({ groupId, secret, text, toPeerId }, deps)
      if (sent < 1) throw new Error(`the announce to ${toPeerId} reached no peer`)
      heard.set(toPeerId, since)
      failing.delete(pair)
      host.journal(`${note} told to ${toPeerId}`)
    } catch (error) {
      if (!failing.has(pair)) {
        failing.add(pair)
        host.reportRefusal(error)
      }
    } finally {
      sending.delete(pair)
    }
  }

  const protects = (id: string, at: number): boolean => {
    const ids = host.sessions.observedIds(id)
    const reading = ids ? host.readObservation(ids) : null
    const previous = lastProtecting.get(id)
    lastProtecting.delete(id)
    if (reading?.kind !== 'refused') refused.delete(id)
    else if (!refused.has(id)) {
      refused.add(id)
      host.reportObservation(new Error(`tile ${id}: ${reading.reason}`))
    }
    if (!ids || !reading || reading.kind === 'refused') return false
    if (reading.kind === 'ok') {
      if (!acceptsProtection(reading.doc, ids, at)) return false
      lastProtecting.set(id, reading.doc)
      return true
    }
    // A renewal renames over the file, so one missing reading keeps the previous lease, never a longer one.
    return previous !== undefined && acceptsProtection(previous, ids, at)
  }

  // Protection lost by a tile someone was already told about makes it news again, once per episode.
  const followProtection = (id: string, protectedNow: boolean): void => {
    if (protectedNow) shielded.add(id)
    else if (shielded.delete(id) && !rearmed.has(id) && (told.get(id)?.size ?? 0) > 0) {
      rearmed.add(id)
      told.delete(id)
    }
  }

  const tick = async (): Promise<void> => {
    const sessions = host.sessions.list()
    const able = sessions.filter((s) => host.sessions.hasDeckLeadTools(s.id))
    const recipients = recipientsOf(able)
    prune(new Set(sessions.map((s) => s.id)), new Set(recipients))
    // A lead told about itself, or two leads about each other, would take a turn and start the next episode.
    const leads = new Set(able.map((s) => s.id))
    const at = host.now()
    const deliveries: Promise<void>[] = []
    for (const subject of sessions) {
      if (leads.has(subject.id)) {
        last.delete(subject.id)
        forgetEpisode(subject.id)
        continue
      }
      const was = last.get(subject.id)
      last.set(subject.id, subject.activity)
      if (subject.activity !== 'idle') {
        forgetEpisode(subject.id)
        continue
      }
      if (was === 'working') idleSince.set(subject.id, at)
      const since = idleSince.get(subject.id)
      const live = subject.liveStatus
      const peerId = subject.peerId
      if (since === undefined || !peerId || subject.status === 'exited') continue
      if (!live?.modelId.startsWith(CLAUDE_MODEL_PREFIX)) continue
      const tokens = live.contextTokens
      if (tokens === null || tokens <= CACHE_ALERT_MIN_TOKENS) continue
      // Read from the idle front on, so a renewal at the limit itself still has a previous reading.
      const protectedNow = protects(subject.id, at)
      followProtection(subject.id, protectedNow)
      if (protectedNow || at - since < CACHE_ALERT_IDLE_MS) continue
      const heard = told.get(subject.id) ?? new Map<string, number>()
      told.set(subject.id, heard)
      let text: string | null = null
      for (const to of recipients) {
        const pair = `${subject.id} ${to}`
        if (heard.get(to) === since || sending.has(pair)) continue
        const minutes = Math.floor((at - since) / 60_000)
        text ??= alertText({
          peerId,
          sharedBy: sessions.filter((s) => s.status !== 'exited' && s.peerId === peerId).length,
          minutes,
          tokens,
          manual: host.thalposManual(),
          at
        })
        deliveries.push(deliver(pair, heard, since, to, text, `cache alert (${tokens} tokens, idle ${minutes} min)`))
      }
    }
    await Promise.all(deliveries)
  }

  const remembered = (): number =>
    [...told.values()].reduce(
      (sum, heard) => sum + 1 + heard.size,
      last.size + idleSince.size + failing.size + lastProtecting.size + shielded.size + rearmed.size + refused.size
    )

  return { tick, remembered }
}

export interface CacheExpiryDeps {
  sessions: CacheExpiryHost['sessions']
  readObservation: CacheExpiryHost['readObservation']
  thalposManual: CacheExpiryHost['thalposManual']
  scope: CacheExpiryHost['scope']
  endpoint: CacheExpiryHost['endpoint']
  sendAnnounce: CacheExpiryHost['sendAnnounce']
  journal: { add: (kind: 'announce', text: string) => void }
  reportError: (scope: string, message: string, error: unknown) => void
}

export function createCacheExpiryAlert(deps: CacheExpiryDeps): { tick: () => Promise<void> } {
  const watcher = createCacheExpiryWatcher({
    sessions: deps.sessions,
    readObservation: deps.readObservation,
    reportObservation: (error) => deps.reportError('thalpos', 'a keep-warm observation was refused', error),
    thalposManual: deps.thalposManual,
    scope: deps.scope,
    endpoint: deps.endpoint,
    sendAnnounce: deps.sendAnnounce,
    journal: (line) => deps.journal.add('announce', line),
    reportRefusal: (error) => deps.reportError('announce', 'a cache expiry alert could not be told to the lead', error),
    now: () => Date.now()
  })
  return { tick: singleFlight(watcher.tick, (error) => deps.reportError('announce', 'the cache expiry alert tick failed', error)) }
}
