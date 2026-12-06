import { Fragment, useEffect } from 'react'
import type { RoadmapLotOfflineView, RoadmapSyncStatus } from '@shared/types'
import {
  releasedCards,
  lotSnapshotChange,
  type LotConflictChoices,
  type LotConflictModel
} from '../../../shared/roadmap-lot-conflict'
// Every string of a conflict comes from another broker or an agent: what it hides is shown.
import { revealFormatChars as reveal } from '../../../../../shared/text'
import { useT, type TFn } from '../i18n'
import {
  EMPTY_LOT_DRAFT,
  lotBranchKey,
  lotSeen,
  sameLotSeen,
  useLotDrafts,
  type LotComposed,
  type LotDraft,
  type LotDraftChoice,
  type LotDraftResult
} from '../lot-resolution-drafts'
import { errorText, useDeck } from '../store'
import { BranchNumber, CardList, Change, changeKinds, LotTitle, Row, Snapshot, Waves, Wire, type Cards } from './lot-conflict-parts'
import { ProposeToDeck, ReceivedProposal, useLotProposals, type ShownProposal } from './lot-proposals'

export interface LotDialogMoves {
  reread: () => void
  select: (conflictId: string) => void
  listed: readonly string[]
}

interface Option {
  value: string
  label: string
  choice: LotDraftChoice
  branch: number | null
  refused: LotConflictChoices['adopt'][number]['refused'] | NonNullable<LotConflictChoices['keep_refused']>[]
  stranded: string[]
  color_kept: string[]
  closure: string[]
}

const LABELS = {
  keep: 'roadmap.lotConflict.resolve.keep',
  adopt: 'roadmap.lotConflict.resolve.adopt',
  new_lot: 'roadmap.lotConflict.resolve.newLot'
} satisfies Record<LotDraftChoice['kind'], string>

function options(model: LotConflictModel, choices: LotConflictChoices): Option[] {
  const none = { stranded: [], color_kept: [], closure: [] }
  const keep: Option = {
    value: 'keep',
    label: LABELS.keep,
    choice: { kind: 'keep' },
    branch: null,
    refused: choices.keep_refused ? [choices.keep_refused] : [],
    ...none
  }
  return [
    keep,
    ...choices.adopt.flatMap(({ branch, refused, stranded, transfers, color_kept, closure }): Option[] => {
      const key = lotBranchKey(model.branches[branch]!)
      const adopt: Option = {
        value: `adopt:${branch}`,
        label: LABELS.adopt,
        choice: { kind: 'adopt', branch: key },
        branch,
        refused,
        stranded,
        color_kept,
        closure
      }
      if (transfers.length === 0) return [adopt]
      const moved: Option = {
        ...adopt,
        value: `new_lot:${branch}`,
        label: LABELS.new_lot,
        choice: { kind: 'new_lot', branch: key },
        stranded: []
      }
      return [adopt, moved]
    })
  ]
}

const sameChoice = (one: LotDraftChoice | null, other: LotDraftChoice): boolean =>
  one?.kind === other.kind && (one.kind === 'keep' || (other.kind !== 'keep' && one.branch === other.branch))

const takeable = (option: Option): boolean => option.refused.length === 0 && option.stranded.length === 0

function LotNames({ ids, model }: { ids: readonly string[]; model: LotConflictModel }): React.JSX.Element {
  return (
    <>
      {ids.map((id) => {
        const name = model.lots.find((lot) => lot.lot_id === id)?.name
        return (
          <span key={id}>
            {' '}
            {name != null && reveal(name)} <Wire value={id.slice(0, 8)} />
          </span>
        )
      })}
    </>
  )
}

function OptionName({ t, option, model }: { t: TFn; option: Option; model: LotConflictModel }): React.JSX.Element {
  const branch = option.branch === null ? null : model.branches[option.branch]!
  return (
    <>
      {t(option.label)}
      {option.branch !== null && (
        <>
          {' '}
          <BranchNumber n={option.branch + 1} />
        </>
      )}
      {branch?.kind === 'mutation' && (
        <>
          {' '}
          <Wire value={branch.replica_id} /> <Wire value={branch.mutation_id} />
        </>
      )}
      {branch?.kind === 'fact' && (
        <>
          {' '}
          <Wire value={branch.fingerprint} />
        </>
      )}
    </>
  )
}

