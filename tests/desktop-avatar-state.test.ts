import { expect, test } from 'bun:test'
import {
  AVATAR_HEARTBEAT_MS,
  AVATAR_SUSPECT_AFTER_MS,
  AvatarState,
  selectAvatarAttentionDeck,
  type AvatarDeckIdentity,
  type AvatarDeckSnapshot
} from '../desktop/src/shared/avatar-state.ts'

function identity(deckRunId: string, broker_url = 'http://broker.example:7899'): AvatarDeckIdentity {
  return { deckRunId, broker_url }
}

function snapshot(
  deckRunId: string,
  counters: Partial<AvatarDeckSnapshot['counters']> = {},
  broker_url?: string
): AvatarDeckSnapshot {
  return {
    identity: identity(deckRunId, broker_url),
    counters: { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0, ...counters },
    unread: 0
  }
}

test('derives the named heartbeat and suspect timing defaults', () => {
  const state = new AvatarState({ now: () => 0 })

  expect(AVATAR_HEARTBEAT_MS).toBe(5_000)
  expect(AVATAR_SUSPECT_AFTER_MS).toBe(15_000)
  expect(state.timing).toEqual({ heartbeatMs: 5_000, suspectAfterMs: 15_000 })
})

test('retains counters and makes a silent Deck suspect without removing it', () => {
  let now = 0
  const state = new AvatarState({ now: () => now })
  state.receiveSnapshot(snapshot('run-a', { working: 2, waiting: 1 }))

  now = AVATAR_SUSPECT_AFTER_MS
  const summary = state.summary()

  expect(summary.face).toBe('panne')
  expect(summary.counters).toMatchObject({ working: 2, waiting: 1 })
  expect(summary.decks).toEqual([
    expect.objectContaining({ identity: identity('run-a'), suspect: true, torchOut: true })
  ])
})

test('a valid snapshot restores freshness and preserves priority ordering', () => {
  let now = 0
  const state = new AvatarState({ now: () => now })
  state.receiveSnapshot(snapshot('run-a', { waiting: 1, working: 1 }))
  expect(state.summary().face).toBe('reclame')

  state.receiveSnapshot({ ...snapshot('run-a', { rateLimited: 1 }), unread: 3 })
  expect(state.summary().face).toBe('perdu')

  state.receiveSnapshot({ ...snapshot('run-a'), unread: 3 })
  expect(state.summary().face).toBe('courrier')

  state.receiveSnapshot(snapshot('run-a', { working: 1 }))
  expect(state.summary().face).toBe('travaille')

  state.receiveSnapshot(snapshot('run-a'))
  expect(state.summary().face).toBe('endormi')

  now = AVATAR_SUSPECT_AFTER_MS
  expect(state.summary().face).toBe('panne')

  state.receiveSnapshot(snapshot('run-a', { working: 1 }))
  expect(state.summary().face).toBe('travaille')
})

test('background work shows its own face: under work and every urgent state, over sleep', () => {
  const state = new AvatarState({ now: () => 0 })
  const face = (counters: Partial<AvatarDeckSnapshot['counters']>, unread = 0): string => {
    state.receiveSnapshot({ ...snapshot('run-a', { idle: 1, ...counters }), unread })
    return state.summary().face
  }

  expect(face({ background: 1 })).toBe('fond')
  expect(face({ background: 1, working: 1 })).toBe('travaille')
  expect(face({ background: 1 }, 1)).toBe('courrier')
  expect(face({ background: 1, rateLimited: 1 })).toBe('perdu')
  expect(face({ background: 1, waiting: 1 })).toBe('reclame')
  expect(face({ background: 0 })).toBe('endormi')
})

test('one Deck running only in the background is seen beside a quiet one, and the totals add up', () => {
  const state = new AvatarState({ now: () => 0 })
  state.receiveSnapshot(snapshot('run-a', { idle: 1 }))
  state.receiveSnapshot(snapshot('run-b', { idle: 2, background: 2 }))
  state.receiveSnapshot(snapshot('run-c', { idle: 1, background: 1 }))

  expect(state.summary()).toMatchObject({ face: 'fond', counters: { idle: 4, background: 3 } })
})

