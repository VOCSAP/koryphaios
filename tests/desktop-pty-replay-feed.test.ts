// The companion viewer's join between a tile's replayed record and its live output.
import { Terminal } from '@xterm/headless'
import { expect, test } from 'bun:test'
import { PtyReplayRing } from '../desktop/src/main/pty-replay-ring.ts'
import { createReplayFeed, type ReplayFeed } from '../desktop/src/renderer/src/pty-replay-feed.ts'
import { REPLAY_BUSY } from '../desktop/src/shared/companion.ts'
import type { PtyDataEvent, PtyReplayPage } from '../desktop/src/shared/types.ts'
import { reachedWithin } from './_bounded-await'

function source(maxBytes = 1 << 20) {
  let size = { cols: 80, rows: 24 }
  const ring = new PtyReplayRing(() => size, { maxBytes, maxLines: 1000, maxTotalBytes: 1 << 22, pageBytes: 8 })
  ring.open('tile')
  return {
    ring,
    resize: (cols: number, rows: number) => {
      size = { cols, rows }
    },
    /** Records output without delivering it, as a dropped frame would. */
    record: (data: string): PtyDataEvent => {
      const e: PtyDataEvent = { id: 'tile', data }
      ring.stamp(e)
      return e
    }
  }
}

interface Hooks {
  beforeRead?: () => void
  afterRead?: () => void
  /** Message of the error this fetch is refused with, if any. */
  fail?: () => string | undefined
  settle?: () => void
  report?: () => void
  wait?: (ms: number) => Promise<void>
}

function viewer(src: ReturnType<typeof source>, options: { hooks?: Hooks; stuckWrites?: boolean } = {}) {
  const ops: string[] = []
  const reports: string[] = []
  const fetches: number[] = []
  const replayingAtWrite: boolean[] = []
  let settles = 0
  let settledWaiters: (() => void)[] = []
  let feed!: ReplayFeed
  feed = createReplayFeed({
    term: {
      write: (data, done) => {
        if (data) {
          ops.push(data)
          replayingAtWrite.push(feed.replaying)
        }
        if (done && !options.stuckWrites) setTimeout(done, 0)
      },
      resize: (cols, rows) => void ops.push(`resize ${cols}x${rows}`),
      reset: () => void ops.push('reset')
    },
    fetch: async (afterSeq, skip): Promise<PtyReplayPage | null> => {
      fetches.push(afterSeq)
      // A feed that never stops asking must turn its test red, not spin the run.
      if (fetches.length > 40) return null
      await Promise.resolve()
      const refusal = options.hooks?.fail?.()
      if (refusal) throw new Error(refusal)
      options.hooks?.beforeRead?.()
      const page = src.ring.read('tile', afterSeq, skip)
      options.hooks?.afterRead?.()
      return page
    },
    onSettled: () => {
      settles++
      for (const done of settledWaiters.splice(0)) done()
      options.hooks?.settle?.()
    },
    reportError: (message) => {
      reports.push(message)
      options.hooks?.report?.()
    },
    wait: options.hooks?.wait
  })
  return {
    feed,
    ops,
    reports,
    fetches,
    replayingAtWrite,
    settles: () => settles,
    text: () => ops.filter((op) => !op.startsWith('resize ') && op !== 'reset').join(''),
    live: (data: string) => feed.live(src.record(data)),
    settled: () =>
      reachedWithin(new Promise<void>((resolve) => settledWaiters.push(resolve)), 'the replay', 1000)
  }
}

test('output produced before and during the fetch is written once, in order', async () => {
  const src = source()
  src.record('A')
  let once = false
  const v = viewer(src, {
    hooks: {
      beforeRead: () => {
        if (!once) v.live('B')
      },
      afterRead: () => {
        if (!once) {
          once = true
          v.live('C')
        }
      }
    }
  })
  v.feed.catchUp()
  await v.settled()
  expect(v.text()).toBe('ABC')
  v.live('D')
  expect(v.text()).toBe('ABCD')
})

