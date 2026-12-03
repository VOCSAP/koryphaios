// Workflow lane pure helpers: derived selection/layout/violations (no persisted
// positions -- everything recomputes from queue + depends_on).

import { test, expect } from 'bun:test'
import type { RoadmapItem } from '../desktop/src/shared/types'
import {
  buildStackIntoQueue,
  clampLaneHeight,
  compareById,
  dependsRelated,
  dependsWouldCycle,
  doneElsewhereOffLane,
  enqueueClosure,
  initialLaneHeight,
  insertAt,
  insertSlotAt,
  insertSoloWaves,
  isHead,
  isRoadmapLocked,
  joinAnchorAt,
  slotConflicts,
  laneEdges,
  laneItems,
  layoutLane,
  queuedItems,
  queueSourceOf,
  sameWaveMembership,
  siblingDeps,
  stackTargetAt,
  unmetDeps,
  wavesOf,
  WF_LANE_H_DEFAULT,
  WF_LANE_H_MIN,
  WF_NODE_H,
  WF_NODE_W,
  WF_PITCH_X,
  WF_PITCH_Y,
  WF_DEFAULT_LOT_ID,
  buildAppendToQueue,
  lotQueueSource,
  overlayLotQueue
} from '../desktop/src/shared/workflow'
import { DEFAULT_ROADMAP_LOT_ID } from '../shared/roadmap-lot'

function item(id: string, over: Partial<RoadmapItem> = {}): RoadmapItem {
  return {
    id,
    project_key: 'k',
    kind: 'feature',
    title: id,
    description: '',
    rationale: '',
    context: '',
    priority: 'could',
    value: 'medium',
    effort: 'medium',
    status: 'planned',
    tags: [],
    depends_on: [],
    created_by: 'deck',
    updated_by: 'deck',
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
    deleted_at: null,
    queue: null,
    locked: false,
    locked_by: null,
    locked_at: null,
    ...over
  }
}

// isHead selects exactly what index.ts's restart-time seed (roadmap card
// 5852c074, acceptance criterion 5) tracks as pre-claimed on Deck boot: an
// item the previous process dispatched and the lead already locked
// in_progress. The two false cases below are the ones the seed must NOT
// double-track: a queued-but-not-yet-dispatched item (still owned by
// wavesOf/firstQueued) and a fresh assignRoadmapItem direct-assign (K6),
// which writes in_progress+queue:null but -- being Deck-authored -- never
// sets `locked` itself (broker.ts only grants the lock to a non-'deck'
// author), so it reads identically to "never dispatched" until the assignee
// claims it with their own roadmap_update.
test('isHead: true only for a locked in_progress item with queue null', () => {
  expect(isHead(item('a', { status: 'in_progress', locked: true, queue: null }))).toBe(true)
})

test('isHead: false for a queued-but-not-yet-dispatched item, even if in_progress', () => {
  expect(isHead(item('a', { status: 'in_progress', locked: true, queue: 3 }))).toBe(false)
})

test('isHead: false for a fresh assignRoadmapItem direct-assign (in_progress, unlocked)', () => {
  expect(isHead(item('a', { status: 'in_progress', locked: false, queue: null }))).toBe(false)
})

test('isRoadmapLocked: a lock held outside in_progress still freezes the card', () => {
  expect(isRoadmapLocked(item('a', { status: 'planned', locked: true }))).toBe(true)
  expect(isRoadmapLocked(item('a', { status: 'done', locked: true }))).toBe(true)
  expect(isRoadmapLocked(item('a', { status: 'in_progress', locked: false }))).toBe(false)
})

test('isHead: false for a lock held outside in_progress (not active work)', () => {
  expect(isHead(item('a', { status: 'planned', locked: true, queue: null }))).toBe(false)
  expect(isHead(item('a', { status: 'done', locked: true, queue: null }))).toBe(false)
})

