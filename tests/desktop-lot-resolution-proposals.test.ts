import { describe, expect, test } from 'bun:test'
import { createLotProposals, registerLotProposalChannels } from '../desktop/src/main/lot-resolution-proposals'
import type { RoadmapSyncCurrent } from '../desktop/src/main/roadmap-sync-poll'
import type { LotProposal } from '../desktop/src/shared/types'

const conflict = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const FINGERPRINT = 'ab'.repeat(32)
const factKey = JSON.stringify([FINGERPRINT])
const mutationKey = JSON.stringify(['host:replica_1-a', 'Mutation-0001'])
const SEEN = { revision: 3, facts_seq: 7 }
const KEEP = { kind: 'keep' }

const told = (projectKey: string, ids: string[]): RoadmapSyncCurrent => ({
  projectKey,
  event: {
    status: { mode: 'local' },
    conflicts: [],
    lot_list: { conflicts: ids.map((conflict_id) => ({ conflict_id, revision: 1 })), complete: true }
  }
})

function deck(known: number[] = [1]) {
  const state = { project: 'alpha', sync: told('alpha', known.map(conflict)) as RoadmapSyncCurrent | null, derived: 0 }
  const announced: LotProposal[][] = []
  const proposals = createLotProposals({
    project: () => {
      state.derived++
      return state.project
    },
    lastSync: () => state.sync,
    announce: (list) => announced.push(list)
  })
  const deposit = (n: number, choice: unknown = KEEP, seen: unknown = SEEN): string => {
    const result = proposals.propose(conflict(n), choice, seen)
    if (!result.ok) throw new Error(`refused: ${result.code}`)
    return result.proposal
  }
  const held = (): string[] => proposals.list().map((p) => p.conflict_id)
  return { state, proposals, announced, deposit, held }
}

describe('what a deposit may say', () => {
  test.each([
    ['keeping the plan of the principal', KEEP, SEEN],
    ['adopting a fact branch', { kind: 'adopt', branch: factKey }, { revision: 0, facts_seq: null }],
    ['a new lot from a mutation branch', { kind: 'new_lot', branch: mutationKey }, { revision: 1, facts_seq: 0 }]
  ])('%s is held as said and announced', (_label, choice, seen) => {
    const d = deck()
    const id = d.deposit(1, choice, seen)
    const expected = [{ id, conflict_id: conflict(1), choice, seen }]
    expect(d.proposals.list()).toEqual(expected as LotProposal[])
    expect(d.announced).toEqual([expected as LotProposal[]])
  })

  test('a fact conflict id is accepted', () => {
    const d = deck()
    d.state.sync = told('alpha', [`fact:${conflict(2)}`])
    expect(d.proposals.propose(`fact:${conflict(2)}`, KEEP, SEEN).ok).toBe(true)
  })

  const adopt = (branch: unknown) => ({ kind: 'adopt', branch })
  test.each<[string, unknown, unknown, unknown]>([
    ['a conflict id out of grammar', 'not a conflict', KEEP, SEEN],
    ['a conflict id that is no string', 7, KEEP, SEEN],
    ['no choice', conflict(1), null, SEEN],
    ['a choice as a list', conflict(1), Object.assign([], KEEP), SEEN],
    ['an unknown kind', conflict(1), { kind: 'compose', branch: factKey }, SEEN],
    ['an extra key beside keep', conflict(1), { kind: 'keep', note: 'text' }, SEEN],
    ['an extra key beside a branch', conflict(1), { ...adopt(factKey), note: 'text' }, SEEN],
    ['no branch', conflict(1), { kind: 'new_lot' }, SEEN],
    ['a branch index', conflict(1), adopt(0), SEEN],
    ['free text for a branch', conflict(1), adopt('take mine'), SEEN],
    ['free text inside the key form', conflict(1), adopt('["take mine"]'), SEEN],
    ['a spaced key', conflict(1), adopt(`[ "${FINGERPRINT}" ]`), SEEN],
    ['an escaped key', conflict(1), adopt(`["\\u0061${FINGERPRINT.slice(1)}"]`), SEEN],
    ['text before the key', conflict(1), adopt(`x${factKey}`), SEEN],
    ['text after the key', conflict(1), adopt(`${factKey}x`), SEEN],
    ['a short fingerprint', conflict(1), adopt(JSON.stringify([FINGERPRINT.slice(2)])), SEEN],
    ['a replica id out of grammar', conflict(1), adopt(JSON.stringify(['Take This', 'Mutation-0001'])), SEEN],
    ['an overlong replica id', conflict(1), adopt(JSON.stringify(['a'.repeat(129), 'Mutation-0001'])), SEEN],
    ['a mutation id out of grammar', conflict(1), adopt(JSON.stringify(['replica', 'short'])), SEEN],
    ['three ids', conflict(1), adopt(JSON.stringify(['replica', 'Mutation-0001', 'Mutation-0002'])), SEEN],
    ['no reading', conflict(1), KEEP, undefined],
    ['an extra key in the reading', conflict(1), KEEP, { ...SEEN, note: 'text' }],
    ['no revision', conflict(1), KEEP, { facts_seq: 1 }],
    ['a negative revision', conflict(1), KEEP, { revision: -1, facts_seq: 1 }],
    ['a fractional revision', conflict(1), KEEP, { revision: 1.5, facts_seq: 1 }],
    ['a textual revision', conflict(1), KEEP, { revision: '1', facts_seq: 1 }],
    ['no fact cursor', conflict(1), KEEP, { revision: 1 }],
    ['a negative fact cursor', conflict(1), KEEP, { revision: 1, facts_seq: -1 }],
    ['an unbounded fact cursor', conflict(1), KEEP, { revision: 1, facts_seq: 2 ** 53 }]
  ])('%s is refused and nothing is held', (_label, conflictId, choice, seen) => {
    const d = deck()
    expect(d.proposals.propose(conflictId, choice, seen)).toEqual({ ok: false, code: 'invalid_request' })
    expect(d.proposals.list()).toEqual([])
    expect(d.announced).toEqual([])
  })
})