test('a lost live frame is fetched again from the last written output', async () => {
  const src = source()
  src.record('A')
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  src.record('B')
  const again = v.settled()
  v.live('C')
  await again
  expect(v.fetches).toEqual([0, 1])
  expect(v.text()).toBe('ABC')
})

test('the terminal is reset when the record no longer joins what it shows', async () => {
  const src = source(4)
  src.record('A')
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  for (const data of ['BB', 'CC', 'DD']) src.record(data)
  v.feed.catchUp()
  await v.settled()
  expect(v.ops).toEqual(['resize 80x24', 'A', 'reset', 'resize 80x24', 'CCDD'])
})

test('each segment is written at its recorded geometry, while queries are held back', async () => {
  const src = source()
  src.record('A')
  src.resize(45, 40)
  src.record('B')
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  expect(v.ops).toEqual(['resize 80x24', 'A', 'resize 45x40', 'B'])
  expect(v.replayingAtWrite).toEqual([true, true])
  expect(v.feed.replaying).toBe(false)
})

test('a tile not yet shown writes nothing until it catches up', async () => {
  const src = source()
  const v = viewer(src)
  v.live('A')
  expect(v.ops).toEqual([])
  expect(v.fetches).toEqual([])
  v.feed.catchUp()
  await v.settled()
  expect(v.text()).toBe('A')
})

test('a suspended viewer stays silent, then takes up from its last output', async () => {
  const src = source()
  src.record('A')
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  v.feed.suspend()
  v.live('B')
  expect(v.text()).toBe('A')
  v.feed.catchUp()
  await v.settled()
  expect(v.fetches).toEqual([0, 1])
  expect(v.text()).toBe('AB')
})

test('a catch up asked during a replay fetches once more', async () => {
  const src = source()
  src.record('A')
  let once = false
  const v = viewer(src, {
    hooks: {
      afterRead: () => {
        if (once) return
        once = true
        src.record('B')
        v.feed.catchUp()
      }
    }
  })
  v.feed.catchUp()
  await v.settled()
  expect(v.text()).toBe('AB')
})

test('a failing fetch is reported once, and the next output retries it', async () => {
  const src = source()
  src.record('A')
  let failures = 2
  const v = viewer(src, { hooks: { fail: () => (failures-- > 0 ? 'host disconnected' : undefined) } })
  v.feed.catchUp()
  await v.settled()
  const second = v.settled()
  v.live('B')
  await second
  expect(v.reports).toEqual(['terminal history replay failed: host disconnected'])
  const third = v.settled()
  v.live('C')
  await third
  expect(v.text()).toBe('ABC')
  expect(v.reports).toHaveLength(1)
})

test('two viewers replay one after the other', async () => {
  const src = source()
  src.record('A')
  const first = viewer(src)
  const second = viewer(src)
  first.feed.catchUp()
  second.feed.catchUp()
  const done = second.settled()
  await Promise.resolve()
  expect(first.feed.replaying).toBe(true)
  expect(second.feed.replaying, 'a viewer waiting its turn still takes input').toBe(false)
  await first.settled()
  expect(second.fetches).toEqual([])
  await done
  expect(second.text()).toBe('A')
})

test('a viewer disposed in the middle of a write does not hold up the next one', async () => {
  const src = source()
  src.record('A')
  const stuck = viewer(src, { stuckWrites: true })
  const next = viewer(src)
  stuck.feed.catchUp()
  next.feed.catchUp()
  const done = next.settled()
  await Promise.resolve()
  stuck.feed.dispose()
  await done
  expect(next.text()).toBe('A')
  expect(stuck.settles()).toBe(0)
})