test('laneItems: queue order, locked in_progress heads first, closed items out', () => {
  const items = [
    item('q2', { queue: 2 }),
    item('q1', { queue: 1 }),
    item('done', { queue: 3, status: 'done' }),
    item('idle'),
    item('headB', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-02-02' }),
    item('headA', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-02' }),
    // in_progress but NOT locked and not queued: submitted, nobody works on it.
    item('limbo', { status: 'in_progress' })
  ]
  expect(laneItems(items).map((i) => i.id)).toEqual(['headA', 'headB', 'q1', 'q2'])
})

test('laneItems: two locked heads with the same locked_at are broken by id', () => {
  const items = [
    item('headZ', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' }),
    item('headA', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' })
  ]
  expect(laneItems(items).map((i) => i.id)).toEqual(['headA', 'headZ'])
})

test('doneElsewhereOffLane: keeps the cards that have neither a lane node nor an open send', () => {
  const lane = laneItems([item('queued', { queue: 1 }), item('head', { status: 'in_progress', locked: true })])
  const send = { card_id: 'sent', epoch: 1, mode: 'wave', target_peer_id: 'p', sent_at: '2026-01-01', claimed_at: null, own: true } as const
  const done = ['queued', 'neither', 'head', 'sent', 'unheld'].map((card_id) => ({ card_id, status: 'done' as const }))
  expect(doneElsewhereOffLane(done, lane, [send]).map((c) => c.card_id)).toEqual(['neither', 'unheld'])
})

test('layoutLane: a dependency-free queue renders as a flat left-to-right chain', () => {
  const ordered = laneItems([
    item('a', { queue: 1 }),
    item('b', { queue: 2 }),
    item('c', { queue: 3 }),
    item('d', { queue: 4 })
  ])
  const pos = layoutLane(ordered)
  expect(pos.get('a')).toEqual({ x: 0, y: 0, rank: 0, col: 0, row: 0 })
  expect(pos.get('b')!.col).toBe(1)
  expect(pos.get('c')!.col).toBe(2)
  expect(pos.get('d')!.col).toBe(3)
  expect([pos.get('b')!.y, pos.get('c')!.y, pos.get('d')!.y]).toEqual([0, 0, 0])
})

test('layoutLane: items tied on the same queue value share a column (a wave)', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2 }),
    item('C', { queue: 2 }), // tied with B: same broker-stamped wave
    item('D', { queue: 3 })
  ])
  const pos = layoutLane(ordered)
  expect(pos.get('A')!.col).toBe(0)
  expect(pos.get('B')!.col).toBe(1)
  expect(pos.get('C')!.col).toBe(1)
  expect(pos.get('B')!.row).toBe(0)
  expect(pos.get('C')!.row).toBe(1)
  expect(pos.get('C')!.y).toBe(WF_PITCH_Y) // stacked below B
  expect(pos.get('D')!.col).toBe(2)
  expect(pos.get('D')!.x).toBe(2 * WF_PITCH_X)
})

test('layoutLane: a depends_on link does NOT pull items into the same column anymore', () => {
  // Unlike the old dependency-depth layout, a dependency chain with distinct
  // queue values now lands in distinct columns -- the wave is defined purely
  // by the tied queue value, not by the graph shape.
  const ordered = laneItems([
    item('a1', { queue: 1 }),
    item('a2', { queue: 2, depends_on: ['a1'] })
  ])
  const pos = layoutLane(ordered)
  expect(pos.get('a1')!.col).toBe(0)
  expect(pos.get('a2')!.col).toBe(1)
})

test('layoutLane: distinct queue values rank densely, a gap does not draw an empty column', () => {
  const ordered = laneItems([item('a', { queue: 1 }), item('b', { queue: 7 })])
  const pos = layoutLane(ordered)
  expect(pos.get('a')!.col).toBe(0)
  expect(pos.get('b')!.col).toBe(1)
  expect(pos.get('b')!.x).toBe(WF_PITCH_X)
})

test('layoutLane: locked heads share column 0 -- observed concurrency, not a queue', () => {
  const ordered = laneItems([
    item('headA', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' }),
    item('headB', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-02' }),
    item('q1', { queue: 1 })
  ])
  const pos = layoutLane(ordered)
  expect(pos.get('headA')).toEqual({ x: 0, y: 0, rank: 0, col: 0, row: 0 })
  expect(pos.get('headB')).toEqual({ x: 0, y: WF_PITCH_Y, rank: 1, col: 0, row: 1 })
  // Queue columns start after the shared heads column, not at 0.
  expect(pos.get('q1')!.col).toBe(1)
  expect(pos.get('q1')!.x).toBe(WF_PITCH_X)
})

test('layoutLane: with no locked heads, queue columns start at column 0', () => {
  const ordered = laneItems([item('q1', { queue: 5 })])
  const pos = layoutLane(ordered)
  expect(pos.get('q1')!.col).toBe(0)
  expect(pos.get('q1')!.x).toBe(0)
})

test('laneEdges: flags a dependency queued after its dependent', () => {
  const ordered = laneItems([
    item('early', { queue: 1, depends_on: ['late'] }),
    item('late', { queue: 2 }),
    item('after', { queue: 3, depends_on: ['late'] })
  ])
  const edges = laneEdges(ordered)
  expect(edges).toContainEqual({ from: 'late', to: 'early', violated: true })
  expect(edges).toContainEqual({ from: 'late', to: 'after', violated: false })
})

test('unmetDeps: reports off-lane unfinished dependencies, skips done, separates unknown ids', () => {
  const all = [
    item('shown', { queue: 1, depends_on: ['off', 'finished', 'ghost', 'gone'] }),
    item('off'),
    item('finished', { status: 'done' }),
    item('gone', { status: 'archived' })
  ]
  const shown = new Set(['shown'])
  const r = unmetDeps(all[0]!, all, shown)
  expect(r.unmet.map((i) => i.id).sort()).toEqual(['gone', 'off'])
  expect(r.unknown).toEqual(['ghost'])
})

const A = 'aaaaaaaa-1111-4000-8000-000000000001'
const B = 'aaaaaaab-2222-4000-8000-000000000002'
const C1 = 'cccccccc-1111-4000-8000-000000000003'
const C2 = 'cccccccc-2222-4000-8000-000000000004'

test('unmetDeps: an 8+ hex prefix resolves to the unique item, like the dispatcher', () => {
  const dep = item(A)
  const head = item('h', { queue: 1, depends_on: [A.slice(0, 8)] })
  const r = unmetDeps(head, [head, dep], new Set(['h']))
  expect(r.unknown).toEqual([])
  expect(r.unmet.map((i) => i.id)).toEqual([A])
})

test('unmetDeps: a prefix shorter than 8 chars or non-hex is unknown', () => {
  const dep = item(A)
  const head = item('h', { queue: 1, depends_on: [A.slice(0, 7), 'zzzzzzzz'] })
  const r = unmetDeps(head, [head, dep], new Set(['h']))
  expect(r.unmet).toEqual([])
  expect(r.unknown).toEqual([A.slice(0, 7), 'zzzzzzzz'])
})

test('unmetDeps: an ambiguous prefix is unknown, a longer one disambiguates', () => {
  const all = [item(C1), item(C2)]
  const head = item('h', { queue: 1, depends_on: ['cccccccc', C2.slice(0, 13)] })
  const r = unmetDeps(head, [head, ...all], new Set(['h']))
  expect(r.unknown).toEqual(['cccccccc'])
  expect(r.unmet.map((i) => i.id)).toEqual([C2])
})

test('unmetDeps: a done dependency named by prefix is neither unmet nor unknown', () => {
  const head = item('h', { queue: 1, depends_on: [A.slice(0, 8)] })
  const r = unmetDeps(head, [head, item(A, { status: 'done' })], new Set(['h']))
  expect(r).toEqual({ unmet: [], unknown: [] })
})

test('unmetDeps: a self-dependency resolves to the shown item, so it is neither unmet nor unknown', () => {
  const head = item('h', { queue: 1, depends_on: ['h'] })
  expect(unmetDeps(head, [head], new Set(['h']))).toEqual({ unmet: [], unknown: [] })
})

test('dependsWouldCycle walks depends_on transitively', () => {
  const items = [
    item('a', { depends_on: ['b'] }),
    item('b', { depends_on: ['c'] }),
    item('c')
  ]
  // c -> depends on a? a already (transitively) depends on c: cycle.
  expect(dependsWouldCycle(items, 'c', 'a')).toBe(true)
  expect(dependsWouldCycle(items, 'a', 'a')).toBe(true)
  expect(dependsWouldCycle(items, 'a', 'c')).toBe(false)
})

test('insertSlotAt: index counts the cards left of the cut, a wave counts as one column', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2 }),
    item('C', { queue: 2 }) // tied with B: a two-item wave in column 1
  ])
  const pos = layoutLane(ordered)
  expect(insertSlotAt(ordered, pos, -100).index).toBe(0)
  // Between column 0 (A) and column 1 (B+C): after A only.
  expect(insertSlotAt(ordered, pos, WF_PITCH_X - 10).index).toBe(1)
  expect(insertSlotAt(ordered, pos, 99 * WF_PITCH_X).index).toBe(3)
})

