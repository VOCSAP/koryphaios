// Workflow lane (roadmap view, bottom pane): pure selection/layout/validation
// helpers for the graphical dispatch queue. Positions are DERIVED from the
// queue order and the depends_on graph on every render -- nothing here is
// persisted, so the lane can never drift from the shared roadmap. No
// electron/node imports: the renderer draws with it and bun tests it.

import type { RoadmapItem, RoadmapLotDoneElsewhere, RoadmapLotOpenSend, RoadmapLotQueuedCard } from './types'

export const WF_NODE_W = 200
export const WF_NODE_H = 84
/** Pitch between card origins: X follows the queue rank, Y the stream row. */
export const WF_PITCH_X = 250
export const WF_PITCH_Y = 116
export const WF_ZOOM_MIN = 0.4
export const WF_ZOOM_MAX = 1.5
/** Auto-fit stops shrinking below this zoom; the lane scrolls instead. */
export const WF_FIT_FLOOR = 0.55

/** Canvas height (px): default/floor, plus the ceiling as a viewport fraction. */
export const WF_LANE_H_DEFAULT = 240
export const WF_LANE_H_MIN = 140
export const WF_LANE_H_MAX_VH = 0.6

/** Clamp a candidate lane height to [WF_LANE_H_MIN, WF_LANE_H_MAX_VH * viewportH]. */
export function clampLaneHeight(px: number, viewportH: number): number {
  // A corrupted/NaN input (bad config, bad viewport read) must floor, not
  // propagate: Math.max(min, NaN) is NaN, which would flow into `height: NaN`.
  const safePx = Number.isFinite(px) ? px : WF_LANE_H_MIN
  const max = Math.max(WF_LANE_H_MIN, viewportH * WF_LANE_H_MAX_VH)
  return Math.round(Math.min(max, Math.max(WF_LANE_H_MIN, safePx)))
}

/**
 * The height to seed the lane's `useState` from: the persisted config value
 * (clamped to the CURRENT viewport) or the default when absent/corrupt. A
 * value valid on the viewport it was saved from can exceed the ceiling of a
 * smaller one on restore (different window size, different PC) -- this must
 * clamp on seed, not only on live drag, or the handle itself can end up
 * pushed off-screen and unrecoverable via the gesture.
 */
export function initialLaneHeight(configHeight: number | undefined, viewportH: number): number {
  return clampLaneHeight(configHeight ?? WF_LANE_H_DEFAULT, viewportH)
}

/**
 * Frozen by an agent's work-lock (PLAN K2), whatever its status: a lock can
 * outlive in_progress, and such a card is not free until Stop releases it.
 */
export function isRoadmapLocked(i: RoadmapItem): boolean {
  return i.locked
}

/** A locked in_progress item with no queue slot: active work outside the queue. */
export function isHead(i: RoadmapItem): boolean {
  return isRoadmapLocked(i) && i.status === 'in_progress' && i.queue === null
}

/**
 * Single source of truth for breaking a tie between two roadmap items: byte
 * compare on id, matching the broker's `ORDER BY queue, id` (SQLite BINARY
 * collation), NOT `localeCompare` (locale-aware, diverges from BINARY the
 * moment an id leaves lowercase hex). Every site that orders the queue --
 * here, dispatch.ts, and any renderer call site -- must import this instead
 * of re-deriving its own tiebreak: three independent copies is how the
 * queue order silently drifted across the broker, main and renderer before
 * this was consolidated (roadmap card 42edc88b phase 0).
 */
export function compareById(a: RoadmapItem, b: RoadmapItem): number {
  return a.id < b.id ? -1 : 1
}

/**
 * The dispatch queue only (no locked heads), ordered by queue position then
 * compareById. Single source of truth for "the current queue order": any
 * site that needs to read or rebuild the queue id array must call this,
 * not re-filter/re-sort `items` locally -- two independent derivations of
 * the same order is the bug class this closes (phase 0 of 42edc88b), not
 * merely a missing tiebreak. The comparator is what guarantees a stable
 * result on a tie; nothing here assumes queue positions are unique.
 */
