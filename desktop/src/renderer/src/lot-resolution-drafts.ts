// The operator's pending decision on each lot conflict. It outlives the dialog: a
// composition or a send that answers once the window closed it still lands here.
import { create } from 'zustand'
import type { LotComposeResult, LotResolutionChoice, LotResolutionSeen, LotResolveResult } from '@shared/types'
import type { LotConflictBranchView, LotConflictModel } from '../../shared/roadmap-lot-conflict'

/** A branch is named by its identity: its index moves as the conflict does. */
export type LotDraftChoice = { kind: 'keep' } | { kind: 'adopt' | 'new_lot'; branch: string }

export type LotComposed = Extract<LotComposeResult, { ok: true }>

export type LotDraftResult =
  | LotResolveResult
  | { ok: false; code: 'branch_gone' | 'moved_since_read' }
  /** The call itself failed: `error` may quote the broker, so it is shown and never traced. */
  | { ok: false; code: 'rejected'; error: unknown }

/**
 * A decision this broker recorded for its principal: `unreported` until the broker status names it, `settled` once
 * the status that named it holds nothing of the conflict any more.
 */
export interface LotSentResolution {
  resolution_id: string
  phase: 'unreported' | 'reported' | 'settled'
  /** The resolution lines of the conflict the status held at the send. */
  shown: string
  /** The operator asked for a reread: the next whole status that does not name the decision releases it. */
  reread: boolean
}

export type LotHeldResolutions = readonly { resolution_id: string; state: 'pending' | 'refused' }[]

const heldLines = (held: LotHeldResolutions): string => JSON.stringify(held.map((one) => [one.resolution_id, one.state]))

export interface LotDraft {
  choice: LotDraftChoice | null
  /** What main composed for this choice; held while it may still be signed or sent again. */
  composed: LotComposed | null
  busy: 'composing' | 'signing' | null
  /** A decision left and no answer says what became of it. */
  unanswered: boolean
  sent: LotSentResolution | null
  result: LotDraftResult | null
}

export interface LotDrafts {
  drafts: Record<string, LotDraft>
  choose: (conflictId: string, choice: LotDraftChoice) => void
  /**
   * For the operator's own reread alone: it opens a fresh draft once an unanswered send cannot be sent again, and
   * releases a recorded decision the status does not name.
   */
  startOver: (conflictId: string) => void
  /** Drops a composition made from another reading than the conflict shown. */
  observe: (model: LotConflictModel) => void
  /** 'reread' when main composed from another reading than the one shown. */
  compose: (model: LotConflictModel) => Promise<'reread' | 'done'>
  /** `shown` is what the status holds of the conflict now. 'reread' when the answer says the conflict moved, resolved included. */
  sign: (conflictId: string, shown?: LotHeldResolutions) => Promise<'reread' | 'done'>
  /** `held` is what the broker status holds of the conflict, `whole` when it left none out. 'reread' once, on settlement. */
  follow: (conflictId: string, held: LotHeldResolutions, whole: boolean) => 'reread' | 'done'
}

export interface LotDraftDeps {
  compose: (conflictId: string, choice: LotResolutionChoice) => Promise<LotComposeResult>
  sign: (preview: string) => Promise<LotResolveResult>
  report: (message: string) => void
}

export const EMPTY_LOT_DRAFT: LotDraft = { choice: null, composed: null, busy: null, unanswered: false, sent: null, result: null }

export const lotBranchKey = (branch: LotConflictBranchView): string =>
  JSON.stringify(branch.kind === 'fact' ? [branch.fingerprint] : [branch.replica_id, branch.mutation_id])

export const lotSeen = ({ revision, effects }: LotConflictModel): LotResolutionSeen => ({
  revision,
  facts_seq: effects.kind === 'read' ? effects.facts_seq : null
})

export const sameLotSeen = (one: LotResolutionSeen, other: LotResolutionSeen): boolean =>
  one.revision === other.revision && one.facts_seq === other.facts_seq

/** A refusal of the broker, or a Deck with no route for it: either way the decision was answered. */
const answeredForGood = (code: string): boolean => code === 'unsupported' || code === 'refused' || code.startsWith('lot_')

const MOVED_CODES = ['lot_resolution_stale', 'lot_conflict_stale', 'lot_conflict_merged']

const saysMoved = (answer: LotResolveResult): boolean =>
  answer.ok || MOVED_CODES.includes(answer.code) || (answer.code === 'composition' && answer.refusal.code === 'read_moved')