test('insertSlotAt: join is true inside an existing wave band, false in the gap or outside', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2 }),
    item('C', { queue: 2 }) // tied with B: column 1's band
  ])
  const pos = layoutLane(ordered)
  const bx = pos.get('B')!.x
  // Squarely inside column 1's band: joins that wave.
  expect(insertSlotAt(ordered, pos, bx + WF_NODE_W / 2)).toEqual({ index: 1, join: true })
  // In the gap between column 0 and column 1's bands: a cut, not a join.
  const gapMid = WF_PITCH_X - (WF_PITCH_X - WF_NODE_W) / 2
  expect(insertSlotAt(ordered, pos, gapMid)).toEqual({ index: 1, join: false })
  // Off the far end: neither inside a band nor a join.
  expect(insertSlotAt(ordered, pos, 99 * WF_PITCH_X)).toEqual({ index: 3, join: false })
})

test('insertSlotAt: the heads column never counts as a join target', () => {
  const ordered = laneItems([
    item('head', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' }),
    item('q1', { queue: 1 })
  ])
  const pos = layoutLane(ordered)
  // Squarely on the heads column (x = 0): still not a join.
  expect(insertSlotAt(ordered, pos, WF_NODE_W / 2).join).toBe(false)
})

test('insertSlotAt: an empty lane never throws and reports no join', () => {
  const pos = layoutLane([])
  expect(insertSlotAt([], pos, 0)).toEqual({ index: 0, join: false })
})

test('stackTargetAt: above/below a column card reads as a parallel placement', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2, depends_on: ['A'] })
  ])
  const pos = layoutLane(ordered)
  const bPos = pos.get('B')!
  // Clearly below B, in B's column band: stack against B.
  const below = stackTargetAt(ordered, pos, bPos.x + WF_NODE_W / 2, bPos.y + WF_NODE_H * 2)
  expect(below?.targetId).toBe('B')
  expect(below?.x).toBe(bPos.x)
  expect(below?.y).toBe(bPos.y + WF_PITCH_Y)
  // Directly ON B: not a stack (stays an insertion).
  expect(stackTargetAt(ordered, pos, bPos.x + WF_NODE_W / 2, bPos.y + WF_NODE_H / 2)).toBeNull()
  // Far from any column band: nothing.
  expect(stackTargetAt(ordered, pos, 99 * WF_PITCH_X, 0)).toBeNull()
  // The dragged card never targets itself.
  const self = stackTargetAt(ordered, pos, bPos.x + WF_NODE_W / 2, bPos.y + WF_NODE_H * 2, 'B')
  expect(self?.targetId).not.toBe('B')
})