export function queuedItems(items: RoadmapItem[]): RoadmapItem[] {
  return items
    .filter((i) => i.queue !== null && i.status !== 'done' && i.status !== 'archived')
    .sort((a, b) => a.queue! - b.queue! || compareById(a, b))
}

/**
 * Wave grouping of an ALREADY-ORDERED queued list (see queuedItems): a run of
 * consecutive items sharing the same non-null `queue` value is one wave.
 * Single source of truth for "the wave grouping a WRITE must preserve" --
 * mirrors queuedItems' earlier role for flat order (phase 0 of 42edc88b).
 * roadmap:reorder requires a `waves` argument built from this (or an
 * equivalent grouping): the broker rejects `ids` sent without one. Deriving
 * the grouping approximately is the dangerous case, not omitting it -- an
 * all-singleton grouping is accepted and destroys every tie the lane holds.
 */
export function wavesOf(ordered: RoadmapItem[]): string[][] {
  const waves: string[][] = []
  let prevQueue: number | null | undefined
  for (const item of ordered) {
    if (waves.length > 0 && item.queue !== null && item.queue === prevQueue) {
      waves[waves.length - 1]!.push(item.id)
    } else {
      waves.push([item.id])
    }
    prevQueue = item.queue
  }
  return waves
}

/** The id of the unnamed queue; the root core names it DEFAULT_ROADMAP_LOT_ID. */
export const WF_DEFAULT_LOT_ID = 'default'

/** The lane a card is shown and queued in: its lot's, and the default one for a card in no lot. */
export function laneLotOf(i: RoadmapItem): string {
  return i.lot_id ?? WF_DEFAULT_LOT_ID
}

/**
 * The cards as one named lot's queue reads them: the broker serves its ranks and
 * tokens with the lot's state alone, so every other card is unqueued.
 */
export function overlayLotQueue(items: RoadmapItem[], queue: readonly RoadmapLotQueuedCard[]): RoadmapItem[] {
  const ranked = new Map(queue.map((q) => [q.card_id, q]))
  return items.map((item) => {
    const entry = ranked.get(item.id)
    if (!entry) return { ...item, queue: null }
    const { queue: rank, content_rev, dispatch_state_tag } = entry
    return { ...item, queue: rank, content_rev, dispatch_state_tag }
  })
}

/**
 * Items one lot's lane displays: its queue plus its locked in_progress heads
 * (what the team is actively working on). Order = execution order: locked heads
 * first (oldest lock first), then the queue by position.
 */
export function laneItems(items: RoadmapItem[], lotId: string = WF_DEFAULT_LOT_ID): RoadmapItem[] {
  const members = items.filter((i) => laneLotOf(i) === lotId)
  const heads = members.filter(isHead).sort((a, b) => {
    const la = a.locked_at ?? ''
    const lb = b.locked_at ?? ''
    return la !== lb ? (la < lb ? -1 : 1) : compareById(a, b)
  })
  return [...heads, ...queuedItems(members)]
}

export function doneElsewhereOffLane(
  done: readonly RoadmapLotDoneElsewhere[],
  lane: readonly RoadmapItem[],
  sends: readonly RoadmapLotOpenSend[]
): RoadmapLotDoneElsewhere[] {
  const mentioned = new Set([...lane.map((i) => i.id), ...sends.map((s) => s.card_id)])
  return done.filter((c) => !mentioned.has(c.card_id))
}

export interface LanePos {
  x: number
  y: number
  /** 0-based execution rank (locked heads included). */
  rank: number
  /** Horizontal column: the WAVE index (see layoutLane). */
  col: number
  /** Vertical slot inside the column (0 = top): wave members stack. */
  row: number
}

/**
 * The column is the wave index, ranked densely over the queue values actually
 * present rather than the raw value itself -- queue numbers are not guaranteed
 * contiguous, so indexing by raw value would draw empty columns for the gaps.
 * Locked in_progress heads all share column 0 instead of one column each: heads
 * are the one place with actual observed concurrency, not scheduling intent,
 * and laying them left to right would draw real parallelism as sequential.
 */