function BranchKinds({
  t,
  branch,
  model
}: {
  t: TFn
  branch: LotConflictModel['branches'][number]
  model: LotConflictModel
}): React.JSX.Element | null {
  if (branch.kind !== 'mutation') return null
  return (
    <li className="rm-lc-kinds">
      {branch.lots.map((own) => {
        const name = own.proposed?.name ?? model.lots.find((lot) => lot.lot_id === own.lot_id)?.name ?? null
        const label = `${name === null ? t('roadmap.lotConflict.unnamed') : reveal(name)} ${own.lot_id.slice(0, 8)}`
        return (
          <Row key={own.lot_id} label={label}>
            {changeKinds(own.change)
              .map((kind) => t(`roadmap.lotConflict.kind.${kind}`))
              .join(', ')}
          </Row>
        )
      })}
    </li>
  )
}

function Choice({
  t,
  option,
  model,
  checked,
  locked,
  onPick
}: {
  t: TFn
  option: Option
  model: LotConflictModel
  checked: boolean
  locked: boolean
  onPick: () => void
}): React.JSX.Element {
  return (
    <li className="rm-lc-choice">
      <label>
        <input
          type="radio"
          name="lot-resolution"
          value={option.value}
          checked={checked}
          disabled={locked || !takeable(option)}
          onChange={onPick}
        />
        <span>
          <OptionName t={t} option={option} model={model} />
        </span>
      </label>
      {option.refused.length > 0 && (
        <ul className="rm-lc-refused">
          {option.refused.map((reason) => (
            <li key={reason}>{t(`roadmap.lotConflict.refusal.${reason}`)}</li>
          ))}
        </ul>
      )}
      {option.stranded.length > 0 && (
        <p className="rm-lc-refused">
          {t('roadmap.lotConflict.resolve.stranded')}
          <LotNames ids={option.stranded} model={model} />
        </p>
      )}
      {option.color_kept.length > 0 && (
        <p className="rm-lc-note">
          {t('roadmap.lotConflict.resolve.colorKept')}
          <LotNames ids={option.color_kept} model={model} />
        </p>
      )}
      {option.closure.length > 0 && (
        <p className="rm-lc-note">
          {t('roadmap.lotConflict.resolve.closure')}
          <LotNames ids={option.closure} model={model} />
        </p>
      )}
    </li>
  )
}

function Composition({ t, composed, cards }: { t: TFn; composed: LotComposed; cards: Cards }): React.JSX.Element {
  const { writes, restored } = composed
  const released = releasedCards(writes, restored)
  return (
    <div className="rm-lc-preview">
      <h4>{t('roadmap.lotConflict.resolve.preview')}</h4>
      {writes.length === 0 && restored.length === 0 && <p>{t('roadmap.lotConflict.resolve.nothingWritten')}</p>}
      {writes.map(({ lot_id, before, after }) => {
        const change = lotSnapshotChange(before, after)
        return (
          <section key={lot_id} className="rm-lc-lot">
            <LotTitle t={t} name={before?.name ?? after.name} lotId={lot_id} />
            <Change t={t} change={change} cards={cards} />
            {typeof change === 'object' && change.waves_changed && (
              <Row label={t('roadmap.lotConflict.resolve.finalWaves')}>
                <Waves t={t} waves={after.waves} cards={cards} />
              </Row>
            )}
            {before === null && <Snapshot t={t} snapshot={after} cards={cards} />}
          </section>
        )
      })}
      {restored.length > 0 && (
        <>
          <h5>{t('roadmap.lotConflict.resolve.restored')}</h5>
          {restored.map(({ lot_id, members }) => (
            <Row key={lot_id} label={lot_id.slice(0, 8)}>
              <CardList t={t} ids={members} cards={cards} />
            </Row>
          ))}
        </>
      )}
      {released.length > 0 && (
        <>
          <h5>{t('roadmap.lotConflict.resolve.released')}</h5>
          <CardList t={t} ids={released} cards={cards} />
        </>
      )}
    </div>
  )
}