test('siblingDeps copies the target dependencies, sanitized', () => {
  const chain = [
    item('A'),
    item('B', { depends_on: ['A'] }),
    item('C', { depends_on: ['B'] })
  ]
  // Drag C next to B: C adopts B's deps ({A}), dropping its dep on B.
  expect(siblingDeps(chain, 'C', 'B')).toEqual(['A'])
  // Drag B next to C: C's only dep is B itself -- nothing shareable.
  expect(siblingDeps(chain, 'B', 'C')).toBeNull()
  // Target without dependencies: the gesture cannot express parallelism.
  expect(siblingDeps(chain, 'C', 'A')).toBeNull()
  // Cycle-inducing parents are filtered out.
  const tri = [item('X'), item('Y', { depends_on: ['X'] }), item('Z', { depends_on: ['Y', 'X'] })]
  expect(siblingDeps(tri, 'X', 'Z')).toBeNull() // Y and X both cycle back to X
  expect(siblingDeps(tri, 'Y', 'Z')).toEqual(['X']) // Y kept out (self), X fine
})

const WAVES_FIXTURE = [
  item('a', { queue: 1 }),
  item('b', { queue: 2 }),
  item('c', { queue: 2 }),
  item('d', { queue: 3 })
]

test('stacking a dependency-free card onto a dependency-free target puts it in the target wave', () => {
  const src = queueSourceOf([...WAVES_FIXTURE, item('x')])
  const { ids, waves } = buildStackIntoQueue(src, 'x', 'b')
  expect(waves).toEqual([['a'], ['b', 'c', 'x'], ['d']])
  expect(ids).toEqual(waves.flat())
})

test('stacking a card already queued elsewhere removes it from its previous wave', () => {
  const src = queueSourceOf([
    ...WAVES_FIXTURE,
    item('x', { queue: 4 }),
    item('y', { queue: 4 })
  ])
  expect(buildStackIntoQueue(src, 'x', 'a').waves).toEqual([['a', 'x'], ['b', 'c'], ['d'], ['y']])
})

test('stacking the only card of a wave drops the emptied wave', () => {
  const src = queueSourceOf([...WAVES_FIXTURE, item('x', { queue: 4 })])
  const { ids, waves } = buildStackIntoQueue(src, 'x', 'a')
  expect(waves).toEqual([['a', 'x'], ['b', 'c'], ['d']])
  expect(ids).toEqual(['a', 'x', 'b', 'c', 'd'])
})

test('stacking a card from a later wave keeps the other waves and the flat order', () => {
  const src = queueSourceOf(WAVES_FIXTURE)
  const { ids, waves } = buildStackIntoQueue(src, 'd', 'a')
  expect(waves).toEqual([['a', 'd'], ['b', 'c']])
  expect(ids).toEqual(['a', 'd', 'b', 'c'])
})

test('a directive card keeps a solo wave right after the target wave', () => {
  const asDragged = queueSourceOf([...WAVES_FIXTURE, item('x', { kind: 'directive' })])
  expect(buildStackIntoQueue(asDragged, 'x', 'b').waves).toEqual([['a'], ['b', 'c'], ['x'], ['d']])
  const asTarget = queueSourceOf([
    item('a', { queue: 1 }),
    item('t', { queue: 2, kind: 'directive' }),
    item('x')
  ])
  expect(buildStackIntoQueue(asTarget, 'x', 't').waves).toEqual([['a'], ['t'], ['x']])
})

test('a target outside the queue appends the card as a solo wave at the end', () => {
  const head = item('h', { status: 'in_progress', locked: true, locked_by: 'p' })
  const src = queueSourceOf([...WAVES_FIXTURE, head, item('x')])
  expect(buildStackIntoQueue(src, 'x', 'h').waves).toEqual([['a'], ['b', 'c'], ['d'], ['x']])
})

test('stacking a card with a two-level unqueued closure queues it dependency-first as solo waves before the target wave', () => {
  const src = queueSourceOf([
    ...WAVES_FIXTURE,
    item('x', { depends_on: ['q'] }),
    item('q', { depends_on: ['r'] }),
    item('r')
  ])
  const { ids, waves } = buildStackIntoQueue(src, 'x', 'b')
  expect(waves).toEqual([['a'], ['r'], ['q'], ['b', 'c', 'x'], ['d']])
  expect(ids).toEqual(waves.flat())
})

test('a queued card stacked with an unqueued dependency leaves its wave and brings the dependency before the target wave', () => {
  const src = queueSourceOf([
    ...WAVES_FIXTURE,
    item('x', { queue: 4, depends_on: ['q'] }),
    item('q')
  ])
  expect(buildStackIntoQueue(src, 'x', 'a').waves).toEqual([['q'], ['a', 'x'], ['b', 'c'], ['d']])
})

test('a dependency already queued, done or a locked head is not queued again', () => {
  const head = item('h', { status: 'in_progress', locked: true, locked_by: 'p' })
  const src = queueSourceOf([
    ...WAVES_FIXTURE,
    head,
    item('done', { status: 'done' }),
    item('x', { depends_on: ['a', 'h', 'done'] })
  ])
  expect(buildStackIntoQueue(src, 'x', 'b').waves).toEqual([['a'], ['b', 'c', 'x'], ['d']])
})