test('keeps broker failures independent from state heartbeats', () => {
  const state = new AvatarState({ now: () => 0 })
  state.receiveSnapshot(snapshot('run-a', { working: 1 }))
  state.setBrokerReachable('http://broker.example:7899', false)
  state.receiveSnapshot(snapshot('run-a', { working: 1 }))

  expect(state.summary()).toMatchObject({
    face: 'panne',
    decks: [expect.objectContaining({ suspect: false, torchOut: true, brokerReachable: false })]
  })

  state.setBrokerReachable('http://broker.example:7899', true)
  expect(state.summary()).toMatchObject({
    face: 'travaille',
    decks: [expect.objectContaining({ suspect: false, torchOut: false, brokerReachable: true })]
  })
})

test('keys Decks by both run and broker and removes only the matching identity', () => {
  const state = new AvatarState({ now: () => 0 })
  const firstBroker = 'http://broker-one.example:7899'
  const secondBroker = 'http://broker-two.example:7899'
  state.receiveSnapshot(snapshot('run-a', { working: 1 }, firstBroker))
  state.receiveSnapshot(snapshot('run-a', { idle: 1 }, secondBroker))

  expect(state.summary().decks).toHaveLength(2)
  expect(state.removeDeadDeck(identity('run-a', firstBroker), false)).toBe(false)
  expect(state.summary().decks).toHaveLength(2)

  state.detach(identity('run-a', firstBroker))
  expect(state.summary().decks).toEqual([expect.objectContaining({ identity: identity('run-a', secondBroker) })])

  expect(state.removeDeadDeck(identity('run-a', secondBroker), true)).toBe(true)
  expect(state.summary()).toMatchObject({ face: 'seul', decks: [] })
})

test('scopes broker failure to its Deck and aggregates every Deck contribution', () => {
  const state = new AvatarState({ now: () => 0 })
  const failedBroker = 'http://broker-failed.example:7899'
  const healthyBroker = 'http://broker-healthy.example:7899'
  state.receiveSnapshot({ ...snapshot('run-a', { working: 2, unknown: 1 }, failedBroker), unread: 3 })
  state.receiveSnapshot({ ...snapshot('run-b', { idle: 4, waiting: 1 }, healthyBroker), unread: 5 })
  state.setBrokerReachable(failedBroker, false)

  const summary = state.summary()
  expect(summary.face).toBe('panne')
  expect(summary.counters).toEqual({ working: 2, idle: 4, unknown: 1, waiting: 1, exited: 0, rateLimited: 0, background: 0 })
  expect(summary.unread).toBe(8)
  expect(summary.decks).toEqual(expect.arrayContaining([
    expect.objectContaining({ identity: identity('run-a', failedBroker), brokerReachable: false, torchOut: true }),
    expect.objectContaining({ identity: identity('run-b', healthyBroker), brokerReachable: true, torchOut: false })
  ]))
})

test('prioritizes waiting work over failed, unread, and active counts', () => {
  const state = new AvatarState({ now: () => 0 })
  state.receiveSnapshot({
    ...snapshot('run-a', { working: 1, waiting: 1, exited: 1, rateLimited: 1, background: 0 }),
    unread: 1
  })

  expect(state.summary().face).toBe('reclame')
})

test('the attention target is the waiting Deck even while another Deck shows the panne face', () => {
  const state = new AvatarState({ now: () => 0 })
  const failedBroker = 'http://broker-failed.example:7899'
  const waiting = identity('waiting')
  const panne = identity('panne', failedBroker)
  state.receiveSnapshot({ ...snapshot(waiting.deckRunId, { waiting: 1 }), identity: waiting })
  state.receiveSnapshot({ ...snapshot(panne.deckRunId, { exited: 1 }, failedBroker), identity: panne })
  state.setBrokerReachable(failedBroker, false)

  const summary = state.summary()
  expect(summary.face).toBe('panne')
  expect(selectAvatarAttentionDeck(summary.decks, [waiting, panne])).toEqual(waiting)
})

