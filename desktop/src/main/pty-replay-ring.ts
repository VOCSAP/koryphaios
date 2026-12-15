// Recent PTY output of each tile, kept for a companion viewer that attaches late.
import type { PtyDataEvent, PtyReplayPage } from '../shared/types'

export const PTY_REPLAY_MAX_BYTES = 4 * 1024 * 1024
// A line feed stands for a scrollback line; the value is the Deck terminal's scrollback.
export const PTY_REPLAY_MAX_LINES = 8000
// Over all tiles: a crashed one keeps its record while the spawn cap ignores it.
export const PTY_REPLAY_MAX_TOTAL_BYTES = 32 * 1024 * 1024
// A page must stay far under the companion backpressure cap, past which live output frames are dropped.
export const PTY_REPLAY_PAGE_BYTES = 256 * 1024

// Erase scrollback and full reset: a replay must not show what the operator cleared.
const CLEARING_SEQUENCES = ['\x1b[3J', '\x1bc']
const CLEARING_TAIL = Math.max(...CLEARING_SEQUENCES.map((s) => s.length)) - 1

interface Chunk {
  seq: number
  /** Rank across all tiles. */
  order: number
  data: Buffer
  cols: number
  rows: number
  lines: number
}

interface Tile {
  /** Live from `head` on; the slots before it are released. */
  chunks: (Chunk | null)[]
  head: number
  bytes: number
  lines: number
  seq: number
  /** Last characters seen, to catch a clearing sequence cut between two chunks. */
  tail: string
  exited: boolean
}

interface Bounds {
  maxBytes: number
  maxLines: number
  maxTotalBytes: number
  pageBytes: number
}

/** The largest cut at or under `limit` that splits no UTF-8 character. */
function characterBoundary(data: Buffer, limit: number): number {
  let cut = limit
  while ((data[cut]! & 0xc0) === 0x80) cut--
  return cut
}

export class PtyReplayRing {
  private readonly tiles = new Map<string, Tile>()
  private bytes = 0
  private order = 0

  constructor(
    private readonly sizeOf: (id: string) => { cols: number; rows: number } | null,
    private readonly bounds: Bounds = {
      maxBytes: PTY_REPLAY_MAX_BYTES,
      maxLines: PTY_REPLAY_MAX_LINES,
      maxTotalBytes: PTY_REPLAY_MAX_TOTAL_BYTES,
      pageBytes: PTY_REPLAY_PAGE_BYTES
    }
  ) {}

  /** A new terminal life: forgets the output, keeps numbering so a viewer never sees a seq twice. */
  open(id: string): void {
    const previous = this.tiles.get(id)
    if (previous) this.empty(previous)
    this.tiles.set(id, { chunks: [], head: 0, bytes: 0, lines: 0, seq: previous?.seq ?? 0, tail: '', exited: false })
  }

  /** The process ended: this record is the first to give way under the total bound. */
  exited(id: string): void {
    const tile = this.tiles.get(id)
    if (tile) tile.exited = true
  }

  /** Numbers and records one output event; a terminal never opened is left alone. */
  stamp(e: PtyDataEvent): void {
    const tile = this.tiles.get(e.id)
    const size = tile && this.sizeOf(e.id)
    if (!tile || !size) return
    e.seq = ++tile.seq
    e.cols = size.cols
    e.rows = size.rows
    const data = this.afterLastClear(tile, e.data)
    let lines = 0
    for (let i = data.indexOf('\n'); i !== -1; i = data.indexOf('\n', i + 1)) lines++
    const chunk = { seq: e.seq, order: ++this.order, data: Buffer.from(data, 'utf8'), cols: size.cols, rows: size.rows, lines }
    tile.chunks.push(chunk)
    tile.bytes += chunk.data.length
    this.bytes += chunk.data.length
    tile.lines += lines
    while (tile.bytes > this.bounds.maxBytes || tile.lines > this.bounds.maxLines) this.evict(tile)
    while (this.bytes > this.bounds.maxTotalBytes) this.evict(this.firstToGiveWay())
  }