export function createLotDrafts(deps: LotDraftDeps) {
  // An answer lands only on the draft that asked: any later change of it takes the turn.
  const turns = new Map<string, number>()
  const takeTurn = (id: string): number => {
    const turn = (turns.get(id) ?? 0) + 1
    turns.set(id, turn)
    return turn
  }

  return create<LotDrafts>((set, get) => {
    const draft = (id: string): LotDraft => get().drafts[id] ?? EMPTY_LOT_DRAFT
    const patch = (id: string, change: Partial<LotDraft>): void =>
      set((state) => ({ drafts: { ...state.drafts, [id]: { ...(state.drafts[id] ?? EMPTY_LOT_DRAFT), ...change } } }))

    return {
      drafts: {},
      // A second decision drafted beside one that may have been received could land too.
      choose: (id, choice) => {
        if (draft(id).busy === 'signing' || draft(id).unanswered) return
        takeTurn(id)
        patch(id, { choice, composed: null, busy: null, sent: null, result: null })
      },
      startOver: (id) => {
        const { unanswered, composed, busy, sent } = draft(id)
        if (sent?.phase === 'unreported') patch(id, { sent: { ...sent, reread: true } })
        if (!unanswered || composed || busy !== null) return
        takeTurn(id)
        patch(id, EMPTY_LOT_DRAFT)
      },
      observe: (model) => {
        const id = model.conflict_id
        const { composed, unanswered, busy } = draft(id)
        // A decision that left is sent again as it was, whatever the conflict reads now.
        if (!composed || unanswered || busy !== null || sameLotSeen(composed.seen, lotSeen(model))) return
        patch(id, { composed: null, result: { ok: false, code: 'moved_since_read' } })
      },
      compose: async (model) => {
        const id = model.conflict_id
        const { choice, busy, unanswered } = draft(id)
        if (!choice || busy !== null || unanswered) return 'done'
        let wanted: LotResolutionChoice = { kind: 'keep' }
        if (choice.kind !== 'keep') {
          const branch = model.branches.findIndex((one) => lotBranchKey(one) === choice.branch)
          if (branch < 0) {
            patch(id, { composed: null, result: { ok: false, code: 'branch_gone' } })
            return 'done'
          }
          wanted = { kind: choice.kind, branch }
        }
        const turn = takeTurn(id)
        patch(id, { composed: null, busy: 'composing', sent: null, result: null })
        let answer: LotComposeResult
        try {
          answer = await deps.compose(id, wanted)
        } catch (error) {
          if (turns.get(id) !== turn) return 'done'
          deps.report('a lot resolution could not be composed')
          patch(id, { busy: null, result: { ok: false, code: 'rejected', error } })
          return 'done'
        }
        if (turns.get(id) !== turn) return 'done'
        if (!answer.ok) {
          patch(id, { busy: null, result: answer })
          return 'done'
        }
        if (!sameLotSeen(answer.seen, lotSeen(model))) {
          patch(id, { busy: null, result: { ok: false, code: 'moved_since_read' } })
          return 'reread'
        }
        patch(id, { composed: answer, busy: null })
        return 'done'
      },
      sign: async (id, shown = []) => {
        const { composed, busy, unanswered } = draft(id)
        if (!composed || busy !== null) return 'done'
        patch(id, { busy: 'signing', result: null })
        let answer: LotResolveResult
        try {
          answer = await deps.sign(composed.preview)
        } catch (error) {
          deps.report('a lot resolution could not be signed')
          patch(id, { busy: null, unanswered: true, result: { ok: false, code: 'rejected', error } })
          return 'done'
        }
        const stillOut = !answer.ok && (answer.code === 'no_answer' || (unanswered && !answeredForGood(answer.code)))
        const resendable = stillOut && !(!answer.ok && answer.code === 'preview_unknown')
        const sent: LotSentResolution | null =
          answer.ok && answer.outcome === 'pending'
            ? { resolution_id: composed.resolution_id, phase: 'unreported', shown: heldLines(shown), reread: false }
            : null
        patch(id, { busy: null, unanswered: stillOut, composed: resendable ? composed : null, sent, result: answer })
        return saysMoved(answer) ? 'reread' : 'done'
      },
      follow: (id, held, whole) => {
        const { sent } = draft(id)
        if (!sent || sent.phase === 'settled') return 'done'
        if (held.some((one) => one.resolution_id === sent.resolution_id)) {
          if (sent.phase === 'unreported') patch(id, { sent: { ...sent, phase: 'reported' } })
          return 'done'
        }
        if (sent.phase === 'unreported') {
          // Lines other than those held at the send come from a later reading, which a poll in flight at the send is not.
          const replaced = held.length > 0 && heldLines(held) !== sent.shown
          if (whole && (replaced || sent.reread)) patch(id, { sent: null })
          return 'done'
        }
        // Another decision took the line of the conflict: the status tells that one.
        if (held.length > 0) {
          patch(id, { sent: null })
          return 'done'
        }
        if (!whole) return 'done'
        patch(id, { sent: { ...sent, phase: 'settled' } })
        return 'reread'
      }
    }
  })
}

export const useLotDrafts = createLotDrafts({
  compose: (conflictId, choice) => window.api.roadmapLotResolutionCompose(conflictId, choice),
  sign: (preview) => window.api.roadmapLotResolve(preview),
  report: (message) => window.api.reportError('roadmap', message)
})
