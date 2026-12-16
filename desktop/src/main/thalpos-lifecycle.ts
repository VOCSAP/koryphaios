// The Deck's upkeep of thalpos's observation files: cleanup when one of its processes ends, and collection of
// what crashed processes left.

import { createOrphanCollector, removeObserverFiles, resolveConfigRoot } from './thalpos-state'

function everyPeriod(tick: () => void, periodMs: number): () => void {
  const timer = setInterval(tick, periodMs)
  return () => clearInterval(timer)
}

export function startThalposLifecycle(deps: {
  env: Record<string, string | undefined>
  sessions: { setObserverRemover: (remove: (observerId: string) => void) => void }
  periodMs: number
  report: (detail: string, error?: unknown) => void
  warn: (message: string) => void
  createCollector?: typeof createOrphanCollector
  /** Returns the cancellation of the periodic tick. */
  schedule?: (tick: () => void, periodMs: number) => () => void
}): { stop: () => Promise<void> } {
  // A Deck started from one of its own tiles must not hand that tile's observer on to what it spawns.
  delete deps.env.THALPOS_OBSERVER_ID
  const root = resolveConfigRoot({
    claudeConfigDir: deps.env.CLAUDE_CONFIG_DIR,
    userProfile: deps.env.USERPROFILE,
    home: deps.env.HOME
  })
  if (!root) {
    deps.warn('no usable configuration folder: keep-warm observation files are not cleaned up')
    return { stop: async () => {} }
  }
  const remove = (observerId: string): void => removeObserverFiles(root, observerId, deps.report)
  let stopping = false
  const held: string[] = []
  deps.sessions.setObserverRemover((observerId) => {
    // While quitting, a folder goes only once the collector holds no handle any more.
    if (stopping) held.push(observerId)
    else remove(observerId)
  })
  const collector = (deps.createCollector ?? createOrphanCollector)({ root, now: Date.now, report: deps.report })
  let inFlight: Promise<void> | null = null
  const pass = (): void => {
    inFlight ??= collector.pass().finally(() => {
      inFlight = null
    })
  }
  pass()
  const cancel = (deps.schedule ?? everyPeriod)(pass, deps.periodMs)
  return {
    stop: async () => {
      stopping = true
      cancel()
      // The collector's own stop returns at once while a pass runs, and that pass is what closes the handles.
      await collector.stop()
      await inFlight
      held.splice(0).forEach(remove)
    }
  }
}
