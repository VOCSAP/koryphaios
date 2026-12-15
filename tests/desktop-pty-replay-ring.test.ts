// The per-tile record of PTY output that a companion viewer replays.
import { describe, expect, test } from 'bun:test'
import { PtyReplayRing, ptyReplayHandler } from '../desktop/src/main/pty-replay-ring.ts'
import type { PtyDataEvent, PtyReplayPage } from '../desktop/src/shared/types.ts'

const WIDE = { maxBytes: 1 << 20, maxLines: 1000, maxTotalBytes: 1 << 22, pageBytes: 1 << 16 }

function rig(bounds: Partial<typeof WIDE> = {}) {
  let size = { cols: 80, rows: 24 }
  const ring = new PtyReplayRing(() => size, { ...WIDE, ...bounds })
  ring.open('tile')
  return {
    ring,
    resize: (cols: number, rows: number) => {
      size = { cols, rows }
    },
    push: (data: string, id = 'tile'): PtyDataEvent => {
      const e: PtyDataEvent = { id, data }
      ring.stamp(e)
      return e
    },
    text: (afterSeq = 0, id = 'tile') => textOf(ring.read(id, afterSeq, 0)!)
  }
}

const textOf = (page: PtyReplayPage): string => page.segments.map((s) => s.data).join('')

describe('bounds', () => {
  test('the oldest whole chunks go once the UTF-8 byte count passes the bound', () => {
    const r = rig({ maxBytes: 10 })
    r.push('ééé')
    r.push('abcd')
    expect(r.text()).toBe('éééabcd')
    r.push('x')
    expect(r.text()).toBe('abcdx')
    expect(r.ring.read('tile', 0, 0)!.truncated).toBe(true)
    expect(r.ring.read('tile', 1, 0)!.truncated, 'a viewer holding the evicted chunk joins the record').toBe(false)
  })

  test('the oldest whole chunks go once the line feeds pass the bound', () => {
    const r = rig({ maxLines: 3 })
    r.push('a\nb\n')
    r.push('c\n')
    r.push('d\n')
    expect(r.text()).toBe('c\nd\n')
  })

  test('a chunk larger than the bound is not kept', () => {
    const r = rig({ maxBytes: 4 })
    r.push('ab')
    r.push('cdefgh')
    expect(r.text()).toBe('')
    expect(r.ring.read('tile', 0, 0)).toMatchObject({ lastSeq: 2, truncated: true, more: false })
  })
})

describe('tile life', () => {
  test('a terminal never opened as a tile is neither numbered nor recorded', () => {
    const r = rig()
    const e = r.push('sign-in url', 'utility')
    expect(e.seq).toBeUndefined()
    expect(r.ring.read('utility', 0, 0)).toBeNull()
  })

  test('a recorded output carries the geometry of its terminal, and an unrecorded one carries none', () => {
    const r = rig()
    expect(r.push('a')).toMatchObject({ cols: 80, rows: 24 })
    r.resize(132, 31)
    expect(r.push('b')).toMatchObject({ seq: 2, cols: 132, rows: 31 })
    const unrecorded = r.push('sign-in url', 'utility')
    expect(unrecorded.cols).toBeUndefined()
    expect(unrecorded.rows).toBeUndefined()
  })

  test('a new terminal life empties the record and goes on numbering', () => {
    const r = rig()
    expect(r.push('before').seq).toBe(1)
    r.ring.open('tile')
    expect(r.text()).toBe('')
    expect(r.push('after').seq).toBe(2)
    expect(r.text()).toBe('after')
    expect(r.ring.read('tile', 0, 0)!.truncated).toBe(true)
  })

  test('a dropped tile keeps nothing, and clearing drops them all', () => {
    const r = rig()
    r.ring.open('other')
    r.push('a')
    r.push('b', 'other')
    r.ring.drop('tile')
    expect(r.ring.read('tile', 0, 0)).toBeNull()
    expect(textOf(r.ring.read('other', 0, 0)!)).toBe('b')
    r.ring.clear()
    expect(r.ring.read('other', 0, 0)).toBeNull()
  })
})

describe('clearing sequences', () => {
  for (const [name, sequence] of [['erase scrollback', '\x1b[3J'], ['full reset', '\x1bc']] as const) {
    test(`${name} drops the output recorded before it`, () => {
      const r = rig()
      r.push('secret\n')
      r.push(`tail${sequence}fresh`)
      expect(r.text()).toBe(`${sequence}fresh`)
      expect(r.ring.read('tile', 0, 0)!.truncated).toBe(true)
      expect(r.ring.read('tile', 1, 0)!.truncated).toBe(false)
    })

    test(`${name} cut between two chunks still drops the output recorded before it`, () => {
      const r = rig()
      r.push('secret\n')
      r.push(sequence.slice(0, 1))
      r.push(`${sequence.slice(1)}fresh`)
      expect(r.text()).toBe(`${sequence}fresh`)
    })
  }
})