test('the closure of a directive stacked on a card stays solo, right before the directive wave', () => {
  const src = queueSourceOf([
    ...WAVES_FIXTURE,
    item('x', { kind: 'directive', depends_on: ['q'] }),
    item('q')
  ])
  expect(buildStackIntoQueue(src, 'x', 'b').waves).toEqual([['a'], ['b', 'c'], ['q'], ['x'], ['d']])
})

test('a target outside the queue brings the closure and the card as solo waves at the end', () => {
  const head = item('h', { status: 'in_progress', locked: true, locked_by: 'p' })
  const src = queueSourceOf([...WAVES_FIXTURE, head, item('x', { depends_on: ['q'] }), item('q')])
  expect(buildStackIntoQueue(src, 'x', 'h').waves).toEqual([['a'], ['b', 'c'], ['d'], ['q'], ['x']])
})

test('the closure follows the dependencies the card is about to adopt, not the ones it holds now', () => {
  const src = queueSourceOf([
    ...WAVES_FIXTURE,
    item('x', { depends_on: ['old'] }),
    item('old'),
    item('adopted')
  ])
  expect(buildStackIntoQueue(src, 'x', 'b', ['adopted']).waves).toEqual([['a'], ['adopted'], ['b', 'c', 'x'], ['d']])
  expect(buildStackIntoQueue(src, 'x', 'b').waves).toEqual([['a'], ['old'], ['b', 'c', 'x'], ['d']])
})

test('sameWaveMembership ignores the order inside a wave but not the order of the waves', () => {
  expect(sameWaveMembership([['a', 'c'], ['d']], [['c', 'a'], ['d']])).toBe(true)
  expect(sameWaveMembership([['a'], ['d']], [['d'], ['a']])).toBe(false)
  expect(sameWaveMembership([['a', 'c'], ['d']], [['a'], ['c', 'd']])).toBe(false)
})

test('dependsRelated: any dependency path (either direction) forbids parallelism', () => {
  const chain = [
    item('A'),
    item('B', { depends_on: ['A'] }),
    item('C', { depends_on: ['B'] }),
    item('E')
  ]
  expect(dependsRelated(chain, 'B', 'C')).toBe(true) // direct
  expect(dependsRelated(chain, 'C', 'A')).toBe(true) // transitive, reversed args
  expect(dependsRelated(chain, 'B', 'E')).toBe(false) // unrelated
})

test('enqueueClosure: diamond dependencies close once, dependency-first', () => {
  // D depends on B and C, both depend on A: A must appear exactly once,
  // before B and C, and D itself is excluded (the caller places it).
  const items = [
    item('A'),
    item('B', { depends_on: ['A'] }),
    item('C', { depends_on: ['A'] }),
    item('D', { depends_on: ['B', 'C'] })
  ]
  const closure = enqueueClosure(items, 'D')
  expect(closure).toEqual(['A', 'B', 'C'])
})

test('enqueueClosure: an already-queued dependency is not re-added', () => {
  const items = [
    item('A', { queue: 1 }),
    item('B', { depends_on: ['A'] })
  ]
  expect(enqueueClosure(items, 'B')).toEqual([])
})

test('enqueueClosure: a done dependency is settled, not re-queued', () => {
  const items = [item('A', { status: 'done' }), item('B', { depends_on: ['A'] })]
  expect(enqueueClosure(items, 'B')).toEqual([])
})

test('enqueueClosure: an archived dependency is settled, not re-queued', () => {
  const items = [item('A', { status: 'archived' }), item('B', { depends_on: ['A'] })]
  expect(enqueueClosure(items, 'B')).toEqual([])
})