  private evict(tile: Tile): void {
    const chunk = tile.chunks[tile.head]!
    tile.chunks[tile.head++] = null
    tile.bytes -= chunk.data.length
    this.bytes -= chunk.data.length
    tile.lines -= chunk.lines
    // Compacting only once the released slots outnumber the live ones keeps eviction amortized O(1).
    if (tile.head * 2 >= tile.chunks.length) {
      tile.chunks.splice(0, tile.head)
      tile.head = 0
    }
  }

  /** An exited tile before a running one, then the oldest output. */
  private firstToGiveWay(): Tile {
    let found: Tile | undefined
    for (const tile of this.tiles.values()) {
      if (tile.chunks.length === 0) continue
      if (
        !found ||
        (tile.exited === found.exited ? tile.chunks[tile.head]!.order < found.chunks[found.head]!.order : tile.exited)
      ) {
        found = tile
      }
    }
    return found!
  }

  private empty(tile: Tile): void {
    this.bytes -= tile.bytes
    tile.chunks = []
    tile.head = 0
    tile.bytes = 0
    tile.lines = 0
  }

  private afterLastClear(tile: Tile, data: string): string {
    const joined = tile.tail + data
    tile.tail = joined.slice(-CLEARING_TAIL)
    const at = Math.max(...CLEARING_SEQUENCES.map((s) => joined.lastIndexOf(s)))
    if (at === -1) return data
    this.empty(tile)
    return joined.slice(at)
  }

  /**
   * One page of what follows `afterSeq`, `skip` bytes into the next output when
   * the last page cut it; null for a terminal that keeps no output.
   */
  read(id: string, afterSeq: number, skip: number): PtyReplayPage | null {
    const tile = this.tiles.get(id)
    if (!tile) return null
    const first = tile.chunks[tile.head]?.seq ?? tile.seq + 1
    const runs: { cols: number; rows: number; parts: Buffer[] }[] = []
    let index = tile.head + Math.max(0, afterSeq + 1 - first)
    let lastSeq = Math.max(afterSeq, first - 1)
    let size = 0
    let cutAt = 0
    for (; index < tile.chunks.length; index++) {
      const chunk = tile.chunks[index]!
      const from = chunk.seq === afterSeq + 1 ? skip : 0
      let data = chunk.data.subarray(from)
      if (size + data.length > this.bounds.pageBytes) {
        if (size > 0) break
        data = data.subarray(0, characterBoundary(data, this.bounds.pageBytes))
        cutAt = from + data.length
      }
      size += data.length
      const run = runs.at(-1)
      if (run && run.cols === chunk.cols && run.rows === chunk.rows) run.parts.push(data)
      else runs.push({ cols: chunk.cols, rows: chunk.rows, parts: [data] })
      if (cutAt > 0) break
      lastSeq = chunk.seq
    }
    return {
      segments: runs.map(({ cols, rows, parts }) => ({ cols, rows, data: Buffer.concat(parts).toString('utf8') })),
      lastSeq,
      skip: cutAt,
      truncated: afterSeq + 1 < first,
      more: index < tile.chunks.length
    }
  }

  drop(id: string): void {
    const tile = this.tiles.get(id)
    if (tile) this.empty(tile)
    this.tiles.delete(id)
  }

  clear(): void {
    this.tiles.clear()
    this.bytes = 0
  }
}

/** The `pty:replay` handler: its arguments come from a paired device. */
export function ptyReplayHandler(service: {
  ptyReplay(id: string, afterSeq: number, skip: number): PtyReplayPage | null
}): (event: unknown, id: unknown, afterSeq: unknown, skip: unknown) => PtyReplayPage | null {
  const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  return (_event, id, afterSeq, skip) => {
    if (typeof id !== 'string' || !isCount(afterSeq) || !isCount(skip)) throw new Error('invalid pty:replay arguments')
    return service.ptyReplay(id, afterSeq, skip)
  }
}