test('an output cut between pages draws in xterm the screen of an uncut one', async () => {
  const data = '\x1b[31mrouge é😀é\x1b[0m\r\n\x1b[2;10H\x1b[38;5;208mplus loin é\x1b[0m'
  const open = () => new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
  const screen = (term: Terminal) =>
    [0, 1].map((y) => {
      const line = term.buffer.active.getLine(y)!
      return [line.translateToString(true), line.getCell(0)!.getFgColor(), line.getCell(9)!.getFgColor()]
    })
  const whole = open()
  await reachedWithin(new Promise<void>((resolve) => whole.write(data, resolve)), 'the reference write', 1000)

  const src = source()
  src.record(data)
  const replayed = open()
  let asked = 0
  let settled!: () => void
  const done = new Promise<void>((resolve) => (settled = resolve))
  createReplayFeed({
    term: replayed,
    fetch: async (afterSeq, skip) => (++asked > 100 ? null : src.ring.read('tile', afterSeq, skip)),
    onSettled: () => settled(),
    reportError: (message) => {
      throw new Error(message)
    }
  }).catchUp()
  await reachedWithin(done, 'the replay', 1000)
  expect(asked, 'the output spans several pages').toBeGreaterThan(3)
  expect(screen(replayed)).toEqual(screen(whole))
})

test('a refusal as busy is asked again after a growing delay, without a report', async () => {
  const src = source()
  src.record('A')
  let refusals = 2
  const waits: number[] = []
  const v = viewer(src, {
    hooks: { fail: () => (refusals-- > 0 ? REPLAY_BUSY : undefined), wait: async (ms) => void waits.push(ms) }
  })
  v.feed.catchUp()
  await v.settled()
  expect(waits).toEqual([250, 500])
  expect(v.text()).toBe('A')
  expect(v.reports).toEqual([])
})

test('a host that stays busy is given up after a bounded number of asks, and reported', async () => {
  const src = source()
  const waits: number[] = []
  // The refusals end: a feed that retried without bound would otherwise starve every timer.
  let refusals = 20
  const v = viewer(src, {
    hooks: { fail: () => (refusals-- > 0 ? REPLAY_BUSY : undefined), wait: async (ms) => void waits.push(ms) }
  })
  v.feed.catchUp()
  await v.settled()
  expect(waits).toEqual([250, 500, 1000, 2000, 4000])
  expect(v.fetches).toHaveLength(6)
  expect(v.reports).toEqual([`terminal history replay failed: ${REPLAY_BUSY}`])
})

/** A wait the test ends itself. */
function heldWait() {
  let started!: () => void
  const waiting = new Promise<void>((resolve) => (started = resolve))
  let end!: () => void
  return {
    wait: () => (started(), new Promise<void>((resolve) => (end = resolve))),
    started: () => reachedWithin(waiting, 'the busy wait', 1000),
    end: () => end()
  }
}

test('a viewer disposed while it waits for a busy host does not hold up the next one', async () => {
  const src = source()
  src.record('A')
  const held = heldWait()
  const busy = viewer(src, { hooks: { fail: () => REPLAY_BUSY, wait: held.wait } })
  const next = viewer(src)
  busy.feed.catchUp()
  next.feed.catchUp()
  const done = next.settled()
  await held.started()
  busy.feed.dispose()
  await done
  expect(next.text()).toBe('A')
  expect(busy.fetches).toHaveLength(1)
})

test('a viewer suspended while it waits for a busy host asks nothing more', async () => {
  const src = source()
  const held = heldWait()
  const v = viewer(src, { hooks: { fail: () => REPLAY_BUSY, wait: held.wait } })
  v.feed.catchUp()
  const done = v.settled()
  await held.started()
  v.feed.suspend()
  held.end()
  await done
  expect(v.fetches).toHaveLength(1)
  expect(v.reports).toEqual([])
})

test('a viewer suspended before its turn asks nothing', async () => {
  const src = source()
  src.record('A')
  const first = viewer(src)
  const second = viewer(src)
  first.feed.catchUp()
  second.feed.catchUp()
  const done = second.settled()
  second.feed.suspend()
  await done
  expect(second.fetches).toEqual([])
  second.live('B')
  expect(second.ops).toEqual([])
})