function Outcome({
  t,
  result,
  unanswered,
  model,
  cards,
  moves
}: {
  t: TFn
  result: LotDraftResult
  unanswered: boolean
  model: LotConflictModel
  cards: Cards
  moves: LotDialogMoves
}): React.JSX.Element | null {
  // A recorded decision is told from the broker status, which follows it, and not from this answer.
  if (result.ok) {
    return result.outcome === 'resolved' ? <p className="rm-lc-state">{t('roadmap.lotConflict.resolve.resolved')}</p> : null
  }
  const said = (key: string): React.JSX.Element => <p className="rm-lc-warn">{t(`roadmap.lotConflict.resolve.${key}`)}</p>
  switch (result.code) {
    case 'no_answer':
      return said('noAnswer')
    case 'preview_unknown':
      // A send that may have left is told by the standing warning instead.
      return unanswered ? null : said('previewGone')
    case 'moved_since_read':
      return said('moved')
    case 'branch_gone':
      return said('branchGone')
    case 'rejected':
      return (
        <p className="rm-lc-warn">
          {t('roadmap.lotConflict.resolve.rejected')} <span>{reveal(errorText(result.error))}</span>
        </p>
      )
    case 'composition': {
      const { refusal } = result
      return (
        <div className="rm-lc-warn">
          <p>
            {t('roadmap.lotConflict.resolve.notComposed')} {t(`roadmap.lotConflict.composition.${refusal.code}`)}
          </p>
          {'reasons' in refusal && (
            <ul>
              {refusal.reasons.map((reason) => (
                <li key={reason}>{t(`roadmap.lotConflict.refusal.${reason}`)}</li>
              ))}
            </ul>
          )}
          {'lot_ids' in refusal && (
            <p>
              <LotNames ids={refusal.lot_ids} model={model} />
            </p>
          )}
          {'card_ids' in refusal && <CardList t={t} ids={refusal.card_ids} cards={cards} />}
        </div>
      )
    }
    default: {
      const reasons = 'reasons' in result ? result.reasons : undefined
      const revision = 'revision' in result ? result.revision : undefined
      const merged = 'merged_into' in result ? result.merged_into : undefined
      return (
        <div className="rm-lc-warn">
          <p>
            {t('roadmap.lotConflict.resolve.refused')} {t(`roadmap.lotConflict.failure.${result.code}`)}
            {result.code === 'refused' && <code> HTTP {result.status}</code>}
          </p>
          {reasons && (
            <ul>
              {reasons.map((reason, index) => (
                <li key={index}>{t(`roadmap.lotConflict.reason.${reason}`)}</li>
              ))}
            </ul>
          )}
          {revision !== undefined && (
            <p>
              {t('roadmap.lotConflict.resolve.principalRevision')} <code>{revision}</code>
            </p>
          )}
          {merged !== undefined &&
            (moves.listed.includes(merged) ? (
              <button type="button" className="btn btn-sm" onClick={() => moves.select(merged)}>
                {t('roadmap.lotConflict.resolve.mergedInto')}
              </button>
            ) : (
              <p>
                {t('roadmap.lotConflict.mergedInto')} <Wire value={merged} />
              </p>
            ))}
        </div>
      )
    }
  }
}

function held(status: RoadmapSyncStatus, conflictId: string): RoadmapLotOfflineView['resolutions'] {
  const offline = typeof status.lot_offline === 'object' ? status.lot_offline : null
  return offline?.resolutions.filter((one) => one.conflict_id === conflictId) ?? []
}

