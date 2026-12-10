// Card aaf4537d lot 3: multi-tile stop broadcast (Pause/Soft/Hard). Pure module,
// no electron/node-pty -- broadcastStop is exercised against a fake StopDeps.

import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  broadcastExit,
  broadcastStop,
  EXIT_COMMAND,
  exitHandler,
  lockTargets,
  MAX_TILE_ID_LENGTH,
  MISSING_JOURNAL_IDS,
  SOFT_STOP_MESSAGE,
  STOP_IDLE_WAIT_MS,
  STOP_MODES,
  stopTouchesLocks,
  toInterruptMode,
  type ExitDeps,
  type ExitService,
  type StopDeps,
  type StopMode,
  type StopOutcome
} from '../desktop/src/main/agent-stop.ts'
import type { SessionRuntime } from '../desktop/src/shared/types'

function tile(over: Partial<SessionRuntime>): SessionRuntime {
  return {
    id: over.id ?? 'tile-x',
    peerId: over.peerId ?? null,
    status: over.status ?? 'running',
    ...over
  } as SessionRuntime
}

function fakeDeps(overrides: Partial<StopDeps> = {}): StopDeps {
  return {
    list: () => [
      tile({ id: 'a', peerId: 'peer-a' }),
      tile({ id: 'b', peerId: 'peer-b' }),
      tile({ id: 'c', peerId: null })
    ],
    // (id, mode) typed explicitly, not left to fewer-params bivariance --
    // card 120148eb made `mode` required on the real StopDeps.interrupt
    // precisely so a caller can't silently drop it; this fake mirrors that
    // strictness instead of loosening it to compile.
    interrupt: (_id: string, _mode) => 'interrupted',
    injectCommand: async () => 'written',
    journal: () => {},
    ...overrides
  }
}

test('STOP_MODES is exactly pause/soft/hard', () => {
  expect(STOP_MODES).toEqual(['pause', 'soft', 'hard'])
})

// ----- toInterruptMode (card 120148eb, mutation review D3+D4): the ONE
// production call site (ipc.ts's `interrupt: (id, mode) => service.
// interrupt(id, toInterruptMode(mode))`) is not exercised by anything in
// this file (StopDeps.interrupt is a fake here) -- this pins the pure
// mapping function itself, real behavior, no double, no Electron. Iterates
// STOP_MODES rather than hand-copying it: a fourth mode added later is
// covered automatically instead of silently narrowing what this test proves.

test('toInterruptMode maps every current StopMode: only "hard" stays ungated, everything else gates', () => {
  for (const mode of STOP_MODES) {
    expect(toInterruptMode(mode)).toBe(mode === 'hard' ? 'hard' : 'pause')
  }
})

test('toInterruptMode fails CLOSED on a value outside the StopMode union (a future/unknown mode maps to the GATED path, not the ungated one)', () => {
  // Simulates a stale renderer build or a fuzzed IPC payload reaching main
  // with a StopMode this union has not been extended to yet -- the pre-fix
  // ternary (`mode === 'pause' ? 'pause' : 'hard'`) would default THIS to
  // 'hard' (ungated, wrong polarity). toInterruptMode must default it to
  // 'pause' (gated) instead.
  expect(toInterruptMode('future-mode' as unknown as StopMode)).toBe('pause')
})

test('SOFT_STOP_MESSAGE is a single line -- injectCommand submits via a separate \\r write, so an embedded newline would submit/truncate early', () => {
  expect(SOFT_STOP_MESSAGE).not.toContain('\n')
  expect(SOFT_STOP_MESSAGE).not.toContain('\r')
})

test('empty tile list yields an empty outcome vector, not an error', async () => {
  const deps = fakeDeps({ list: () => [] })
  const { outcomes, missing } = await broadcastStop('pause', deps)
  expect(outcomes).toEqual([])
  expect(missing).toEqual([])
})