describe('which conflicts take a deposit', () => {
  test.each<[string, (d: ReturnType<typeof deck>) => void]>([
    ['before a poll answered', (d) => void (d.state.sync = null)],
    ['for a conflict the last poll did not tell', (d) => void (d.state.sync = told('alpha', [conflict(2)]))],
    ['while the last poll read another project', (d) => void (d.state.project = 'beta')]
  ])('none is held %s', (_label, arrange) => {
    const d = deck()
    arrange(d)
    expect(d.proposals.propose(conflict(1), KEEP, SEEN)).toEqual({ ok: false, code: 'conflict_unknown' })
    expect(d.announced).toEqual([])
    d.state.project = 'alpha'
    expect(d.proposals.list()).toEqual([])
  })

  test('a conflict the offline status alone tells takes a deposit', () => {
    const d = deck([])
    d.state.sync!.event.status.lot_offline = {
      sharing: 'supported',
      blocked: [],
      blocked_total: 0,
      conflicts: [{ project_key: 'alpha', lot_id: 'lot-a', conflict_id: conflict(1) }],
      conflicts_total: 1,
      resolutions: [],
      resolutions_total: 0
    }
    expect(d.proposals.propose(conflict(1), KEEP, SEEN).ok).toBe(true)
  })

  test('a deposit refused on its face or for an unknown conflict derives no project', () => {
    const d = deck()
    d.proposals.propose(conflict(1), null, SEEN)
    d.proposals.propose(conflict(2), KEEP, SEEN)
    expect(d.state.derived).toBe(0)
  })
})

describe('what the Deck holds', () => {
  test('the newest proposal of a conflict replaces the one before, under another id', () => {
    const d = deck()
    const first = d.deposit(1)
    const second = d.deposit(1, { kind: 'adopt', branch: factKey })
    expect(second).not.toBe(first)
    expect(d.proposals.list().map((p) => p.id)).toEqual([second])
  })

  test('one conflict id in two projects holds two proposals, each listed in its project alone', () => {
    const d = deck()
    const alpha = d.deposit(1)
    d.state.project = 'beta'
    d.state.sync = told('beta', [conflict(1)])
    expect(d.proposals.list()).toEqual([])
    const beta = d.deposit(1)
    expect(d.proposals.list().map((p) => p.id)).toEqual([beta])
    expect(d.announced.at(-1)!.map((p) => p.id)).toEqual([beta])
    d.state.project = 'alpha'
    expect(d.proposals.list().map((p) => p.id)).toEqual([alpha])
  })

  test('past 32 conflicts the one deposited longest ago goes, a redeposit counting as new', () => {
    const numbers = Array.from({ length: 34 }, (_, i) => i + 1)
    const d = deck(numbers)
    for (const n of numbers.slice(0, 32)) d.deposit(n)
    expect(d.held()).toEqual(numbers.slice(0, 32).map(conflict))
    d.deposit(1)
    d.deposit(33)
    expect(d.held()).toEqual([...numbers.slice(2, 32), 1, 33].map(conflict))
  })

  test('dismissing a proposal removes it alone and announces what is left', () => {
    const d = deck([1, 2])
    const first = d.deposit(1)
    d.deposit(2)
    expect(d.proposals.dismiss(first)).toBe(true)
    expect(d.held()).toEqual([conflict(2)])
    expect(d.announced.at(-1)!.map((p) => p.conflict_id)).toEqual([conflict(2)])
  })

  test.each<[string, (replaced: string) => unknown]>([
    ['a replaced id', (replaced) => replaced],
    ['an unknown id', () => 'unknown'],
    ['the conflict id', () => conflict(1)],
    ['no id', () => undefined]
  ])('dismissing %s changes and announces nothing', (_label, pick) => {
    const d = deck()
    const replaced = d.deposit(1)
    const kept = d.deposit(1)
    const announcements = d.announced.length
    expect(d.proposals.dismiss(pick(replaced))).toBe(false)
    expect(d.proposals.list().map((p) => p.id)).toEqual([kept])
    expect(d.announced.length).toBe(announcements)
  })
})

test('the three channels hand their arguments to the proposals', () => {
  const d = deck()
  const channels = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  registerLotProposalChannels((channel, fn) => channels.set(channel, fn), d.proposals)
  expect([...channels.keys()]).toEqual([
    'roadmapSync:proposeLotResolution',
    'roadmapSync:lotProposals',
    'roadmapSync:dismissLotProposal'
  ])
  const call = (channel: string, ...args: unknown[]): unknown => channels.get(channel)!({}, ...args)
  const result = call('roadmapSync:proposeLotResolution', conflict(1), KEEP, SEEN) as { ok: true; proposal: string }
  expect(result.ok).toBe(true)
  expect(call('roadmapSync:lotProposals')).toEqual([{ id: result.proposal, conflict_id: conflict(1), choice: KEEP, seen: SEEN }])
  expect(call('roadmapSync:dismissLotProposal', result.proposal)).toBe(true)
  expect(call('roadmapSync:lotProposals')).toEqual([])
})