test('a viewer suspended during its replay stops following once the replay ends', async () => {
  const src = source()
  src.record('A')
  let reads = 0
  const v = viewer(src, {
    hooks: {
      afterRead: () => {
        if (++reads === 1) v.feed.suspend()
      }
    }
  })
  v.feed.catchUp()
  await v.settled()
  v.live('B')
  expect(v.text()).toBe('A')
  v.feed.catchUp()
  await v.settled()
  expect(v.text()).toBe('AB')
})

test('a viewer suspended half way through an output takes up the rest, and writes none of it twice', async () => {
  const src = source()
  src.record('A')
  let reads = 0
  const v = viewer(src, {
    hooks: {
      beforeRead: () => {
        if (reads === 0) v.live('0123456789ABCDEF')
      },
      afterRead: () => {
        if (++reads === 2) v.feed.suspend()
      }
    }
  })
  v.feed.catchUp()
  await v.settled()
  expect(v.text()).toBe('A01234567')
  expect(v.fetches).toEqual([0, 1])
  v.live('z')
  expect(v.fetches).toHaveLength(2)
  v.feed.catchUp()
  await v.settled()
  expect(v.text()).toBe('A0123456789ABCDEFz')
})

test('a viewer whose settling throws is reported and does not hold up the next one', async () => {
  const src = source()
  src.record('A')
  const first = viewer(src, {
    hooks: {
      settle: () => {
        throw new Error('no size')
      }
    }
  })
  const second = viewer(src)
  first.feed.catchUp()
  second.feed.catchUp()
  await second.settled()
  expect(second.text()).toBe('A')
  expect(first.reports).toEqual(['terminal history replay did not settle: no size'])
})

test('a viewer whose failure cannot be reported is not left replaying', async () => {
  const src = source()
  let reports = 0
  const v = viewer(src, {
    hooks: {
      fail: () => 'host disconnected',
      report: () => {
        if (++reports === 1) throw new Error('sink gone')
      }
    }
  })
  const next = viewer(src)
  v.feed.catchUp()
  next.feed.catchUp()
  await next.settled()
  expect(v.feed.replaying).toBe(false)
  expect(v.reports).toEqual(['terminal history replay failed: host disconnected', 'terminal history replay did not settle: sink gone'])
})

test('live output at a new window size resizes the terminal before it is written, and settles it once', async () => {
  const src = source()
  src.record('A')
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  const settled = v.settles()
  v.live('B')
  expect(v.ops.slice(-1), 'the same geometry is written as it is').toEqual(['B'])
  expect(v.settles()).toBe(settled)
  src.resize(132, 31)
  v.live('C')
  v.live('D')
  expect(v.ops.slice(-3), 'resized, then written').toEqual(['resize 132x31', 'C', 'D'])
  expect(v.settles(), 'the viewer is laid out once for the new size').toBe(settled + 1)
})

test('live output that changes only the height, or only the width, resizes the terminal too', async () => {
  const src = source()
  src.record('A')
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  const settled = v.settles()
  src.resize(80, 31)
  v.live('B')
  expect(v.ops.slice(-2), 'same width, taller').toEqual(['resize 80x31', 'B'])
  src.resize(100, 31)
  v.live('C')
  expect(v.ops.slice(-2), 'same height, wider').toEqual(['resize 100x31', 'C'])
  expect(v.settles()).toBe(settled + 2)
})

test('a viewer with an empty record takes the geometry of its first live output', async () => {
  const src = source()
  src.resize(100, 40)
  const v = viewer(src)
  v.feed.catchUp()
  await v.settled()
  expect(v.ops).toEqual([])
  v.live('first')
  expect(v.ops).toEqual(['resize 100x40', 'first'])
})

test('output queued during a replay is written at the size it was produced at', async () => {
  const src = source()
  src.record('A')
  let once = false
  const v = viewer(src, {
    hooks: {
      afterRead: () => {
        if (once) return
        once = true
        src.resize(120, 30)
        v.live('B')
      }
    }
  })
  v.feed.catchUp()
  await v.settled()
  expect(v.ops).toEqual(['resize 80x24', 'A', 'resize 120x30', 'B'])
  expect(v.text()).toBe('AB')
})