test('pause/hard call interrupt per tile, not injectCommand', async () => {
  let injected = 0
  const deps = fakeDeps({ injectCommand: async () => { injected++; return 'written' } })
  const { outcomes } = await broadcastStop('hard', deps)
  expect(injected).toBe(0)
  expect(outcomes).toEqual([
    { id: 'a', peerId: 'peer-a', result: 'interrupted' },
    { id: 'b', peerId: 'peer-b', result: 'interrupted' },
    { id: 'c', peerId: null, result: 'interrupted' }
  ])
})

test("pause and hard each forward their OWN mode to interrupt, not a shared/hardcoded one (card 120148eb: interrupt(id, mode) gates pause only, so a dropped mode would silently leave it ungated)", async () => {
  const seen: Array<{ id: string; mode: string }> = []
  const deps = fakeDeps({
    list: () => [tile({ id: 'a', peerId: 'peer-a' })],
    interrupt: (id, mode) => {
      seen.push({ id, mode })
      return 'interrupted'
    }
  })
  await broadcastStop('pause', deps)
  await broadcastStop('hard', deps)
  expect(seen).toEqual([
    { id: 'a', mode: 'pause' },
    { id: 'a', mode: 'hard' }
  ])
})

test('soft calls injectCommand with SOFT_STOP_MESSAGE per tile, not interrupt', async () => {
  let interrupted = 0
  const sentTo: string[] = []
  const deps = fakeDeps({
    interrupt: () => { interrupted++; return 'interrupted' },
    injectCommand: async (id, command) => {
      expect(command).toBe(SOFT_STOP_MESSAGE)
      sentTo.push(id)
      return 'written'
    }
  })
  const { outcomes } = await broadcastStop('soft', deps)
  expect(interrupted).toBe(0)
  expect(sentTo).toEqual(['a', 'b', 'c'])
  expect(outcomes.every((o) => o.result === 'written')).toBe(true)
})

test('one tile throwing does not block the others -- Promise.allSettled semantics, mapped to result: error', async () => {
  const deps = fakeDeps({
    injectCommand: async (id) => {
      if (id === 'b') throw new Error('pty write failed')
      return 'written'
    }
  })
  const { outcomes } = await broadcastStop('soft', deps)
  const byId = new Map(outcomes.map((o) => [o.id, o] as const))
  expect(byId.get('a')?.result).toBe('written')
  expect(byId.get('b')?.result).toBe('error')
  expect(byId.get('c')?.result).toBe('written')
})

test('a rejected target is still journaled with its peerId, not silently dropped', async () => {
  const lines: string[] = []
  const deps = fakeDeps({
    journal: (line) => lines.push(line),
    interrupt: (id) => {
      if (id === 'a') throw new Error('boom')
      return 'interrupted'
    }
  })
  const { outcomes } = await broadcastStop('pause', deps)
  expect(outcomes.find((o) => o.id === 'a')).toEqual({ id: 'a', peerId: 'peer-a', result: 'error' })
  expect(lines.some((l) => l.includes('peer-a') && l.includes('boom'))).toBe(true)
})

test('a fulfilled target is journaled too, not just rejected ones -- per-target audit trail matches executeDirective\'s template', async () => {
  const lines: string[] = []
  const deps = fakeDeps({ journal: (line) => lines.push(line) })
  await broadcastStop('hard', deps)
  expect(lines.some((l) => l.includes('peer-a') && l.includes('interrupted'))).toBe(true)
  expect(lines.some((l) => l.includes('peer-b') && l.includes('interrupted'))).toBe(true)
})

// ----- peerIds subset (aaf4537d lot 3 amendment: escalate-only-the-stragglers) -----

test('peerIds absent targets every live tile', async () => {
  const touched: string[] = []
  const deps = fakeDeps({ interrupt: (id) => { touched.push(id); return 'interrupted' } })
  await broadcastStop('hard', deps)
  expect(touched).toEqual(['a', 'b', 'c'])
})