export function layoutLane(ordered: RoadmapItem[]): Map<string, LanePos> {
  const pos = new Map<string, LanePos>()
  const rankOf = new Map(ordered.map((i, r) => [i.id, r]))

  const heads = ordered.filter(isHead)
  heads.forEach((item, row) => {
    pos.set(item.id, { x: 0, y: row * WF_PITCH_Y, rank: rankOf.get(item.id)!, col: 0, row })
  })

  const queued = ordered.filter((i) => !isHead(i))
  const distinctQueues = [...new Set(queued.map((i) => i.queue))].sort((a, b) => a! - b!)
  const colOffset = heads.length > 0 ? 1 : 0
  const queueCol = new Map(distinctQueues.map((q, i) => [q, i + colOffset]))
  const rows = new Map<number, number>() // per-column stack cursor
  queued.forEach((item) => {
    const col = queueCol.get(item.queue)!
    const row = rows.get(col) ?? 0
    rows.set(col, row + 1)
    pos.set(item.id, {
      x: col * WF_PITCH_X,
      y: row * WF_PITCH_Y,
      rank: rankOf.get(item.id)!,
      col,
      row
    })
  })

  return pos
}

/**
 * Dependencies `dragId` should adopt to become a parallel sibling of
 * `targetId` (the stack-below/above drop gesture): a sanitized copy of the
 * target's depends_on (self and cycle-inducing ids removed). Returns null
 * when the gesture cannot express parallelism -- the target has no usable
 * dependency to share (draw links, or drag the other card instead).
 */
export function siblingDeps(
  items: RoadmapItem[],
  dragId: string,
  targetId: string
): string[] | null {
  const target = items.find((i) => i.id === targetId)
  if (!target || dragId === targetId) return null
  const deps = target.depends_on.filter(
    (d) => d !== dragId && !dependsWouldCycle(items, dragId, d)
  )
  return deps.length > 0 ? deps : null
}

export interface LaneEdge {
  /** The dependency (upstream, must be done first). */
  from: string
  /** The dependent (downstream). */
  to: string
  /** True when the queue schedules the dependent BEFORE its dependency. */
  violated: boolean
}

/** depends_on links between displayed items, flagged when the order breaks them. */
export function laneEdges(ordered: RoadmapItem[]): LaneEdge[] {
  const rank = new Map(ordered.map((i, r) => [i.id, r]))
  const edges: LaneEdge[] = []
  for (const item of ordered) {
    for (const dep of item.depends_on) {
      const depRank = rank.get(dep)
      if (depRank === undefined) continue
      edges.push({ from: dep, to: item.id, violated: depRank > rank.get(item.id)! })
    }
  }
  return edges
}

const DEPENDENCY_PREFIX = /^[0-9a-f]{8}[0-9a-f-]*$/

/**
 * The item a depends_on entry names: the item with that exact id, else the
 * only one equal to it ignoring case, else the only item whose id it prefixes
 * (8+ hex characters, the id8 agents copy from roadmap_list), the entry
 * case-folded. Null when nothing or several items match. Same rule as the
 * broker's matchDependency.
 */
export function resolveDependency(items: RoadmapItem[], dep: string): RoadmapItem | null {
  const exact = items.find((i) => i.id === dep)
  if (exact) return exact
  const prefix = dep.toLowerCase()
  const folded = items.filter((i) => i.id.toLowerCase() === prefix)
  if (folded.length === 1) return folded[0]!
  if (!DEPENDENCY_PREFIX.test(prefix)) return null
  const matches = items.filter((i) => i.id.startsWith(prefix))
  return matches.length === 1 ? matches[0]! : null
}

export interface UnmetDeps {
  /** Resolved dependencies the lane does not show and that are not done. */
  unmet: RoadmapItem[]
  /** depends_on entries that match no item, or several (the dispatcher holds the card). */
  unknown: string[]
}

/**
 * Dependencies of a displayed item that the lane does NOT show and that are
 * not done: the item is scheduled while its prerequisite is neither finished
 * nor planned before it (an archived dependency is flagged too -- it will
 * never complete). An entry resolving to no single item is reported apart.
 */