export function LotResolutionPanel({
  model,
  choices,
  cards,
  moves
}: {
  model: LotConflictModel
  choices: LotConflictChoices
  cards: Cards
  moves: LotDialogMoves
}): React.JSX.Element {
  const t = useT()
  const status = useDeck((s) => s.roadmapSync.status)
  const remote = useDeck((s) => s.remote)
  const proposal = useLotProposals().find((one) => one.conflict_id === model.conflict_id)
  const draft: LotDraft = useLotDrafts((s) => s.drafts[model.conflict_id]) ?? EMPTY_LOT_DRAFT
  const { choose, observe, compose, sign, follow } = useLotDrafts.getState()
  const seen = lotSeen(model)
  const { composed, unanswered, busy, result, sent } = draft

  useEffect(() => {
    observe(model)
  }, [model.conflict_id, seen.revision, seen.facts_seq, composed])

  const resolutions = held(status, model.conflict_id)
  const offline = typeof status.lot_offline === 'object' ? status.lot_offline : null
  const whole = offline !== null && offline.resolutions.length >= offline.resolutions_total
  const heldKey = JSON.stringify(resolutions.map((one) => [one.resolution_id, one.state]))
  useEffect(() => {
    if (follow(model.conflict_id, resolutions, whole) === 'reread') moves.reread()
  }, [model.conflict_id, heldKey, whole, sent?.resolution_id])

  const all = options(model, choices)
  const picked = all.find((option) => sameChoice(draft.choice, option.choice))
  const shown = composed && (unanswered || sameLotSeen(composed.seen, seen)) ? composed : null
  const then = (said: Promise<'reread' | 'done'>): void => void said.then((next) => next === 'reread' && moves.reread())
  const open = model.state === 'open'
  // Until the status names the decision just recorded, a line it still holds is an older one.
  const unreported = sent?.phase === 'unreported' && !resolutions.some((one) => one.resolution_id === sent.resolution_id)
  const told = unreported ? [] : resolutions
  const waiting = open && (unreported || resolutions.some((one) => one.state === 'pending'))
  const locked = busy !== null || unanswered || waiting
  const pendingLine = (key: string): React.JSX.Element => (
    <p key={key} className="rm-lc-state">
      {t('roadmap.lotConflict.resolve.pending')} {t('roadmap.lotConflict.resolve.notWithdrawable')}
    </p>
  )
  const proposed = proposal && all.find((option) => sameChoice(proposal.choice, option.choice))
  const received: ShownProposal | null = proposal
    ? {
        proposal,
        name: proposed ? <OptionName t={t} option={proposed} model={model} /> : t(LABELS[proposal.choice.kind]),
        moved: !sameLotSeen(proposal.seen, seen)
      }
    : null

  return (
    <section className="rm-lc-resolve">
      <h3>{t('roadmap.lotConflict.resolve.title')}</h3>
      {open && unreported && pendingLine('recorded')}
      {told.map((one) =>
        one.state === 'pending' ? (
          open && pendingLine(one.resolution_id)
        ) : (
          <Fragment key={one.resolution_id}>
            <p className="rm-lc-warn">
              {t('roadmap.lotConflict.resolve.shareRefused')} {one.code !== null && t(`roadmap.lotConflict.failure.${one.code}`)}
            </p>
            {open && <p className="rm-lc-note">{t('roadmap.lotConflict.resolve.afterRefusal')}</p>}
          </Fragment>
        )
      )}
      {sent?.phase === 'settled' && <p className="rm-lc-state">{t('roadmap.lotConflict.resolve.sent')}</p>}
      {!remote && received && (
        <ReceivedProposal
          key={received.proposal.id}
          t={t}
          shown={received}
          offered={proposed !== undefined && takeable(proposed)}
          idle={!locked && !sameChoice(draft.choice, received.proposal.choice)}
          onTake={() => choose(model.conflict_id, received.proposal.choice)}
        />
      )}
      <ul className="rm-lc-choices">
        {all.map((option, index) => (
          <Fragment key={option.value}>
            <Choice
              t={t}
              option={option}
              model={model}
              checked={option === picked}
              locked={locked}
              onPick={() => choose(model.conflict_id, option.choice)}
            />
            {option.branch !== null && all[index + 1]?.branch !== option.branch && (
              <BranchKinds t={t} branch={model.branches[option.branch]!} model={model} />
            )}
          </Fragment>
        ))}
      </ul>
      {remote ? (
        <ProposeToDeck
          key={model.conflict_id}
          t={t}
          conflictId={model.conflict_id}
          pick={picked && takeable(picked) && !waiting ? picked.choice : null}
          seen={seen}
          awaiting={open && !waiting ? received : null}
        />
      ) : (
        <>
          <div className="rm-lc-actions">
            <button
              type="button"
              className="btn"
              disabled={locked || !picked || !takeable(picked)}
              onClick={() => then(compose(model))}
            >
              {t(busy === 'composing' ? 'roadmap.lotConflict.resolve.composing' : 'roadmap.lotConflict.resolve.compose')}
            </button>
          </div>
          {shown && (
            <>
              <Composition t={t} composed={shown} cards={cards} />
              <div className="rm-lc-actions">
                <button
                  type="button"
                  className={unanswered ? 'btn' : 'primary'}
                  disabled={busy !== null}
                  onClick={() => then(sign(model.conflict_id, resolutions))}
                >
                  {t(
                    busy === 'signing'
                      ? 'roadmap.lotConflict.resolve.signing'
                      : unanswered
                        ? 'roadmap.lotConflict.resolve.resend'
                        : 'roadmap.lotConflict.resolve.sign'
                  )}
                </button>
              </div>
            </>
          )}
          {result && <Outcome t={t} result={result} unanswered={unanswered} model={model} cards={cards} moves={moves} />}
          {unanswered && <p className="rm-lc-warn">{t('roadmap.lotConflict.resolve.unanswered')}</p>}
        </>
      )}
    </section>
  )
}