test('peerIds absent excludes exited tiles (review round, correction 3)', async () => {
  const touched: string[] = []
  const deps = fakeDeps({
    list: () => [
      tile({ id: 'a', peerId: 'peer-a', status: 'running' }),
      tile({ id: 'dead', peerId: 'peer-dead', status: 'exited' })
    ],
    interrupt: (id) => { touched.push(id); return 'interrupted' }
  })
  const { outcomes } = await broadcastStop('hard', deps)
  expect(touched).toEqual(['a'])
  expect(outcomes.map((o) => o.id)).toEqual(['a'])
})

test('peerIds present-and-non-empty targets only that subset, leaving the rest untouched', async () => {
  const touched: string[] = []
  const deps = fakeDeps({ interrupt: (id) => { touched.push(id); return 'interrupted' } })
  const { outcomes } = await broadcastStop('hard', deps, ['peer-b'])
  expect(touched).toEqual(['b'])
  expect(outcomes).toEqual([{ id: 'b', peerId: 'peer-b', result: 'interrupted' }])
})

test('peerIds present-and-EMPTY is refused, never silently treated as "everyone"', async () => {
  const deps = fakeDeps()
  await expect(broadcastStop('hard', deps, [])).rejects.toThrow(/non-empty/)
})

test('a peerId with no matching live tile surfaces in `missing`, not silently dropped (review round, correction 4)', async () => {
  const lines: string[] = []
  const deps = fakeDeps({ journal: (line) => lines.push(line) })
  const { outcomes, missing } = await broadcastStop('hard', deps, ['peer-ghost'])
  expect(outcomes).toEqual([])
  expect(missing).toEqual(['peer-ghost'])
  expect(lines.some((l) => l.includes('peer-ghost') && l.includes('not reachable'))).toBe(true)
})

test('a tile with a null peerId can never be matched by a peerIds subset (review round, correction 6)', async () => {
  const deps = fakeDeps()
  // 'c' has peerId: null in fakeDeps. Casting a literal `null` through the
  // string[] param (a plausible fuzzed/stale-renderer value) is the version
  // that actually exercises the match-by-peerId path -- the prior version
  // compared the STRING 'null' against the null tile, which stays false
  // whether or not any guard exists (vacuous, caught in review). This one
  // goes red if peerId:null tiles were ever made matchable: 'c' would then
  // show up in outcomes instead of staying absent.
  const { outcomes, missing } = await broadcastStop('hard', deps, ['peer-a', null as unknown as string])
  expect(outcomes).toEqual([{ id: 'a', peerId: 'peer-a', result: 'interrupted' }])
  // The non-string element never reaches resolveDirectiveTargets (which would
  // throw on `null.trim()`) -- broadcastStop's own boundary guard reports it
  // in `missing` instead, same as any other unreachable peerId.
  expect(missing).toEqual(['null'])
})

test('two live tiles sharing a peerId are journaled as ambiguous, from the resolver field, not re-derived', async () => {
  const lines: string[] = []
  const deps = fakeDeps({
    list: () => [
      tile({ id: 'a', peerId: 'dup-peer' }),
      tile({ id: 'b', peerId: 'dup-peer' }),
      tile({ id: 'c', peerId: 'exited-twin', status: 'exited' }),
      tile({ id: 'd', peerId: 'exited-twin' })
    ],
    journal: (line) => lines.push(line)
  })
  const { outcomes, missing } = await broadcastStop('hard', deps, [
    'dup-peer',
    'exited-twin',
    'host-absent'
  ])
  expect(outcomes.map((o) => o.id)).toEqual(['d'])
  expect(missing.sort()).toEqual(['dup-peer', 'host-absent'])
  const note = lines.find((l) => l.includes('not reachable')) ?? ''
  expect(note).toContain('(1 ambiguous, several live tiles share the id: dup-peer)')
})