export function unmetDeps(
  item: RoadmapItem,
  all: RoadmapItem[],
  shownIds: Set<string>
): UnmetDeps {
  const unmet: RoadmapItem[] = []
  const unknown: string[] = []
  for (const dep of item.depends_on) {
    const d = resolveDependency(all, dep)
    if (!d) unknown.push(dep)
    else if (!shownIds.has(d.id) && d.status !== 'done') unmet.push(d)
  }
  return { unmet, unknown }
}

/** Does `fromId` transitively depend on `toId` (walking depends_on)? */
function reachesDep(items: RoadmapItem[], fromId: string, toId: string): boolean {
  const byId = new Map(items.map((i) => [i.id, i]))
  const seen = new Set<string>()
  const queue = [fromId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (seen.has(cur)) continue
    seen.add(cur)
    if (cur === toId) return true
    const item = byId.get(cur)
    if (item) queue.push(...item.depends_on)
  }
  return false
}

/**
 * Would making `childId` depend on `parentId` create a cycle? True when the
 * candidate parent already (transitively) depends on the child. Mirrors
 * graph.ts wouldCreateCycle but walks depends_on arrays.
 */
export function dependsWouldCycle(
  items: RoadmapItem[],
  childId: string,
  parentId: string
): boolean {
  return childId === parentId || reachesDep(items, parentId, childId)
}

/**
 * Are two items ordered by a dependency path (either direction)? Related
 * items cannot be parallel siblings: the stack gesture must not offer them,
 * the card slides sideways instead.
 */
export function dependsRelated(items: RoadmapItem[], aId: string, bId: string): boolean {
  return reachesDep(items, aId, bId) || reachesDep(items, bId, aId)
}

/**
 * Transitive dependency closure to enqueue alongside `id`: walks `id`'s
 * depends_on graph and returns, in dependency-first (topological) order, the
 * ids that must join the queue with it. Filters out items already settled
 * (done/archived), already queued, locked in_progress heads (active work
 * outside the queue -- see isHead), another lot's cards (walked through, never
 * taken), and dangling ids (referenced in depends_on but absent from `items`).
 * `id` itself is never included: the caller splices this result immediately
 * before `id`'s own slot.
 */
export function enqueueClosure(items: RoadmapItem[], id: string, lotId: string = WF_DEFAULT_LOT_ID): string[] {
  const byId = new Map(items.map((i) => [i.id, i]))
  const visited = new Set<string>()
  const order: string[] = []

  function visit(curId: string): void {
    if (visited.has(curId)) return
    visited.add(curId)
    const cur = byId.get(curId)
    if (!cur) return // dangling: referenced in depends_on, absent from items
    // Deliberate: recursion does NOT stop at a done/archived node. If a done
    // item still has an unfinished dependency (a possible but inconsistent
    // state -- it should not have been marked done), the closure leans
    // toward including that unfinished dependency rather than trusting the
    // done flag to mean "and everything under it is settled too". Safe bias:
    // over-include a settled-looking branch rather than silently skip real
    // unfinished work. See enqueueClosure test "a done item with an
    // unfinished nested dependency still enqueues that dependency".
    for (const depId of cur.depends_on) visit(depId)
    if (curId === id) return // the dropped/queued item itself: caller places it
    if (cur.status === 'done' || cur.status === 'archived') return
    if (cur.queue !== null) return // already queued: nothing to do
    if (isHead(cur)) return // locked in_progress head: active work, not queueable
    if (laneLotOf(cur) !== lotId) return
    order.push(curId)
  }

  visit(id)
  return order
}

/**
 * Only checks direct depends_on links, never a transitive closure: a real
 * violation two hops away is not reported here. Treat this as a known limit,
 * not a guarantee that any two co-located cards are conflict-free.
 * When join is true, any other member of the landed wave directly linked to
 * drag is also a conflict, independent of before/after order.
 */