test('the attention target is the first waiting attached Deck by identity, not attach order', () => {
  const state = new AvatarState({ now: () => 0 })
  const later = identity('run-z')
  const first = identity('run-a', 'http://broker-z.example:7899')
  const firstByBroker = identity('run-a', 'http://broker-a.example:7899')
  const notAttached = identity('run-0')
  state.receiveSnapshot({ ...snapshot(later.deckRunId, { waiting: 1 }), identity: later })
  state.receiveSnapshot({ ...snapshot(first.deckRunId, { waiting: 2 }, first.broker_url), identity: first })
  state.receiveSnapshot({ ...snapshot(firstByBroker.deckRunId, { waiting: 1 }, firstByBroker.broker_url), identity: firstByBroker })
  state.receiveSnapshot({ ...snapshot(notAttached.deckRunId, { waiting: 1 }), identity: notAttached })

  expect(selectAvatarAttentionDeck(state.summary().decks, [later, first, firstByBroker])).toEqual(firstByBroker)
})

test('the attention target follows identity order whatever order the waiting Decks arrive in', () => {
  const first = identity('run-a')
  const second = identity('run-b')
  for (const arrival of [[second, first], [first, second]]) {
    const state = new AvatarState({ now: () => 0 })
    for (const deck of arrival) state.receiveSnapshot({ ...snapshot(deck.deckRunId, { waiting: 1 }), identity: deck })

    expect(selectAvatarAttentionDeck(state.summary().decks, arrival)).toEqual(first)
  }
})

test('no attention target without an attached Deck that waits', () => {
  const state = new AvatarState({ now: () => 0 })
  const working = identity('working')
  const waiting = identity('waiting')
  state.receiveSnapshot({ ...snapshot(working.deckRunId, { working: 1, exited: 1 }), identity: working })
  state.receiveSnapshot({ ...snapshot(waiting.deckRunId, { waiting: 1 }), identity: waiting })

  expect(selectAvatarAttentionDeck(state.summary().decks, [working])).toBeNull()
})

test('a manual broker stop shows the panne face, even with no Deck attached, until it is lifted', () => {
  const state = new AvatarState({ now: () => 0 })
  expect(state.summary()).toMatchObject({ face: 'seul', manualStop: false })

  state.setManualStop(true)
  expect(state.summary()).toMatchObject({ face: 'panne', manualStop: true })

  state.receiveSnapshot(snapshot('waiting', { waiting: 2 }))
  expect(state.summary()).toMatchObject({ face: 'panne', manualStop: true })

  state.setManualStop(false)
  expect(state.summary()).toMatchObject({ face: 'reclame', manualStop: false })
})

test('the reachability of a broker URL is readable back, reachable until a probe says otherwise', () => {
  const state = new AvatarState({ now: () => 0 })
  expect(state.brokerReachable('http://127.0.0.1:7899')).toBe(true)

  state.setBrokerReachable('http://127.0.0.1:7899', false)
  expect(state.brokerReachable('http://127.0.0.1:7899')).toBe(false)
  expect(state.brokerReachable('http://127.0.0.1:7900')).toBe(true)
})

test('an attachment with a local unread count takes it instead of the Deck unread, never the sum, and 0 is a count not a fall back', () => {
  const local = new Map<string, number | undefined>([
    ['run-a', 2],
    ['run-b', 0],
    ['run-c', undefined]
  ])
  const state = new AvatarState({ now: () => 0, localUnread: (id) => local.get(id.deckRunId) })
  state.receiveSnapshot({ ...snapshot('run-a'), unread: 5 })
  state.receiveSnapshot({ ...snapshot('run-b'), unread: 4 })
  state.receiveSnapshot({ ...snapshot('run-c'), unread: 3 })
  const summary = state.summary()
  expect(summary.decks.map((deck) => [deck.identity.deckRunId, deck.unread])).toEqual([
    ['run-a', 2],
    ['run-b', 0],
    ['run-c', 3]
  ])
  expect(summary.unread).toBe(5)

  const empty = new AvatarState({ now: () => 0, localUnread: () => 0 })
  empty.receiveSnapshot({ ...snapshot('run-b'), unread: 4 })
  expect(empty.summary()).toMatchObject({ unread: 0, face: 'endormi' })
})

test('the face follows a local unread count that moves between two snapshots', () => {
  let count = 0
  const state = new AvatarState({ now: () => 0, localUnread: () => count })
  state.receiveSnapshot(snapshot('run-a'))
  expect(state.summary().face).toBe('endormi')
  count = 2
  expect(state.summary()).toMatchObject({ unread: 2, face: 'courrier' })
  count = 0
  expect(state.summary().face).toBe('endormi')
})