test('peerIds present trims whitespace, dedupes, and rejects malformed charset via resolveDirectiveTargets (review round, correction 2)', async () => {
  const touched: string[] = []
  const deps = fakeDeps({ interrupt: (id) => { touched.push(id); return 'interrupted' } })
  const { outcomes, missing } = await broadcastStop('hard', deps, [' peer-a ', 'peer-a', 'Not Valid!'])
  expect(touched).toEqual(['a'])
  expect(outcomes).toEqual([{ id: 'a', peerId: 'peer-a', result: 'interrupted' }])
  expect(missing).toEqual(['Not Valid!'])
})

test('mixed outcome vector preserves tile identity (id + peerId) alongside result', async () => {
  const deps = fakeDeps({
    injectCommand: async (id) => (id === 'c' ? 'busy-timeout' : 'written')
  })
  const { outcomes }: { outcomes: StopOutcome[] } = await broadcastStop('soft', deps)
  expect(outcomes).toEqual([
    { id: 'a', peerId: 'peer-a', result: 'written' },
    { id: 'b', peerId: 'peer-b', result: 'written' },
    { id: 'c', peerId: null, result: 'busy-timeout' }
  ])
})

// ----- lockTargets / stopTouchesLocks (review round, correction 1) -----

test('stopTouchesLocks is true for pause/hard, false for soft', () => {
  expect(stopTouchesLocks('pause')).toBe(true)
  expect(stopTouchesLocks('hard')).toBe(true)
  expect(stopTouchesLocks('soft')).toBe(false)
})

test('lockTargets derives peer_ids from outcomes, deduped, nulls dropped', () => {
  const outcomes: StopOutcome[] = [
    { id: 'a', peerId: 'peer-a', result: 'interrupted' },
    { id: 'b', peerId: 'peer-a', result: 'interrupted' },
    { id: 'c', peerId: null, result: 'interrupted' }
  ]
  expect(lockTargets(outcomes)).toEqual(['peer-a'])
})

test('lockTargets ignores tiles never dispatched to -- reading service.list() instead of outcomes would over-target (review round, N4)', () => {
  // Simulates: 3 agents actually interrupted (outcomes), but a hypothetical
  // caller deriving peer_ids from the full live tile set would also lock-park
  // a 4th, untouched peer's card. lockTargets must never see that 4th peer at
  // all, since it only ever reads `outcomes`.
  const outcomes: StopOutcome[] = [{ id: 'a', peerId: 'peer-a', result: 'interrupted' }]
  expect(lockTargets(outcomes)).toEqual(['peer-a'])
})

// ipc.ts isn't bun-test-importable (imports electron/session-service), so this
// extracts the real source text and executes it via `new Function` rather than
// source-scanning.
// The behavioural comparison against the real toInterruptMode catches
// divergence specifically on 'soft', the one StopMode where it disagrees with
// the old inline ternary.

const IPC_PATH = join(import.meta.dir, '..', 'desktop', 'src', 'main', 'ipc.ts')

/**
 * Extracts the arrow-function expression assigned to the `interrupt:`
 * property of the StopDeps object literal built inside the `agents:stop`
 * IPC handler -- whatever that expression currently is, not anchored to
 * `toInterruptMode` specifically (a mutation removing that call must still
 * extract successfully, so the BEHAVIORAL comparison below is what catches
 * it, not a failed extraction). Throws, naming what it looked for, if the
 * `interrupt:` property or its followed-by-`injectCommand:` boundary is not
 * found -- same "refuse to execute on nothing" property as
 * extractInterruptBody (session-service.ts tests).
 */
function extractIpcInterruptAdapter(src: string): string {
  const m = /interrupt:\s*(\([^)]*\)\s*=>[^\n]+),\s*\n\s*injectCommand:/.exec(src)
  if (!m) {
    throw new Error(
      "ipc.ts: StopDeps.interrupt adapter not found (expected an `interrupt: (...) => ...,` property " +
        'immediately followed by `injectCommand:` inside the agents:stop handler) -- has it been renamed or restructured?'
    )
  }
  return m[1]
}