export function slotConflicts(
  ordered: RoadmapItem[],
  drag: RoadmapItem,
  slot: number,
  join = false
): string[] {
  const without = ordered.filter((i) => i.id !== drag.id)
  const rank = ordered.findIndex((i) => i.id === drag.id)
  const adj = rank >= 0 && slot > rank ? slot - 1 : slot
  const idx = Math.min(without.length, Math.max(0, adj))
  const out: string[] = []
  without.forEach((i, j) => {
    if (drag.depends_on.includes(i.id) && j >= idx) out.push(i.id)
    if (i.depends_on.includes(drag.id) && j < idx) out.push(i.id)
  })
  if (join) {
    const anchor = without[idx] ?? without[idx - 1]
    if (anchor && !isHead(anchor)) {
      for (const i of without) {
        if (isHead(i) || i.queue !== anchor.queue || out.includes(i.id)) continue
        if (drag.depends_on.includes(i.id) || i.depends_on.includes(drag.id)) out.push(i.id)
      }
    }
  }
  return out
}

export interface SlotHit {
  /** Insertion index in the full lane order (see insertSlotAt). */
  index: number
  /**
   * True when `worldX` falls inside an existing (non-head) column's
   * WF_NODE_W-wide band: the drop TIES `drag` into that wave, rather than
   * starting a new one-item wave in the gap between two columns.
   */
  join: boolean
}

/**
 * Insertion slot (index in the full lane order) for a drop at world-space
 * `worldX`: the number of displayed cards whose column lies left of the drop.
 * With the wave layout several cards share a column, so a cut between two
 * columns inserts after every card of the columns left of it. `join` is
 * derived purely from `worldX` against the already-laid-out column x
 * positions in `pos` (never from queue equality directly), since that is
 * what the caret/hover math in the renderer actually has at hand; the heads
 * column never counts toward `join` (see layoutLane and slotConflicts).
 */
export function insertSlotAt(
  ordered: RoadmapItem[],
  pos: Map<string, LanePos>,
  worldX: number
): SlotHit {
  const index = ordered.filter((i) => pos.get(i.id)!.x + WF_NODE_W / 2 < worldX).length
  return { index, join: joinAnchorAt(ordered, pos, worldX) !== null }
}

/**
 * The id of a queued (non-head) item whose WAVE `worldX` lands inside (see
 * SlotHit.join) -- or null when the drop is in a gap between waves. All
 * members of a wave share layoutLane's x, so the FIRST match identifies the
 * wave: any of its members works as the key to look it up in a wavesOf(...)
 * grouping (card 42edc88b phase 2, commitDrop's join wiring).
 */
export function joinAnchorAt(
  ordered: RoadmapItem[],
  pos: Map<string, LanePos>,
  worldX: number
): string | null {
  for (const item of ordered) {
    if (isHead(item)) continue
    const x = pos.get(item.id)!.x
    if (Math.abs(x + WF_NODE_W / 2 - worldX) < WF_NODE_W / 2) return item.id
  }
  return null
}

/** World X of the insertion caret for a cut at `worldX` (between columns). */
export function caretXAt(
  ordered: RoadmapItem[],
  pos: Map<string, LanePos>,
  worldX: number
): number {
  const xs = [...new Set(ordered.map((i) => pos.get(i.id)!.x))].sort((a, b) => a - b)
  if (xs.length === 0) return 0
  const left = xs.filter((x) => x + WF_NODE_W / 2 < worldX)
  const right = xs.filter((x) => x + WF_NODE_W / 2 >= worldX)
  const leftEdge = left.length > 0 ? left[left.length - 1]! + WF_NODE_W : right[0]! - WF_PITCH_X + WF_NODE_W
  const rightEdge = right.length > 0 ? right[0]! : leftEdge + (WF_PITCH_X - WF_NODE_W)
  return (leftEdge + rightEdge) / 2 - 1.5
}

export interface StackHit {
  /** The card the drop stacks against (nearest in the hovered column). */
  targetId: string
  /** World coords of the ghost slot shown above/below the target. */
  x: number
  y: number
}

/**
 * Stack-drop detection: a drop inside a column's horizontal band but clearly
 * above/below a card reads as "make it a parallel sibling of that card"
 * (grid-assisted placement). A drop ON a card (or outside any column band)
 * returns null and stays an insertion.
 */
