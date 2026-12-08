// PTY recency completes the OSC title: a long tool call can leave the title silent while the TUI keeps repainting.

import type { LaunchConfirmReason, LaunchConfirmTile } from '@shared/types'
import { ACTIVITY_IDLE_MS, type Activity } from './detect/activity'

export const LAUNCH_TURN_WAIT_MS = 30_000
const LAUNCH_TURN_POLL_MS = 500

export interface LaunchGateClock {
  now(): number
  setTimeout(callback: () => void, delay: number): unknown
}

export const REAL_LAUNCH_CLOCK: LaunchGateClock = {
  now: () => Date.now(),
  setTimeout: (callback, delay) => setTimeout(callback, delay)
}

export interface LaunchWaitOptions {
  deadlineMs?: number
  pollMs?: number
  clock?: LaunchGateClock
}

export interface TileTurnState {
  name: string
  alive: boolean
  activity: Activity
  needsAttention: boolean
  outputAgeMs: number | null
}

export type TurnGateResult = { outcome: 'clear' } | { outcome: 'needs-confirmation'; tiles: LaunchConfirmTile[] }

/**
 * Why the tile cannot be relaunched silently; null when it can. 'attention'
 * and 'unknown' never resolve by waiting, so they are answered at once.
 * Anything that is not a readable 'idle' counts as unknown.
 */
export function classifyTile(state: TileTurnState): LaunchConfirmReason | null {
  if (!state.alive) return null
  if (state.needsAttention) return 'attention'
  if (state.activity === 'working') return 'busy'
  if (state.activity !== 'idle') return 'unknown'
  if (state.outputAgeMs !== null && state.outputAgeMs < ACTIVITY_IDLE_MS) return 'busy'
  return null
}

/**
 * Resolves 'clear' once every tile of `ids` outside `confirmed` may be
 * relaunched, else 'needs-confirmation' naming the tiles that may not: at once
 * when one is unknown or awaits an answer, at the deadline when one is still
 * mid-turn. A tile in `confirmed` is skipped; a tile missing from `stateOf` is gone.
 */
export async function awaitTurnEnd(
  options: {
    ids: readonly string[]
    stateOf: (id: string) => TileTurnState | undefined
    confirmed?: readonly string[]
  } & LaunchWaitOptions
): Promise<TurnGateResult> {
  const clock = options.clock ?? REAL_LAUNCH_CLOCK
  const deadline = clock.now() + (options.deadlineMs ?? LAUNCH_TURN_WAIT_MS)
  const pollMs = options.pollMs ?? LAUNCH_TURN_POLL_MS
  for (;;) {
    const pending: LaunchConfirmTile[] = []
    for (const id of options.ids) {
      if (options.confirmed?.includes(id)) continue
      const state = options.stateOf(id)
      if (!state) continue
      const reason = classifyTile(state)
      if (reason !== null) pending.push({ id, name: state.name, reason })
    }
    if (pending.length === 0) return { outcome: 'clear' }
    if (pending.some((tile) => tile.reason !== 'busy') || clock.now() >= deadline) {
      return { outcome: 'needs-confirmation', tiles: pending }
    }
    await new Promise<void>((resolve) => clock.setTimeout(resolve, pollMs))
  }
}