test("ipc.ts's real interrupt adapter forwards service.interrupt(id, toInterruptMode(mode)) for EVERY StopMode -- extracted from the real file and executed, real toInterruptMode injected (not re-implemented)", () => {
  const adapterText = extractIpcInterruptAdapter(readFileSync(IPC_PATH, 'utf-8'))
  // eslint-disable-next-line no-new-func -- extracted from the real source text, not user input
  const makeAdapter = new Function('service', 'toInterruptMode', `return ${adapterText}`) as (
    service: { interrupt: (id: string, mode: string) => string },
    toInterruptModeFn: (mode: StopMode) => 'pause' | 'hard'
  ) => (id: string, mode: StopMode) => string

  for (const mode of STOP_MODES) {
    const calls: Array<{ id: string; mode: string }> = []
    const stubService = {
      interrupt: (id: string, m: string) => {
        calls.push({ id, mode: m })
        return 'interrupted'
      }
    }
    const adapter = makeAdapter(stubService, toInterruptMode)
    adapter('tile-a', mode)
    expect(calls).toEqual([{ id: 'tile-a', mode: toInterruptMode(mode) }])
  }
})

function exitDeps(overrides: Partial<ExitDeps> = {}) {
  const typed: Array<{ id: string; command: string }> = []
  const journal: string[] = []
  const deps: ExitDeps = {
    list: () => [
      tile({ id: 'a', name: 'alpha', peerId: 'peer-a', claudeLaunch: true }),
      tile({ id: 'b', name: 'beta', peerId: null, claudeLaunch: true }),
      tile({ id: 'gone', name: 'gone', status: 'exited', claudeLaunch: true }),
      tile({ id: 'sup', name: 'supervisor', supervisor: true, claudeLaunch: true }),
      tile({ id: 'shell', name: 'shell', claudeLaunch: false })
    ],
    sequenceActive: () => false,
    injectOnEmptyComposer: async (id, command) => {
      typed.push({ id, command })
      return 'written'
    },
    journal: (line) => journal.push(line),
    ...overrides
  }
  return { deps, typed, journal }
}

test('agents:exit refuses an empty list instead of reading it as every tile, and types nothing', async () => {
  for (const bad of [[], undefined, null, 'a', [''], ['a', 7]]) {
    const { deps, typed } = exitDeps()
    await expect(broadcastExit(deps, bad)).rejects.toThrow('tileIds must be a non-empty array')
    expect(typed).toEqual([])
  }
})

test('agents:exit refuses a sparse or over-long id list before typing or journaling anything', async () => {
  const bad = {
    sparse: new Array(1),
    'sparse after a real id': Object.assign(new Array(2), { 0: 'a' }),
    'an id too long': ['x'.repeat(MAX_TILE_ID_LENGTH + 1)]
  }
  for (const [what, ids] of Object.entries(bad)) {
    const { deps, typed, journal } = exitDeps()
    let listCalls = 0
    const list = deps.list
    deps.list = () => {
      listCalls++
      return list()
    }
    await expect(broadcastExit(deps, ids), what).rejects.toThrow('tileIds must be a non-empty array')
    expect(typed, what).toEqual([])
    expect(journal, what).toEqual([])
    expect(listCalls, `${what}: the roster is read before the ids are validated`).toBe(0)
  }
})

