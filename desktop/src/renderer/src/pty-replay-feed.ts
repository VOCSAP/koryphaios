// Joins a tile's replayed output to its live stream in a companion viewer.
import { REPLAY_BUSY } from '../../shared/companion'
import type { PtyDataEvent, PtyReplayPage } from '../../shared/types'

export interface ReplayTerminal {
  write(data: string, done?: () => void): void
  resize(cols: number, rows: number): void
  reset(): void
}

export interface ReplayFeedDeps {
  term: ReplayTerminal
  fetch(afterSeq: number, skip: number): Promise<PtyReplayPage | null>
  /** The terminal was left at a recorded geometry: after a replay, and when live output changes it. */
  onSettled(): void
  reportError(message: string): void
  /** Replaces the timer between two asks the host refused as busy. */
  wait?(ms: number): Promise<void>
}

export interface ReplayFeed {
  live(e: PtyDataEvent): void
  /** Writes what the viewer misses; live output received meanwhile follows it. */
  catchUp(): void
  /** Stop following and asking until the next catchUp. */
  suspend(): void
  dispose(): void
  /** True while recorded output is being written, not while waiting for its turn. */
  readonly replaying: boolean
}

// The delay doubles at each refusal: under eight seconds in all, then the replay is reported as failed.
const BUSY_RETRIES = 5
const BUSY_DELAY_MS = 250

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// One replay at a time across tiles: a viewer showing many must not fetch them all at once.
let turn: Promise<void> = Promise.resolve()

export function createReplayFeed(deps: ReplayFeedDeps): ReplayFeed {
  let state: 'idle' | 'replaying' | 'live' = 'idle'
  let last = 0
  let skip = 0
  let queue: PtyDataEvent[] = []
  let again = false
  let failing = false
  let running = false
  let suspended = false
  let disposed = false
  // A disposed terminal never calls back its pending write.
  let release: (() => void) | null = null
  let geometry: { cols: number; rows: number } | null = null

  /** Resizes the terminal to the geometry an output was produced at; true when it changed. */
  const follow = (e: PtyDataEvent): boolean => {
    if (e.cols === undefined || e.rows === undefined) return false
    if (geometry?.cols === e.cols && geometry.rows === e.rows) return false
    geometry = { cols: e.cols, rows: e.rows }
    deps.term.resize(e.cols, e.rows)
    return true
  }

  const written = (data: string): Promise<void> =>
    new Promise((resolve) => {
      release = resolve
      deps.term.write(data, resolve)
    })

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve, reject) => {
      release = resolve
      ;(deps.wait ?? sleep)(ms).then(resolve, reject)
    })

  const writeQueued = (): void => {
    for (const e of queue) {
      const seq = e.seq!
      if (seq <= last) continue
      if (seq !== last + 1) {
        again = true
        break
      }
      follow(e)
      deps.term.write(e.data)
      last = seq
    }
    queue = queue.filter((e) => e.seq! > last)
  }

  const ask = async (): Promise<PtyReplayPage | null> => {
    for (let refusals = 0; ; refusals++) {
      try {
        return await deps.fetch(last, skip)
      } catch (err) {
        if (messageOf(err) !== REPLAY_BUSY || refusals >= BUSY_RETRIES) throw err
        await pause(BUSY_DELAY_MS * 2 ** refusals)
        if (disposed || suspended) return null
      }
    }
  }

  const pull = async (): Promise<void> => {
    await written('')
    do {
      again = false
      let more = true
      while (more && !disposed && !suspended) {
        const page = await ask()
        if (disposed || !page) return
        if (page.truncated) deps.term.reset()
        for (const segment of page.segments) {
          if (disposed) return
          deps.term.resize(segment.cols, segment.rows)
          geometry = { cols: segment.cols, rows: segment.rows }
          await written(segment.data)
        }
        last = page.lastSeq
        skip = page.skip
        more = page.more
      }
      // An interrupted pull may hold half of a queued output: the queue is fetched again instead.
      if (!disposed && !suspended) writeQueued()
    } while (again && !disposed && !suspended)
  }

  const replay = (): void => {
    state = 'replaying'
    turn = turn
      .then(async () => {
        if (disposed) return
        running = true
        try {
          await pull()
          failing = false
        } catch (err) {
          if (!failing) deps.reportError(`terminal history replay failed: ${messageOf(err)}`)
          failing = true
        } finally {
          // After a failure the next live event leaves a gap, which asks again.
          queue = []
          state = suspended ? 'idle' : 'live'
          running = false
        }
        if (!disposed) deps.onSettled()
      })
      // The next viewer waits on this chain: it must not stay rejected.
      .catch((err: unknown) => deps.reportError(`terminal history replay did not settle: ${messageOf(err)}`))
  }

  return {
    live(e) {
      if (e.seq === undefined) deps.term.write(e.data)
      else if (state === 'replaying') queue.push(e)
      else if (state === 'live' && e.seq === last + 1) {
        if (follow(e)) deps.onSettled()
        deps.term.write(e.data)
        last = e.seq
      } else if (state === 'live' && e.seq > last) {
        queue.push(e)
        replay()
      }
    },
    catchUp() {
      suspended = false
      if (state === 'replaying') again = true
      else replay()
    },
    suspend() {
      suspended = true
      if (state === 'live') state = 'idle'
    },
    dispose() {
      disposed = true
      release?.()
    },
    get replaying() {
      return running
    }
  }
}
