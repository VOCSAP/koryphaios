// The Deck's side of thalpos's observation files: reading one, cleanup when one of its processes ends, and
// collection of what crashed processes and Decks left.

import {
  createOrphanCollector,
  createStartSlotCollector,
  readObservation,
  removeObserverFiles,
  resolveConfigRoot,
  type ObserverIds,
  type Reading
} from './thalpos-state'

function everyPeriod(tick: () => void, periodMs: number): () => void {
  const timer = setInterval(tick, periodMs)
  return () => clearInterval(timer)
}

/** One pass at a time; `stop` resolves once the collector's handles are closed. */
function onePassAtATime(collector: { pass: () => Promise<void>; stop: () => Promise<void> }): {
  pass: () => void
  stop: () => Promise<void>
} {
  let inFlight: Promise<void> | null = null
  return {
    pass: () => {
      inFlight ??= collector.pass().finally(() => {
        inFlight = null
      })
    },
    // The collector's own stop returns at once while a pass runs, and that pass is what closes the handles.
    stop: async () => {
      await collector.stop()
      await inFlight
    }
  }
}

export function startThalposLifecycle(deps: {
  env: Record<string, string | undefined>
  sessions: { setObserverRemover: (remove: (observerId: string) => void) => void }
  /** Where the SessionStart hook writes its slots. */
  peersDir: string
  periodMs: number
  report: (detail: string, error?: unknown) => void
  warn: (message: string) => void
  createCollector?: typeof createOrphanCollector
  createSlotCollector?: typeof createStartSlotCollector
  /** Returns the cancellation of the periodic tick. */
  schedule?: (tick: () => void, periodMs: number) => () => void
}): { read: (ids: ObserverIds) => Reading; stop: () => Promise<void> } {
  // A Deck started from one of its own tiles must not hand that tile's observer on to what it spawns.
  delete deps.env.THALPOS_OBSERVER_ID
  const slots = (deps.createSlotCollector ?? createStartSlotCollector)({ peersDir: deps.peersDir, now: Date.now, report: deps.report })
  const collectors = [onePassAtATime(slots)]
  const root = resolveConfigRoot({
    claudeConfigDir: deps.env.CLAUDE_CONFIG_DIR,
    userProfile: deps.env.USERPROFILE,
    home: deps.env.HOME
  })
  let stopping = false
  const held: string[] = []
  const remove = (observerId: string): void => {
    if (root) removeObserverFiles(root, observerId, deps.report)
  }
  if (!root) {
    deps.warn('no usable configuration folder: keep-warm observation files are not cleaned up')
  } else {
    deps.sessions.setObserverRemover((observerId) => {
      // While quitting, a folder goes only once the collector holds no handle any more.
      if (stopping) held.push(observerId)
      else remove(observerId)
    })
    collectors.push(onePassAtATime((deps.createCollector ?? createOrphanCollector)({ root, now: Date.now, report: deps.report })))
  }
  const pass = (): void => collectors.forEach((collector) => collector.pass())
  pass()
  const cancel = (deps.schedule ?? everyPeriod)(pass, deps.periodMs)
  return {
    read: (ids) => (root ? readObservation(root, ids) : { kind: 'absent' }),
    stop: async () => {
      stopping = true
      cancel()
      await Promise.all(collectors.map((collector) => collector.stop()))
      held.splice(0).forEach(remove)
    }
  }
}