export function stackTargetAt(
  ordered: RoadmapItem[],
  pos: Map<string, LanePos>,
  worldX: number,
  worldY: number,
  excludeId?: string
): StackHit | null {
  const band = ordered.filter(
    (i) =>
      i.id !== excludeId &&
      Math.abs(pos.get(i.id)!.x + WF_NODE_W / 2 - worldX) < WF_PITCH_X / 2
  )
  if (band.length === 0) return null
  let best = band[0]!
  let bestDist = Infinity
  for (const i of band) {
    const d = Math.abs(pos.get(i.id)!.y + WF_NODE_H / 2 - worldY)
    if (d < bestDist) {
      bestDist = d
      best = i
    }
  }
  const p = pos.get(best.id)!
  const cy = p.y + WF_NODE_H / 2
  if (Math.abs(worldY - cy) < WF_NODE_H * 0.6) return null
  return {
    targetId: best.id,
    x: p.x,
    y: worldY < cy ? p.y - WF_PITCH_Y : p.y + WF_PITCH_Y
  }
}

/**
 * New queue id list after dropping `id` at `index` (an index in the list
 * WITHOUT `id`, i.e. the caret slot shown to the operator). Returns a new
 * array; `id` is removed first when it was already queued.
 */
export function insertAt(ids: string[], id: string, index: number): string[] {
  const next = ids.filter((x) => x !== id)
  next.splice(Math.min(next.length, Math.max(0, index)), 0, id)
  return next
}

/**
 * Splices each id in as its own singleton wave, never merged into a neighboring
 * wave: a newly-queued item has no existing tie to join, so it starts alone.
 * Splicing into the middle of an existing wave breaks it into two
 * independently-tied runs either side of the insertion -- unavoidable given a
 * flat insertion index.
 */
export function insertSoloWaves(waves: string[][], at: number, ids: string[]): string[][] {
  if (ids.length === 0) return waves
  const solo = ids.map((id) => [id])
  let count = 0
  for (let i = 0; i < waves.length; i++) {
    const wave = waves[i]!
    if (count + wave.length > at) {
      const cut = at - count
      const before = wave.slice(0, cut)
      const after = wave.slice(cut)
      const spliced = [
        ...(before.length > 0 ? [before] : []),
        ...solo,
        ...(after.length > 0 ? [after] : [])
      ]
      return [...waves.slice(0, i), ...spliced, ...waves.slice(i + 1)]
    }
    count += wave.length
  }
  return [...waves, ...solo]
}

// Every reorder commit must be computed against the whole unfiltered queue,
// never the filtered board the UI hands the layouts -- a reorder built from the
// filtered board would silently drop every hidden item out of the queue the
// moment it committed.
// QueueSourceImpl is a class with a private field, not a plain interface:
// TypeScript only treats a value as assignable to a class type with a private
// member when it is nominally that class, so a fresh object literal, however
// many properties it copies, never satisfies QueueSource by structural typing
// alone.
// queueSourceOf stays the public constructor function; a bare `as QueueSource`
// type assertion still bypasses this and is caught by name in the discipline
// sweep instead.
class QueueSourceImpl {
  private readonly brand = true
  private constructor(
    readonly all: RoadmapItem[],
    /** The lot whose queue `all` carries the ranks of. */
    readonly lotId: string
  ) {}
  static mint(unfiltered: RoadmapItem[], lotId: string): QueueSourceImpl {
    return new QueueSourceImpl(unfiltered, lotId)
  }
  /** Runtime companion to the compile-time brand: actually reads `brand`, so
   * TS's noUnusedLocals does not flag a private field that exists only for
   * nominal typing. Also a genuine, if so-far-unused, escape hatch for a
   * caller that receives a `QueueSource` through an `unknown`/IPC boundary
   * and needs to check it at runtime rather than merely assert the type. */
  static isQueueSource(v: unknown): v is QueueSourceImpl {
    return v instanceof QueueSourceImpl && v.brand === true
  }
}

export type QueueSource = QueueSourceImpl

/** The one place a QueueSource may be minted: call with the UNFILTERED list. */
export function queueSourceOf(unfiltered: RoadmapItem[]): QueueSource {
  return QueueSourceImpl.mint(unfiltered, WF_DEFAULT_LOT_ID)
}