describe('pages', () => {
  test('successive pages give every chunk once, then nothing', () => {
    const r = rig({ pageBytes: 4 })
    for (const data of ['ab', 'cd', 'ef', 'gh', 'ij']) r.push(data)
    const pages: PtyReplayPage[] = []
    let after = 0
    do {
      pages.push(r.ring.read('tile', after, 0)!)
      after = pages.at(-1)!.lastSeq
    } while (pages.at(-1)!.more)
    expect(pages.map(textOf)).toEqual(['abcd', 'efgh', 'ij'])
    expect(after).toBe(5)
    expect(r.ring.read('tile', 5, 0)).toEqual({ segments: [], lastSeq: 5, skip: 0, truncated: false, more: false })
  })

  test('a segment ends where the terminal geometry changes', () => {
    const r = rig()
    r.push('a')
    r.push('b')
    r.resize(45, 40)
    r.push('c')
    expect(r.ring.read('tile', 0, 0)!.segments).toEqual([
      { cols: 80, rows: 24, data: 'ab' },
      { cols: 45, rows: 40, data: 'c' }
    ])
  })

  test('an output larger than a page is cut between characters, each piece within the bound and at its geometry', () => {
    const r = rig({ pageBytes: 7 })
    r.push('ab')
    r.resize(45, 40)
    r.push('é😀é😀é')
    r.resize(80, 24)
    r.push('z')
    const pages: PtyReplayPage[] = [r.ring.read('tile', 0, 0)!]
    while (pages.at(-1)!.more && pages.length < 8) pages.push(r.ring.read('tile', pages.at(-1)!.lastSeq, pages.at(-1)!.skip)!)
    for (const page of pages) expect(Buffer.byteLength(textOf(page))).toBeLessThanOrEqual(7)
    expect(pages.map((p) => [p.segments.map((s) => `${s.cols}:${s.data}`), p.lastSeq, p.skip])).toEqual([
      [['80:ab'], 1, 0],
      [['45:é😀'], 1, 6],
      [['45:é😀'], 1, 12],
      [['45:é', '80:z'], 3, 0]
    ])
  })

  test('the bytes skipped of an output that is gone are not skipped from its successor', () => {
    const r = rig({ maxBytes: 16, pageBytes: 8 })
    r.push('0123456789ABCDEF')
    const half = r.ring.read('tile', 0, 0)!
    expect([half.lastSeq, half.skip]).toEqual([0, 8])
    r.push('successor')
    const page = r.ring.read('tile', half.lastSeq, half.skip)!
    expect(page.truncated).toBe(true)
    expect(textOf(page)).toBe('successo')
  })
})

describe('the bound over all tiles', () => {
  const two = (maxTotalBytes: number) => {
    const r = rig({ maxTotalBytes })
    r.ring.open('other')
    return r
  }

  test('the oldest output goes first, whichever tile holds it', () => {
    const r = two(10)
    r.push('aaaa')
    r.push('bbbb', 'other')
    r.push('cccc')
    expect([r.text(), r.text(0, 'other')]).toEqual(['cccc', 'bbbb'])
    r.push('dddd')
    expect([r.text(), r.text(0, 'other')]).toEqual(['ccccdddd', ''])
  })

  test('an exited tile gives way before the older output of a running one', () => {
    const r = two(10)
    r.push('aaaa')
    r.push('bbbb', 'other')
    r.ring.exited('other')
    r.push('cccc')
    expect([r.text(), r.text(0, 'other')]).toEqual(['aaaacccc', ''])
  })

  test('a restarted tile gives way like any running one', () => {
    const r = two(10)
    r.ring.exited('other')
    r.ring.open('other')
    r.push('aaaa')
    r.push('bbbb', 'other')
    r.push('cccc')
    expect([r.text(), r.text(0, 'other')]).toEqual(['cccc', 'bbbb'])
  })

  for (const [name, forget] of [
    ['a dropped tile', (r: ReturnType<typeof rig>) => r.ring.drop('other')],
    ['a restart', (r: ReturnType<typeof rig>) => r.ring.open('other')],
    ['an erase', (r: ReturnType<typeof rig>) => void r.push('\x1bc', 'other')],
    [
      'clearing every tile',
      (r: ReturnType<typeof rig>) => {
        r.ring.clear()
        r.ring.open('tile')
      }
    ]
  ] as const) {
    test(`output forgotten by ${name} weighs nothing on the bound`, () => {
      const r = two(12)
      r.push('aaaaaaaa', 'other')
      forget(r)
      r.push('bbbb')
      r.push('cccc')
      expect(r.text()).toBe('bbbbcccc')
    })
  }

  test('a full record moves no more stored outputs than it receives', () => {
    const r = rig({ maxBytes: 100 })
    const splice = Array.prototype.splice
    let moved = 0
    Array.prototype.splice = function (this: unknown[], start: number, count: number, ...items: unknown[]) {
      moved += this.length - start - count
      return splice.call(this, start, count, ...items)
    } as typeof splice
    try {
      for (let i = 0; i < 1000; i++) r.push('x')
    } finally {
      Array.prototype.splice = splice
    }
    expect(r.text()).toHaveLength(100)
    expect(moved, 'the count sees the compaction').toBeGreaterThan(0)
    expect(moved).toBeLessThanOrEqual(1000)
  })
})

test('pty:replay forwards the tile, the rank and the skipped bytes of the request, and refuses anything else', () => {
  const asked: unknown[][] = []
  const handler = ptyReplayHandler({ ptyReplay: (id, afterSeq, skip) => (asked.push([id, afterSeq, skip]), null) })
  expect(handler(null, 'tile-7', 3, 5)).toBeNull()
  for (const [id, after, skip] of [
    [1, 0, 0],
    [undefined, 0, 0],
    ['tile', -1, 0],
    ['tile', 1.5, 0],
    ['tile', Number.NaN, 0],
    ['tile', '0', 0],
    ['tile', 0, -1],
    ['tile', 0, undefined]
  ]) {
    expect(() => handler(null, id, after, skip), `${String(id)} ${String(after)} ${String(skip)}`).toThrow('invalid pty:replay arguments')
  }
  expect(asked).toEqual([['tile-7', 3, 5]])
})