test('agents:exit types /exit into every tile of a roster of 257 restored sessions', async () => {
  const ids = Array.from({ length: 257 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const { deps, typed } = exitDeps({ list: () => ids.map((id) => tile({ id, name: id, claudeLaunch: true })) })

  const report = await broadcastExit(deps, ids)

  expect(ids[256]).toHaveLength(36)
  expect(typed.map((t) => t.id)).toEqual(ids)
  expect(report.outcomes.every((o) => o.result === 'written')).toBe(true)
  expect(report.missing).toEqual([])
})

test('agents:exit accepts an id exactly at the length bound', async () => {
  const { deps } = exitDeps()
  const longest = 'y'.repeat(MAX_TILE_ID_LENGTH)

  const report = await broadcastExit(deps, ['a', longest])

  expect(report.outcomes.map((o) => o.id)).toEqual(['a'])
  expect(report.missing).toEqual([longest])
})

test('agents:exit types into every live tile when the list names a tile that closed after the list was built', async () => {
  const { deps, typed } = exitDeps({
    list: () => ['a', 'b', 'c', 'd'].map((id) => tile({ id, name: id, claudeLaunch: true }))
  })

  const report = await broadcastExit(deps, ['a', 'b', 'c', 'd', 'gone'])

  expect(typed.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd'])
  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([
    ['a', 'written'],
    ['b', 'written'],
    ['c', 'written'],
    ['d', 'written']
  ])
  expect(report.missing).toEqual(['gone'])
})

test('agents:exit resolves every id against a single read of the roster', async () => {
  let listCalls = 0
  const roster = ['a', 'b'].map((id) => tile({ id, name: id, claudeLaunch: true }))
  const { deps, typed } = exitDeps({
    list: () => (++listCalls === 1 ? roster : roster.filter((t) => t.id !== 'a'))
  })

  const report = await broadcastExit(deps, ['a', 'b'])

  expect(listCalls).toBe(1)
  expect(typed.map((t) => t.id)).toEqual(['a', 'b'])
  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([
    ['a', 'written'],
    ['b', 'written']
  ])
  expect(report.missing).toEqual([])
})

test('agents:exit types /exit once into a tile listed twice', async () => {
  const { deps, typed } = exitDeps()

  const report = await broadcastExit(deps, ['a', 'a'])

  expect(typed).toEqual([{ id: 'a', command: '/exit' }])
  expect(report).toEqual({ outcomes: [{ id: 'a', name: 'alpha', result: 'written' }], missing: [] })
})

test('agents:exit on an empty roster reports every listed id as missing', async () => {
  const { deps, typed } = exitDeps({ list: () => [] })

  const report = await broadcastExit(deps, ['a', 'b'])

  expect(typed).toEqual([])
  expect(report).toEqual({ outcomes: [], missing: ['a', 'b'] })
})

test('agents:exit names a bounded number of missing ids in the journal and returns all of them', async () => {
  const ids = Array.from({ length: MISSING_JOURNAL_IDS * 3 }, (_, i) => `unknown-${String(i).padStart(3, '0')}`)
  const { deps, journal } = exitDeps({ list: () => [] })

  const report = await broadcastExit(deps, ids)

  expect(report.missing).toEqual(ids)
  const line = journal.find((l) => l.includes('not live')) ?? ''
  expect(line).toBe(
    `exit: ${ids.length} tile(s) not live: ${ids.slice(0, MISSING_JOURNAL_IDS).join(', ')} +${ids.length - MISSING_JOURNAL_IDS} more`
  )
})

test('agents:exit on an empty roster reports a single id as missing instead of refusing it', async () => {
  const { deps, typed } = exitDeps({ list: () => [] })

  const report = await broadcastExit(deps, ['a'])

  expect(typed).toEqual([])
  expect(report).toEqual({ outcomes: [], missing: ['a'] })
})

test('agents:exit answers not-claude for a non-Claude tile held by a Skills sequence, without typing', async () => {
  const { deps, typed } = exitDeps({ sequenceActive: () => true })

  const report = await broadcastExit(deps, ['shell'])

  expect(typed).toEqual([])
  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([['shell', 'not-claude']])
})

test('agents:exit never types /exit into a tile that does not run Claude Code', async () => {
  const { deps, typed } = exitDeps({
    list: () => [
      tile({ id: 'shell', name: 'shell', claudeLaunch: false }),
      tile({ id: 'unknown', name: 'unknown' }),
      tile({ id: 'a', name: 'alpha', claudeLaunch: true })
    ]
  })

  const report = await broadcastExit(deps, ['shell', 'unknown', 'a'])

  expect(typed.map((t) => t.id)).toEqual(['a'])
  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([
    ['shell', 'not-claude'],
    ['unknown', 'not-claude'],
    ['a', 'written']
  ])
})

function exitService() {
  const calls: Array<[string, string, number]> = []
  const service: ExitService = {
    list: () => [tile({ id: 'a', name: 'alpha', claudeLaunch: true }), tile({ id: 'b', name: 'beta', claudeLaunch: true })],
    sequenceActive: (id) => id === 'b',
    injectOnEmptyComposer: async (id, command, idleWaitMs) => {
      calls.push([id, command, idleWaitMs])
      return 'written'
    }
  }
  return { service, calls }
}

test('the agents:exit handler reads tileIds from its argument and types through the guarded injection with the stop wait', async () => {
  const { service, calls } = exitService()
  const journal: string[] = []

  const report = await exitHandler(service, (line) => journal.push(line))({}, { tileIds: ['a', 'b'] })

  expect(calls).toEqual([['a', '/exit', STOP_IDLE_WAIT_MS]])
  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([
    ['a', 'written'],
    ['b', 'sequence-active']
  ])
  expect(journal.some((line) => line.includes('"alpha"'))).toBe(true)
})

test('the agents:exit handler refuses an argument without a tileIds list', async () => {
  const { service, calls } = exitService()
  for (const arg of [undefined, null, ['a'], { ids: ['a'] }]) {
    await expect(exitHandler(service, () => {})({}, arg)).rejects.toThrow('tileIds must be a non-empty array')
  }
  expect(calls).toEqual([])
})

test('agents:exit types exactly /exit into each listed live tile and nowhere else', async () => {
  const { deps, typed } = exitDeps()

  const report = await broadcastExit(deps, ['b'])

  expect(EXIT_COMMAND).toBe('/exit')
  expect(typed).toEqual([{ id: 'b', command: '/exit' }])
  expect(report).toEqual({ outcomes: [{ id: 'b', name: 'beta', result: 'written' }], missing: [] })
})

test('agents:exit never types into an exited, unknown or supervisor tile, and names them as missing', async () => {
  const { deps, typed, journal } = exitDeps()

  const report = await broadcastExit(deps, ['a', 'gone', 'nope', 'sup'])

  expect(typed.map((t) => t.id)).toEqual(['a'])
  expect(report.missing).toEqual(['gone', 'nope', 'sup'])
  expect(journal.some((line) => line.includes('3 tile(s) not live'))).toBe(true)
})

test('agents:exit refuses a tile held by a Skills sequence without queueing behind it', async () => {
  const { deps, typed } = exitDeps({ sequenceActive: (id) => id === 'a' })

  const report = await broadcastExit(deps, ['a', 'b'])

  expect(typed.map((t) => t.id)).toEqual(['b'])
  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([
    ['a', 'sequence-active'],
    ['b', 'written']
  ])
})

test('agents:exit keeps a guard refusal per tile and turns a rejected injection into error', async () => {
  const { deps, journal } = exitDeps({
    injectOnEmptyComposer: async (id) => {
      if (id === 'a') throw new Error('turn no longer current')
      return 'refused-modal'
    }
  })

  const report = await broadcastExit(deps, ['a', 'b'])

  expect(report.outcomes.map((o) => [o.id, o.result])).toEqual([
    ['a', 'error'],
    ['b', 'refused-modal']
  ])
  expect(journal.some((line) => line.includes('"alpha": error (Error: turn no longer current)'))).toBe(true)
})

test('agents:exit types into every tile without waiting for another tile to settle', async () => {
  const started: string[] = []
  let releaseA!: () => void
  const aHeld = new Promise<void>((resolve) => {
    releaseA = resolve
  })
  const { deps } = exitDeps({
    injectOnEmptyComposer: async (id) => {
      started.push(id)
      if (id === 'a') await aHeld
      return 'written'
    }
  })

  const pending = broadcastExit(deps, ['a', 'b'])
  await Promise.resolve()
  expect(started).toEqual(['a', 'b'])
  releaseA()
  expect((await pending).outcomes.map((o) => o.result)).toEqual(['written', 'written'])
})