/** The same unfiltered cards read as a named lot's queue, `ranked` being its state's queue. */
export function lotQueueSource(src: QueueSource, lotId: string, ranked: readonly RoadmapLotQueuedCard[]): QueueSource {
  return QueueSourceImpl.mint(overlayLotQueue(src.all, ranked), lotId)
}

export interface ReorderPayload {
  ids: string[]
  waves: string[][]
}

/**
 * Append `id` to the end of the queue, pulling its unmet, unqueued
 * dependency closure along with it (dependency-first, right before it) in
 * the same commit -- mirrors RoadmapView.queueItem / RoadmapList.queueItem,
 * both of which funnelled this same enqueueClosure composition by hand.
 */
export function buildAppendToQueue(src: QueueSource, id: string): ReorderPayload {
  const queued = queuedItems(src.all).filter((i) => i.id !== id)
  const queuedIds = queued.map((i) => i.id)
  const closure = enqueueClosure(src.all, id, src.lotId)
  const ids = [...queuedIds, ...closure, id]
  const waves = insertSoloWaves(wavesOf(queued), queuedIds.length, [...closure, id])
  return { ids, waves }
}

/**
 * Insert `id` at queue-flat index `at` (an index into the QUEUE order, not
 * the full lane) -- mirrors RoadmapView.save's lane-born-draft placement.
 * No dependency closure: the caller decides whether `id`'s deps need to ride
 * along (save() never has -- a brand-new draft's depends_on are set by the
 * upsert that created it, not by this placement step).
 */
export function buildInsertIntoQueue(src: QueueSource, id: string, at: number): ReorderPayload {
  const queued = queuedItems(src.all)
  const queuedIds = queued.map((i) => i.id)
  const ids = insertAt(queuedIds, id, at)
  const waves = insertSoloWaves(wavesOf(queued), ids.indexOf(id), [id])
  return { ids, waves }
}

/** Same wave grouping, ignoring the order of ids inside a wave (the broker persists only `queue`). */
export function sameWaveMembership(a: string[][], b: string[][]): boolean {
  const canon = (waves: string[][]): string => JSON.stringify(waves.map((w) => [...w].sort()))
  return canon(a) === canon(b)
}

/**
 * Puts dragId at the end of the target's wave: it leaves its previous wave
 * (one left empty disappears) and every other wave is untouched. A directive
 * card must stay alone in its wave (broker rule), so when dragId or the target
 * is one, or the target is not queued, dragId takes a solo wave right after the
 * target's wave (queue end when the target is not queued). The unmet unqueued
 * dependencies of dragId (computed from `dependsOn` when the caller is about to
 * rewrite them) are queued as solo waves, dependency-first, right before the
 * wave dragId lands in. Dependency adoption is the caller's job via
 * roadmapUpsert; this only computes the placement.
 */
export function buildStackIntoQueue(
  src: QueueSource,
  dragId: string,
  targetId: string,
  dependsOn?: string[]
): ReorderPayload {
  const rest = queuedItems(src.all).filter((i) => i.id !== dragId)
  const baseWaves = wavesOf(rest)
  const targetWave = baseWaves.findIndex((w) => w.includes(targetId))
  const isDirective = (id: string): boolean => src.all.find((i) => i.id === id)?.kind === 'directive'
  const items = dependsOn ? src.all.map((i) => (i.id === dragId ? { ...i, depends_on: dependsOn } : i)) : src.all
  const closure = enqueueClosure(items, dragId, src.lotId).map((id) => [id])
  const joins = targetWave >= 0 && !isDirective(dragId) && !isDirective(targetId)
  const waves = joins
    ? [
        ...baseWaves.slice(0, targetWave),
        ...closure,
        [...baseWaves[targetWave]!, dragId],
        ...baseWaves.slice(targetWave + 1)
      ]
    : targetWave < 0
      ? [...baseWaves, ...closure, [dragId]]
      : [...baseWaves.slice(0, targetWave + 1), ...closure, [dragId], ...baseWaves.slice(targetWave + 1)]
  return { ids: waves.flat(), waves }
}