test('enqueueClosure: a locked in_progress head is active work, not re-queued', () => {
  const items = [
    item('A', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' }),
    item('B', { depends_on: ['A'] })
  ]
  expect(enqueueClosure(items, 'B')).toEqual([])
})

test('enqueueClosure: a dangling dependency id (deleted/absent item) is ignored', () => {
  const items = [item('B', { depends_on: ['ghost', 'A'] }), item('A')]
  expect(enqueueClosure(items, 'B')).toEqual(['A'])
})

test('enqueueClosure: terminates and de-duplicates on a dependency cycle', () => {
  // A <-> B is a malformed cycle (depends_on should be a DAG, but the data
  // can still contain one); the closure must terminate, not loop forever.
  const items = [item('A', { depends_on: ['B'] }), item('B', { depends_on: ['A'] })]
  expect(enqueueClosure(items, 'A')).toEqual(['B'])
})

test('enqueueClosure: a done item with an unfinished nested dependency still enqueues that dependency', () => {
  // C depends on B (done), B depends on A (planned, not queued). This is an
  // inconsistent state -- B should not have been marked done while its own
  // dependency A is unfinished -- but the closure does not trust the done
  // flag to mean "and everything under it is settled too": it still walks
  // into B's dependencies and surfaces A. Deliberate safe bias, see the
  // comment in enqueueClosure (shared/workflow.ts).
  const items = [
    item('A'),
    item('B', { status: 'done', depends_on: ['A'] }),
    item('C', { depends_on: ['B'] })
  ]
  expect(enqueueClosure(items, 'C')).toEqual(['A'])
})

test('compareById: byte compare, single source of truth for id tiebreaks', () => {
  expect(compareById(item('a'), item('b'))).toBe(-1)
  expect(compareById(item('b'), item('a'))).toBe(1)
})

test('queuedItems: orders by queue position, skips done/archived/unqueued/heads', () => {
  const items = [
    item('b', { queue: 2 }),
    item('a', { queue: 1 }),
    item('c', { queue: null }),
    item('d', { queue: 3, status: 'done' }),
    item('e', { queue: 4, status: 'archived' }),
    item('f', { queue: null, status: 'in_progress', locked: true, locked_at: '2026-01-01' })
  ]
  expect(queuedItems(items).map((i) => i.id)).toEqual(['a', 'b'])
})

test('queuedItems: a queue tie is broken by id, not by the input array order', () => {
  // Load-bearing regression: the broker's list endpoint returns items
  // ordered by created_at, id -- NOT by queue. If queuedItems relied on
  // Array.prototype.sort's stability instead of a real id tiebreak, a tie
  // on `queue` would silently resolve to created_at order and only LOOK
  // correct because created_at happens to agree with id today. Build the
  // input already in created_at order (oldest first) but with created_at
  // deliberately in the REVERSE order of id, so a missing/wrong tiebreak
  // and the correct byte-compare tiebreak produce different, observable
  // results. This must fail if compareById is removed from queuedItems.
  const items = [
    item('z', { queue: 5, created_at: '2026-01-01' }), // oldest, highest id
    item('a', { queue: 5, created_at: '2026-01-02' }) // newest, lowest id
  ]
  expect(queuedItems(items).map((i) => i.id)).toEqual(['a', 'z'])
})

test('slotConflicts: flags deps landing after the cut and dependents before it', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2, depends_on: ['A'] }),
    item('C', { queue: 3, depends_on: ['B'] })
  ])
  const b = ordered.find((i) => i.id === 'B')!
  // Moving B to the front puts it before its dependency A.
  expect(slotConflicts(ordered, b, 0)).toEqual(['A'])
  // Moving B to the end puts it after its dependent C.
  expect(slotConflicts(ordered, b, 3)).toEqual(['C'])
  // Keeping B in the middle wrongs nobody.
  expect(slotConflicts(ordered, b, 1)).toEqual([])
  // join omitted (defaults false): identical to the calls above.
  expect(slotConflicts(ordered, b, 0, false)).toEqual(['A'])
})

test('slotConflicts: join=true additionally flags a direct dependency link inside the joined wave', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2 }),
    item('C', { queue: 2, depends_on: ['A'] }) // tied with B, but depends on A
  ])
  const a = ordered.find((i) => i.id === 'A')!
  // Dropping A to join B/C's wave: the plain before/after check does not
  // flag C (A lands ahead of C in that slot), but A and C are directly
  // linked, so join=true must still catch it.
  expect(slotConflicts(ordered, a, 1, true)).toContain('C')
  expect(slotConflicts(ordered, a, 1, false)).toEqual([])
})

