import { useEffect, useState } from 'react'
import type { LotProposal, LotResolutionSeen } from '@shared/types'
// An error may quote another machine: what it hides is shown.
import { revealFormatChars as reveal } from '../../../../../shared/text'
import type { TFn } from '../i18n'
import type { LotDraftChoice } from '../lot-resolution-drafts'
import { errorText } from '../store'

export function useLotProposals(): LotProposal[] {
  const [proposals, setProposals] = useState<LotProposal[]>([])
  useEffect(() => {
    let live = true
    let pushed = false
    const stop = window.api.onRoadmapLotProposals((list) => {
      pushed = true
      setProposals(list)
    })
    window.api.roadmapLotProposals().then(
      (list) => {
        if (live && !pushed) setProposals(list)
      },
      () => {
        if (live && !pushed) window.api.reportError('roadmap', 'the lot proposals could not be read')
      }
    )
    return () => {
      live = false
      stop()
    }
  }, [])
  return proposals
}

export interface ShownProposal {
  proposal: LotProposal
  /** The proposed choice in the words of the reading shown. */
  name: React.ReactNode
  /** Proposed from another reading than the one shown. */
  moved: boolean
}

function Proposed({
  t,
  title,
  shown,
  children
}: {
  t: TFn
  title: string
  shown: ShownProposal
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="rm-lc-proposal">
      <h4>{t(title)}</h4>
      <p>{shown.name}</p>
      {shown.moved && <p className="rm-lc-warn">{t('roadmap.lotConflict.deposit.moved')}</p>}
      {children}
    </div>
  )
}

const failed = (t: TFn, key: string, error: unknown): React.JSX.Element => (
  <>
    {t(key)} <span>{reveal(errorText(error))}</span>
  </>
)

export function ProposeToDeck({
  t,
  conflictId,
  pick,
  seen,
  awaiting
}: {
  t: TFn
  conflictId: string
  /** The drafted choice while the reading offers it. */
  pick: LotDraftChoice | null
  seen: LotResolutionSeen
  awaiting: ShownProposal | null
}): React.JSX.Element {
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<React.ReactNode>(null)
  const propose = async (choice: LotDraftChoice): Promise<void> => {
    setSending(true)
    setFailure(null)
    try {
      const result = await window.api.roadmapLotPropose(conflictId, choice, seen)
      if (!result.ok) {
        window.api.reportError('roadmap', 'a lot resolution proposal was refused')
        setFailure(t(`roadmap.lotConflict.deposit.refused.${result.code}`))
      }
    } catch (error) {
      window.api.reportError('roadmap', 'a lot resolution could not be proposed')
      setFailure(failed(t, 'roadmap.lotConflict.deposit.failed', error))
    }
    setSending(false)
  }
  return (
    <>
      <div className="rm-lc-actions">
        <button type="button" className="primary" disabled={sending || !pick} onClick={() => pick && void propose(pick)}>
          {t(sending ? 'roadmap.lotConflict.deposit.sending' : 'roadmap.lotConflict.deposit.propose')}
        </button>
      </div>
      {failure && <p className="rm-lc-warn">{failure}</p>}
      {awaiting && <Proposed t={t} title="roadmap.lotConflict.deposit.awaiting" shown={awaiting} />}
    </>
  )
}

/** A proposal in the Deck window: it reaches the draft on the operator's click alone. */
export function ReceivedProposal({
  t,
  shown,
  offered,
  idle,
  onTake
}: {
  t: TFn
  shown: ShownProposal
  /** The reading shown offers the proposed choice. */
  offered: boolean
  /** The draft may take another choice than the one it holds. */
  idle: boolean
  onTake: () => void
}): React.JSX.Element {
  const [failure, setFailure] = useState<React.ReactNode>(null)
  const dismiss = (): void => {
    setFailure(null)
    window.api.roadmapLotProposalDismiss(shown.proposal.id).catch((error: unknown) => {
      window.api.reportError('roadmap', 'a lot proposal could not be dismissed')
      setFailure(failed(t, 'roadmap.lotConflict.deposit.dismissFailed', error))
    })
  }
  return (
    <Proposed t={t} title="roadmap.lotConflict.deposit.received" shown={shown}>
      {!offered && <p className="rm-lc-warn">{t('roadmap.lotConflict.deposit.unavailable')}</p>}
      <div className="rm-lc-actions">
        <button type="button" className="btn" onClick={dismiss}>
          {t('roadmap.lotConflict.deposit.dismiss')}
        </button>
        <button type="button" className="btn" disabled={!offered || !idle} onClick={onTake}>
          {t('roadmap.lotConflict.deposit.takeUp')}
        </button>
      </div>
      {failure && <p className="rm-lc-warn">{failure}</p>}
    </Proposed>
  )
}
