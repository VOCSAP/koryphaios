import { REMOTE_BLOCKED_CHANNELS, VERDICT_CHANNELS } from '../../../shared/companion'

/** Derived from the companion's remote floor, so every host offering a verdict follows a re-tiering. */
export const VERDICT_BLOCKED_REMOTELY = [...VERDICT_CHANNELS].some((channel) => REMOTE_BLOCKED_CHANNELS.has(channel))

export function canAnswerVerdict(remote: boolean): boolean {
  return !(remote && VERDICT_BLOCKED_REMOTELY)
}