test('slotConflicts: join=true against a heads-only column never adds a conflict', () => {
  const ordered = laneItems([
    item('head', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' }),
    item('q', { queue: 1 })
  ])
  const q = ordered.find((i) => i.id === 'q')!
  // Dropping q at slot 0 (the heads column): join=true must not treat the
  // head as a wave partner -- heads are never queue-tied.
  expect(slotConflicts(ordered, q, 0, true)).toEqual([])
})

test('slotConflicts: an empty lane or a drag id absent from it never throws', () => {
  expect(slotConflicts([], item('stray'), 0)).toEqual([])
  expect(slotConflicts([], item('stray'), 0, true)).toEqual([])
})

test('insertAt moves an already-queued id and clamps the slot', () => {
  expect(insertAt(['a', 'b', 'c'], 'x', 1)).toEqual(['a', 'x', 'b', 'c'])
  expect(insertAt(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b'])
  expect(insertAt(['a', 'b', 'c'], 'a', 99)).toEqual(['b', 'c', 'a'])
})

test('wavesOf: groups consecutive same-queue items into one wave', () => {
  const queued = queuedItems([
    item('a', { queue: 1 }),
    item('b', { queue: 2 }),
    item('c', { queue: 2 }), // tied with b
    item('d', { queue: 3 })
  ])
  expect(wavesOf(queued)).toEqual([['a'], ['b', 'c'], ['d']])
})

test('wavesOf: a null queue never groups, even adjacent to another null', () => {
  const queued = [item('a', { queue: null }), item('b', { queue: null })]
  expect(wavesOf(queued)).toEqual([['a'], ['b']])
})

test('wavesOf: an empty list returns an empty grouping', () => {
  expect(wavesOf([])).toEqual([])
})

test('insertSoloWaves: appends singleton waves at the tail, in order, when at === total length', () => {
  const waves = [['a'], ['b', 'c']]
  expect(insertSoloWaves(waves, 3, ['d', 'e'])).toEqual([['a'], ['b', 'c'], ['d'], ['e']])
})

test('insertSoloWaves: prepends at index 0 without disturbing the first wave', () => {
  const waves = [['a', 'b']]
  expect(insertSoloWaves(waves, 0, ['z'])).toEqual([['z'], ['a', 'b']])
})

test('insertSoloWaves: splicing into the middle of a wave breaks it into two ties', () => {
  // A foreign, order-only id landing between two tied members necessarily
  // un-ties them positionally (see the doc comment on insertSoloWaves).
  const waves = [['a', 'b', 'c']]
  expect(insertSoloWaves(waves, 1, ['x'])).toEqual([['a'], ['x'], ['b', 'c']])
})

test('insertSoloWaves: an empty ids list returns the input unchanged', () => {
  const waves = [['a'], ['b']]
  expect(insertSoloWaves(waves, 1, [])).toBe(waves)
})

test('joinAnchorAt: resolves to a wave member id inside its band, null in the gap', () => {
  const ordered = laneItems([
    item('A', { queue: 1 }),
    item('B', { queue: 2 }),
    item('C', { queue: 2 }) // tied with B
  ])
  const pos = layoutLane(ordered)
  const bx = pos.get('B')!.x
  expect(joinAnchorAt(ordered, pos, bx + WF_NODE_W / 2)).toBe('B')
  const gapMid = WF_PITCH_X - (WF_PITCH_X - WF_NODE_W) / 2
  expect(joinAnchorAt(ordered, pos, gapMid)).toBeNull()
})

test('joinAnchorAt: the heads column never resolves to an anchor', () => {
  const ordered = laneItems([
    item('head', { status: 'in_progress', locked: true, locked_by: 'p', locked_at: '2026-01-01' }),
    item('q1', { queue: 1 })
  ])
  const pos = layoutLane(ordered)
  expect(joinAnchorAt(ordered, pos, WF_NODE_W / 2)).toBeNull()
})

// A non-lane append (queueItem/saveDraft-style) must preserve an existing wave
// tie rather than flatten it to 1..N: the broker requires a `waves` argument
// on every roadmap:reorder call, so a call site sending `ids` alone is
// refused outright. Composing wavesOf + insertSoloWaves derives that argument
// from the existing queue order instead.
test('wavesOf + insertSoloWaves: a non-lane append preserves an existing wave tie', () => {
  const items = [item('a', { queue: 1 }), item('b', { queue: 1 }), item('c')]
  const queued = queuedItems(items)
  const queuedIds = queued.map((i) => i.id)
  const ids = [...queuedIds, 'c']
  const waves = insertSoloWaves(wavesOf(queued), queuedIds.length, ['c'])
  expect(waves).toEqual([['a', 'b'], ['c']])
  expect(waves.flat()).toEqual(ids)
})

// When the target sits mid-wave, splicing at its raw flat index lands inside
// the wave and un-ties wave-mates the operator never touched. The fix rounds
// the splice point to the flat boundary right after the target's whole wave,
// keeping a mid-wave target's wave intact.
test('wavesOf + insertSoloWaves: rounding to the end of the target wave (stackItem-style) keeps a mid-wave target\'s wave whole', () => {
  const items = [item('a', { queue: 1 }), item('b', { queue: 1 }), item('c', { queue: 1 })]
  const queued = queuedItems(items)
  const queuedIds = queued.map((i) => i.id)
  const baseWaves = wavesOf(queued)
  const targetWave = baseWaves.findIndex((w) => w.includes('b'))
  const boundary = baseWaves.slice(0, targetWave + 1).reduce((n, w) => n + w.length, 0)
  const ids = insertAt(queuedIds, 'drag', boundary)
  const waves = insertSoloWaves(baseWaves, ids.indexOf('drag'), ['drag'])
  expect(waves).toEqual([['a', 'b', 'c'], ['drag']])
  expect(waves.flat()).toEqual(ids)
})

test('wavesOf + insertSoloWaves: stacking on the last member of a wave is unchanged (non-regression)', () => {
  const items = [item('a', { queue: 1 }), item('b', { queue: 1 })]
  const queued = queuedItems(items)
  const queuedIds = queued.map((i) => i.id)
  const baseWaves = wavesOf(queued)
  const targetWave = baseWaves.findIndex((w) => w.includes('b'))
  const boundary = baseWaves.slice(0, targetWave + 1).reduce((n, w) => n + w.length, 0)
  expect(boundary).toBe(queuedIds.indexOf('b') + 1)
  const ids = insertAt(queuedIds, 'drag', boundary)
  const waves = insertSoloWaves(baseWaves, ids.indexOf('drag'), ['drag'])
  expect(waves).toEqual([['a', 'b'], ['drag']])
})

test('clampLaneHeight: floors at WF_LANE_H_MIN regardless of viewport', () => {
  expect(clampLaneHeight(10, 1080)).toBe(WF_LANE_H_MIN)
  expect(clampLaneHeight(-500, 200)).toBe(WF_LANE_H_MIN)
})

test('clampLaneHeight: ceils at 60% of the viewport height', () => {
  expect(clampLaneHeight(9999, 1000)).toBe(600)
  expect(clampLaneHeight(500, 1000)).toBe(500)
})

test('clampLaneHeight: a tiny viewport still leaves the floor as the ceiling', () => {
  // 60vh of a 200px-tall viewport (120) is below the floor -- the floor wins,
  // never a ceiling smaller than the minimum usable height.
  expect(clampLaneHeight(9999, 200)).toBe(WF_LANE_H_MIN)
})

test('clampLaneHeight: a non-finite input floors instead of propagating NaN', () => {
  // NaN and +/-Infinity are all non-finite: none may reach Math.max/min and
  // propagate into `height: NaN` (or an unusable infinite height) downstream.
  expect(clampLaneHeight(NaN, 1080)).toBe(WF_LANE_H_MIN)
  expect(clampLaneHeight(Infinity, 1080)).toBe(WF_LANE_H_MIN)
  expect(clampLaneHeight(-Infinity, 1080)).toBe(WF_LANE_H_MIN)
})

test('initialLaneHeight: restore/seed path clamps a persisted value against the CURRENT viewport', () => {
  // Valid on the 1440px-tall screen it was saved from (60vh = 864)...
  expect(initialLaneHeight(800, 1440)).toBe(800)
  // ...but must clamp on restore into a smaller window/screen (60vh = 460.8),
  // not overflow the lane and push the resize handle off-screen.
  expect(initialLaneHeight(800, 768)).toBe(461)
})

test('initialLaneHeight: absent or corrupt config value falls back to the default, then clamps', () => {
  expect(initialLaneHeight(undefined, 1080)).toBe(WF_LANE_H_DEFAULT)
  expect(initialLaneHeight(NaN, 1080)).toBe(WF_LANE_H_MIN)
})

const TAG_B = 'b'.repeat(64)
const rank = (card_id: string, queue: number) => ({ card_id, queue, content_rev: 9, dispatch_state_tag: TAG_B })
const held = (id: string, lot_id: string | null) =>
  item(id, { lot_id, status: 'in_progress', locked: true, locked_at: '2026-01-01' })

test('the Deck names the default lane as the core does', () => {
  expect(WF_DEFAULT_LOT_ID).toBe(DEFAULT_ROADMAP_LOT_ID)
})

test('overlayLotQueue takes ranks and tokens from the lot state and unqueues every other card', () => {
  const listed = [item('a', { queue: 1 }), item('n1', { lot_id: 'L' }), item('n2', { lot_id: 'L', content_rev: 3 })]
  const overlaid = overlayLotQueue(listed, [rank('n2', 4)])
  expect(overlaid.map((i) => [i.id, i.queue, i.content_rev, i.dispatch_state_tag])).toEqual([
    ['a', null, undefined, undefined],
    ['n1', null, undefined, undefined],
    ['n2', 4, 9, TAG_B]
  ])
})

test('the default lane shows its own heads and queue, never a locked card of a named lot', () => {
  const cards = [
    held('free', null),
    held('own', 'default'),
    held('foreign', 'L'),
    item('q', { queue: 1 }),
    item('ranked', { lot_id: 'L', queue: 2 })
  ]
  expect(laneItems(cards).map((i) => i.id)).toEqual(['free', 'own', 'q'])
})

test('a named lane shows its own heads and ranked members alone', () => {
  const cards = overlayLotQueue(
    [held('free', null), held('mine', 'L'), held('other', 'M'), item('q', { queue: 1 }), item('n', { lot_id: 'L' })],
    [rank('n', 1)]
  )
  expect(laneItems(cards, 'L').map((i) => i.id)).toEqual(['mine', 'n'])
})

test.each<[string, string, string[]]>([
  ['the default lane', 'default', ['loose', 'unnamed']],
  ['a named lane', 'L', ['mine']]
])('the closure of %s takes its own cards alone, walking through the others', (_name, lotId, expected) => {
  const cards = [
    item('loose'),
    item('unnamed', { lot_id: 'default', depends_on: ['mine'] }),
    item('mine', { lot_id: 'L', depends_on: ['other'] }),
    item('other', { lot_id: 'M', depends_on: ['loose'] }),
    item('top', { depends_on: ['unnamed'] })
  ]
  expect(enqueueClosure(cards, 'top', lotId)).toEqual(expected)
})

test('queuing in the default queue never pulls a dependency out of a named lot', () => {
  const cards = [item('q', { queue: 1 }), item('named', { lot_id: 'L' }), item('top', { depends_on: ['named'] })]
  expect(buildAppendToQueue(queueSourceOf(cards), 'top').ids).toEqual(['q', 'top'])
  expect(buildStackIntoQueue(queueSourceOf(cards), 'top', 'q').ids).toEqual(['q', 'top'])
})

test("a named lot's source orders the lot's queue alone and pulls only its members", () => {
  const cards = [
    item('q', { queue: 1 }),
    item('n1', { lot_id: 'L' }),
    item('dep', { lot_id: 'L' }),
    item('loose'),
    item('n2', { lot_id: 'L', depends_on: ['dep', 'loose'] })
  ]
  const src = lotQueueSource(queueSourceOf(cards), 'L', [rank('n1', 1)])
  expect(buildAppendToQueue(src, 'n2')).toEqual({ ids: ['n1', 'dep', 'n2'], waves: [['n1'], ['dep'], ['n2']] })
  expect(buildStackIntoQueue(src, 'n2', 'n1')).toEqual({ ids: ['dep', 'n1', 'n2'], waves: [['dep'], ['n1', 'n2']] })
})
