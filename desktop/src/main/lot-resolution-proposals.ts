// The resolutions a paired client proposes: held for the run, taken up by the operator alone, and signing nothing.
import { randomUUID } from 'node:crypto'
import { ROADMAP_LOT_AUTHOR_REGEX } from '../../../shared/roadmap-lot'
import { QUEUE_MUTATION_ID_REGEX } from '../../../shared/roadmap-lot-sync'
import { isLotConflictId } from './roadmap-lot-detail'
import type { RoadmapSyncPoll } from './roadmap-sync-poll'
import { knownLotConflicts } from '../shared/status-banner'
import type { LotProposal, LotProposalChoice, LotProposalResult, LotResolutionSeen } from '../shared/types'

export interface LotProposalDeps {
  /** The project the Deck shows now. */
  project: () => string
  /** The replication state, whose lot conflicts alone take a proposal. */
  lastSync: RoadmapSyncPoll['current']
  /** Tells every window the proposals of the project shown. */
  announce: (proposals: LotProposal[]) => void
}

export interface LotProposals {
  propose: (conflictId: unknown, choice: unknown, seen: unknown) => LotProposalResult
  list: () => LotProposal[]
  /** By proposal id, so that dismissing a replaced one leaves its replacement. */
  dismiss: (id: unknown) => boolean
}

const PROPOSALS_MAX = 32
const FINGERPRINT = /^[0-9a-f]{64}$/
// The JSON of one or two ids, none of which holds a character JSON would escape.
const BRANCH_KEY = /^\["([^"\\]+)"(?:,"([^"\\]+)")?\]$/

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const holdsOnly = (v: Record<string, unknown>, keys: string[]): boolean => Object.keys(v).every((key) => keys.includes(key))

/** A fact branch is named by its fingerprint, a mutation branch by its replica and mutation ids. */
function isBranchKey(v: unknown): v is string {
  const ids = typeof v === 'string' ? BRANCH_KEY.exec(v) : null
  if (!ids) return false
  const [, first, second] = ids
  return second === undefined ? FINGERPRINT.test(first!) : ROADMAP_LOT_AUTHOR_REGEX.test(first!) && QUEUE_MUTATION_ID_REGEX.test(second)
}

function choiceArg(raw: unknown): LotProposalChoice | null {
  if (!record(raw)) return null
  const { kind, branch } = raw
  if (kind === 'keep') return holdsOnly(raw, ['kind']) ? { kind } : null
  if ((kind !== 'adopt' && kind !== 'new_lot') || !isBranchKey(branch) || !holdsOnly(raw, ['kind', 'branch'])) return null
  return { kind, branch }
}

function seenArg(raw: unknown): LotResolutionSeen | null {
  if (!record(raw) || !holdsOnly(raw, ['revision', 'facts_seq'])) return null
  const { revision, facts_seq } = raw
  if (!count(revision) || (facts_seq !== null && !count(facts_seq))) return null
  return { revision, facts_seq }
}

export function createLotProposals(deps: LotProposalDeps): LotProposals {
  // One proposal per project and conflict, the newest deposited, in the order deposited.
  const held = new Map<string, { projectKey: string; proposal: LotProposal }>()

  const list = (): LotProposal[] => {
    const shown = deps.project()
    return [...held.values()].filter((entry) => entry.projectKey === shown).map((entry) => entry.proposal)
  }

  return {
    propose: (conflictId, choice, seen) => {
      const wanted = choiceArg(choice)
      const shown = seenArg(seen)
      if (!isLotConflictId(conflictId) || !wanted || !shown) return { ok: false, code: 'invalid_request' }
      const unknown = { ok: false, code: 'conflict_unknown' } as const
      const last = deps.lastSync()
      if (!last || !knownLotConflicts(last.event).entries.some((entry) => entry.conflict_id === conflictId)) return unknown
      // Derived from the repository, so after the checks that cost nothing.
      const projectKey = deps.project()
      if (last.projectKey !== projectKey) return unknown
      const proposal: LotProposal = { id: randomUUID(), conflict_id: conflictId, choice: wanted, seen: shown }
      const name = JSON.stringify([projectKey, conflictId])
      held.delete(name)
      held.set(name, { projectKey, proposal })
      if (held.size > PROPOSALS_MAX) held.delete(held.keys().next().value!)
      deps.announce(list())
      return { ok: true, proposal: proposal.id }
    },
    list,
    dismiss: (id) => {
      const found = [...held].find(([, entry]) => entry.proposal.id === id)
      if (!found) return false
      held.delete(found[0])
      deps.announce(list())
      return true
    }
  }
}

export function registerLotProposalChannels(
  regHandle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void,
  proposals: LotProposals
): void {
  regHandle('roadmapSync:proposeLotResolution', (_e, conflictId, choice, seen) => proposals.propose(conflictId, choice, seen))
  regHandle('roadmapSync:lotProposals', () => proposals.list())
  regHandle('roadmapSync:dismissLotProposal', (_e, id) => proposals.dismiss(id))
}
