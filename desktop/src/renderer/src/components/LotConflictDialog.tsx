import { useEffect, useState } from 'react'
import type { LotConflictDetailRead, RoadmapItem } from '@shared/types'
import {
  lotConflictChoices,
  lotConflictModel,
  type LotAdoptChoice,
  type LotChange,
  type LotConflictBase,
  type LotConflictBranchView,
  type LotConflictExecution,
  type LotConflictInput,
  type LotConflictLot,
  type LotConflictSnapshot,
  type LotEffectsReading,
  type LotEffectsView
} from '../../../shared/roadmap-lot-conflict'
import { conflictBadge, knownLotConflicts, type KnownLotConflicts } from '../../../shared/status-banner'
// Every string of a conflict comes from another broker or an agent: what it hides is shown.
import { revealFormatChars as reveal } from '../../../../../shared/text'
import { useT, type TFn } from '../i18n'
import { errorText, useDeck } from '../store'
import { GLYPH_ACTIONS, GLYPH_BADGES } from './icons'

type Cards = readonly RoadmapItem[]

type Reading = { key: string } & ({ detail: LotConflictDetailRead } | { failure: string })

function Wire({ value }: { value: string }): React.JSX.Element {
  return <code className="rm-lc-wire">{reveal(value)}</code>
}

function Row({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="rm-lc-row">
      <span className="rm-lc-label">{label}</span>
      <span>{children}</span>
    </div>
  )
}

function CardRef({ id, cards }: { id: string; cards: Cards }): React.JSX.Element {
  const card = cards.find((one) => one.id === id)
  if (!card) return <Wire value={id} />
  return (
    <span>
      {reveal(card.title)} <Wire value={id.slice(0, 8)} />
    </span>
  )
}

function CardList({ t, ids, cards }: { t: TFn; ids: readonly string[]; cards: Cards }): React.JSX.Element {
  if (ids.length === 0) return <span>{t('roadmap.lotConflict.none')}</span>
  return (
    <ul className="rm-lc-cards">
      {ids.map((id) => (
        <li key={id}>
          <CardRef id={id} cards={cards} />
        </li>
      ))}
    </ul>
  )
}

function Waves({ t, waves, cards }: { t: TFn; waves: LotConflictSnapshot['waves']; cards: Cards }): React.JSX.Element {
  if (waves.length === 0) return <span>{t('roadmap.lotConflict.none')}</span>
  return (
    <ol className="rm-lc-waves">
      {waves.map((wave, index) => (
        <li key={index}>
          <CardList t={t} ids={wave} cards={cards} />
        </li>
      ))}
    </ol>
  )
}

function Closure({ t, at }: { t: TFn; at: string | null }): React.JSX.Element {
  return at === null ? <span>{t('roadmap.lotConflict.openLot')}</span> : <Wire value={at} />
}

function Snapshot({ t, snapshot, cards }: { t: TFn; snapshot: LotConflictSnapshot; cards: Cards }): React.JSX.Element {
  return (
    <div className="rm-lc-snapshot">
      <Row label={t('roadmap.lotConflict.field.name')}>{reveal(snapshot.name)}</Row>
      <Row label={t('roadmap.lotConflict.field.color')}>{snapshot.color ?? t('roadmap.lotConflict.none')}</Row>
      <Row label={t('roadmap.lotConflict.field.closure')}>
        <Closure t={t} at={snapshot.closed_at} />
      </Row>
      <Row label={t('roadmap.lotConflict.field.members')}>
        <CardList t={t} ids={snapshot.members} cards={cards} />
      </Row>
      <Row label={t('roadmap.lotConflict.field.waves')}>
        <Waves t={t} waves={snapshot.waves} cards={cards} />
      </Row>
    </div>
  )
}

function Change({ t, change, cards }: { t: TFn; change: LotChange; cards: Cards }): React.JSX.Element {
  if (change === 'unknown') return <p className="rm-lc-warn">{t('roadmap.lotConflict.change.unknown')}</p>
  if (change === 'new') return <p>{t('roadmap.lotConflict.change.new')}</p>
  const { name, color, closed_at, joined, left, waves_changed } = change
  if (!name && !color && !closed_at && joined.length === 0 && left.length === 0 && !waves_changed) {
    return <p>{t('roadmap.lotConflict.change.none')}</p>
  }
  return (
    <div className="rm-lc-change">
      {name && (
        <Row label={t('roadmap.lotConflict.field.name')}>
          {reveal(name.from)} → {reveal(name.to)}
        </Row>
      )}
      {color && (
        <Row label={t('roadmap.lotConflict.field.color')}>
          {color.from ?? t('roadmap.lotConflict.none')} → {color.to ?? t('roadmap.lotConflict.none')}
        </Row>
      )}
      {closed_at && (
        <Row label={t('roadmap.lotConflict.field.closure')}>
          <Closure t={t} at={closed_at.from} /> → <Closure t={t} at={closed_at.to} />
        </Row>
      )}
      {joined.length > 0 && (
        <Row label={t('roadmap.lotConflict.change.joined')}>
          <CardList t={t} ids={joined} cards={cards} />
        </Row>
      )}
      {left.length > 0 && (
        <Row label={t('roadmap.lotConflict.change.left')}>
          <CardList t={t} ids={left} cards={cards} />
        </Row>
      )}
      {waves_changed && <p>{t('roadmap.lotConflict.change.waves')}</p>}
    </div>
  )
}

function LotTitle({ t, name, lotId }: { t: TFn; name: string | null; lotId: string }): React.JSX.Element {
  return (
    <h4>
      {name === null ? t('roadmap.lotConflict.unnamed') : reveal(name)} <Wire value={lotId.slice(0, 8)} />
    </h4>
  )
}

function Lot({ t, lot, cards }: { t: TFn; lot: LotConflictLot; cards: Cards }): React.JSX.Element {
  return (
    <section className="rm-lc-lot">
      <LotTitle t={t} name={lot.name} lotId={lot.lot_id} />
      <h5>{t('roadmap.lotConflict.base.title')}</h5>
      {lot.base === null && <p>{t('roadmap.lotConflict.base.unknown')}</p>}
      {lot.base?.kind === 'new' && <p>{t('roadmap.lotConflict.base.new')}</p>}
      {lot.base?.kind === 'known' && <Snapshot t={t} snapshot={lot.base.snapshot} cards={cards} />}
      <h5>{t('roadmap.lotConflict.principal.title')}</h5>
      {lot.purged && (
        <p className="rm-lc-warn">
          {t('roadmap.lotConflict.principal.purged')} <Wire value={lot.purged.closed_at} />
        </p>
      )}
      {lot.principal ? (
        <Snapshot t={t} snapshot={lot.principal} cards={cards} />
      ) : (
        !lot.purged && <p>{t('roadmap.lotConflict.principal.absent')}</p>
      )}
      <h5>{t('roadmap.lotConflict.change.sinceBase')}</h5>
      <Change t={t} change={lot.since_base} cards={cards} />
    </section>
  )
}

const sameBase = (one: LotConflictBase | null, other: LotConflictBase | null): boolean =>
  one?.kind === other?.kind && (one?.kind !== 'known' || (other?.kind === 'known' && one.upstream_rev === other.upstream_rev))

function Branch({
  t,
  branch,
  choice,
  lots,
  cards
}: {
  t: TFn
  branch: LotConflictBranchView
  choice: LotAdoptChoice
  lots: LotConflictLot[]
  cards: Cards
}): React.JSX.Element {
  return (
    <section className="rm-lc-branch">
      {branch.kind === 'fact' ? (
        <>
          <h4>{t('roadmap.lotConflict.branch.fact')}</h4>
          <Row label={t('roadmap.lotConflict.branch.fingerprint')}>
            <Wire value={branch.fingerprint} />
          </Row>
          <Row label={t('roadmap.lotConflict.branch.origin')}>
            {branch.origin_broker_id === null ? (
              t('roadmap.lotConflict.branch.notServed')
            ) : (
              <Wire value={branch.origin_broker_id} />
            )}
          </Row>
        </>
      ) : (
        <>
          <h4>{t('roadmap.lotConflict.branch.mutation')}</h4>
          <Row label={t('roadmap.lotConflict.branch.replica')}>
            <Wire value={branch.replica_id} />
          </Row>
          <Row label={t('roadmap.lotConflict.branch.mutationId')}>
            <Wire value={branch.mutation_id} />
          </Row>
          {branch.proposal !== 'replayed' && (
            <p className="rm-lc-warn">{t(`roadmap.lotConflict.proposal.${branch.proposal}`)}</p>
          )}
          {branch.lots.map((own) => {
            const held = lots.find((lot) => lot.lot_id === own.lot_id)
            return (
              <div key={own.lot_id}>
                <LotTitle t={t} name={own.proposed?.name ?? held?.name ?? null} lotId={own.lot_id} />
                {own.base !== null && held && !sameBase(own.base, held.base) && (
                  <p className="rm-lc-warn">{t('roadmap.lotConflict.branch.otherBase')}</p>
                )}
                <Change t={t} change={own.change} cards={cards} />
                {own.proposed && (own.change === 'new' || own.change === 'unknown') && (
                  <Snapshot t={t} snapshot={own.proposed} cards={cards} />
                )}
                {own.proposed && typeof own.change === 'object' && own.change.waves_changed && (
                  <Row label={t('roadmap.lotConflict.branch.proposedWaves')}>
                    <Waves t={t} waves={own.proposed.waves} cards={cards} />
                  </Row>
                )}
              </div>
            )
          })}
        </>
      )}
      {choice.refused.length > 0 && (
        <div className="rm-lc-refused">
          <p>{t('roadmap.lotConflict.branch.notAdoptable')}</p>
          <ul>
            {choice.refused.map((refusal) => (
              <li key={refusal}>{t(`roadmap.lotConflict.refusal.${refusal}`)}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function Execution({ t, execution, cards }: { t: TFn; execution: LotConflictExecution; cards: Cards }): React.JSX.Element {
  const { controller, relayed_by, state, interrupt_reason, sends, sends_total, last_fact } = execution
  return (
    <div className="rm-lc-execution">
      <Row label={t('roadmap.lotConflict.effects.execution')}>
        <Wire value={execution.execution_ref} />
      </Row>
      {controller === null ? (
        <Row label={t('roadmap.lotConflict.effects.originBroker')}>
          <Wire value={execution.origin_broker_id} />
        </Row>
      ) : (
        <Row label={t('roadmap.lotConflict.effects.controller')}>
          <Wire value={controller} />
        </Row>
      )}
      {relayed_by !== null && (
        <Row label={t('roadmap.lotConflict.effects.relayedBy')}>
          <Wire value={relayed_by} />
        </Row>
      )}
      <Row label={t('roadmap.lotConflict.effects.stateLabel')}>
        {t(`roadmap.lotConflict.effects.state.${state}`)}
        {interrupt_reason !== null && <> ({t(`roadmap.lotConflict.effects.interrupt.${interrupt_reason}`)})</>}
      </Row>
      {sends.length < sends_total && (
        <p className="rm-lc-warn">
          {t('roadmap.lotConflict.effects.sendsCut')} <code>{`${sends.length}/${sends_total}`}</code>
        </p>
      )}
      <ul className="rm-lc-sends">
        {sends.map((send) => (
          <li key={`${send.card_id} ${send.operation_id}`}>
            <CardRef id={send.card_id} cards={cards} /> <Wire value={send.operation_id} />{' '}
            <span>{t(`roadmap.lotConflict.effects.${send.claimed ? 'claimed' : 'unclaimed'}`)}</span>{' '}
            <span>{t(`roadmap.lotConflict.effects.${send.settled ? 'settled' : 'unsettled'}`)}</span>
          </li>
        ))}
      </ul>
      <Row label={t('roadmap.lotConflict.effects.lastSeen')}>
        {t(`roadmap.lotConflict.effects.fact.${last_fact.kind}`)} <code>#{last_fact.seq}</code>{' '}
        {last_fact.received_at === null ? t('roadmap.lotConflict.effects.noDate') : <Wire value={last_fact.received_at} />}
      </Row>
    </div>
  )
}

function Effects({ t, view, lots, cards }: { t: TFn; view: LotEffectsView; lots: LotConflictLot[]; cards: Cards }): React.JSX.Element {
  return (
    <section className="rm-lc-effects">
      <h3>{t('roadmap.lotConflict.effects.title')}</h3>
      <p className="rm-lc-note">{t('roadmap.lotConflict.effects.principalOnly')}</p>
      {view.kind !== 'read' ? (
        <p className="rm-lc-warn">{t(`roadmap.lotConflict.effects.${view.kind}`)}</p>
      ) : (
        <>
          {view.truncated && (
            <p className="rm-lc-warn">
              {t('roadmap.lotConflict.effects.truncated')}{' '}
              <code>{`${view.lots.reduce((sum, lot) => sum + lot.executions.length, 0)}/${view.executions_total}`}</code>
            </p>
          )}
          {view.unreadable > 0 && (
            <p className="rm-lc-warn">
              {t('roadmap.lotConflict.effects.unreadableEntries')} <code>{view.unreadable}</code>
            </p>
          )}
          {view.executions_total === 0 && view.unreadable === 0 && <p>{t('roadmap.lotConflict.effects.none')}</p>}
          {view.lots.map((own) => (
            <div key={own.lot_id}>
              <LotTitle t={t} name={lots.find((lot) => lot.lot_id === own.lot_id)?.name ?? null} lotId={own.lot_id} />
              {own.executions.map((execution) => (
                <Execution
                  key={`${execution.origin_broker_id} ${execution.execution_ref}`}
                  t={t}
                  execution={execution}
                  cards={cards}
                />
              ))}
            </div>
          ))}
        </>
      )}
    </section>
  )
}

function Conflict({
  t,
  input,
  effects,
  cards
}: {
  t: TFn
  input: LotConflictInput
  effects: LotEffectsReading
  cards: Cards
}): React.JSX.Element {
  const model = lotConflictModel(input, effects)
  const { adopt } = lotConflictChoices(model)
  return (
    <>
      <Row label={t('roadmap.lotConflict.conflictId')}>
        <Wire value={model.conflict_id} />
      </Row>
      <Row label={t('roadmap.lotConflict.stateLabel')}>{t(`roadmap.lotConflict.state.${model.state}`)}</Row>
      {input.merged_into !== null && (
        <Row label={t('roadmap.lotConflict.mergedInto')}>
          <Wire value={input.merged_into} />
        </Row>
      )}
      {input.resolution_id !== null && (
        <Row label={t('roadmap.lotConflict.resolutionId')}>
          <Wire value={input.resolution_id} />
        </Row>
      )}
      {model.unreadable > 0 && (
        <p className="rm-lc-warn">
          {t('roadmap.lotConflict.unreadableEntries')} <code>{model.unreadable}</code>
        </p>
      )}
      <h3>{t('roadmap.lotConflict.reasons')}</h3>
      <ul>
        {model.reasons.map((reason) => (
          <li key={reason}>{t(`roadmap.lotConflict.reason.${reason}`)}</li>
        ))}
      </ul>
      <h3>{t('roadmap.lotConflict.lots')}</h3>
      {model.lots.map((lot) => (
        <Lot key={lot.lot_id} t={t} lot={lot} cards={cards} />
      ))}
      <h3>{t('roadmap.lotConflict.branches')}</h3>
      {model.branches.map((branch, index) => (
        <Branch key={index} t={t} branch={branch} choice={adopt[index]!} lots={model.lots} cards={cards} />
      ))}
      <Effects t={t} view={model.effects} lots={model.lots} cards={cards} />
    </>
  )
}

function Detail({ t, detail, cards }: { t: TFn; detail: LotConflictDetailRead; cards: Cards }): React.JSX.Element {
  if (detail.kind === 'read') return <Conflict t={t} input={detail.input} effects={detail.effects} cards={cards} />
  return <p className="rm-lc-state">{t(`roadmap.lotConflict.detail.${detail.kind}`)}</p>
}

function LotConflictDialog({
  known,
  cards,
  onClose
}: {
  known: KnownLotConflicts
  cards: Cards
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const [chosen, setChosen] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const [reading, setReading] = useState<Reading | null>(null)
  const selected = chosen ?? known.entries[0]?.conflict_id ?? null
  const revision = known.entries.find((entry) => entry.conflict_id === selected)?.revision ?? null
  const key = JSON.stringify([selected, revision, nonce])

  // A conflict being read stays the one read when the list moves under it.
  useEffect(() => {
    if (chosen === null && selected !== null) setChosen(selected)
  }, [chosen, selected])

  useEffect(() => {
    if (selected === null) return
    let live = true
    window.api.roadmapLotConflict(selected).then(
      (detail) => {
        if (live) setReading({ key, detail })
      },
      (e: unknown) => {
        if (!live) return
        // The error may quote the broker, and a paired phone reads the journal: its words stay on screen.
        window.api.reportError('roadmap', 'a lot conflict could not be read')
        setReading({ key, failure: errorText(e) })
      }
    )
    return () => {
      live = false
    }
  }, [key])

  // Capture phase: one Escape closes this layer alone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const current = reading?.key === key ? reading : null

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal rm-lc-modal" onMouseDown={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h2>{t('roadmap.lotConflict.title')}</h2>
          <button type="button" className="btn btn-sm" disabled={selected === null} onClick={() => setNonce((n) => n + 1)}>
            {GLYPH_ACTIONS.refresh} {t('roadmap.lotConflict.reread')}
          </button>
          <button type="button" className="icon-btn" title={t('common.close')} aria-label={t('common.close')} onClick={onClose}>
            {GLYPH_ACTIONS.close}
          </button>
        </header>
        {known.partial && <p className="rm-lc-warn">{t('roadmap.lotConflict.listPartial')}</p>}
        {known.entries.length > 0 && (known.entries.length > 1 || known.entries[0]!.conflict_id !== selected) && (
          <ul className="rm-lc-list">
            {known.entries.map(({ conflict_id }) => (
              <li key={conflict_id}>
                <button
                  type="button"
                  className="btn btn-sm rm-lc-pick"
                  aria-pressed={conflict_id === selected}
                  onClick={() => setChosen(conflict_id)}
                >
                  <Wire value={conflict_id} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="rm-lc-body">
          {selected !== null && current === null && <p className="rm-lc-state">{t('roadmap.lotConflict.loading')}</p>}
          {current && 'failure' in current && (
            <p className="rm-lc-warn">
              {t('roadmap.lotConflict.readFailed')} <span>{reveal(current.failure)}</span>
            </p>
          )}
          {current && 'detail' in current && <Detail t={t} detail={current.detail} cards={cards} />}
        </div>
      </div>
    </div>
  )
}

export function LotConflictEntry({ items }: { items: readonly RoadmapItem[] }): React.JSX.Element {
  const t = useT()
  const roadmapSync = useDeck((s) => s.roadmapSync)
  const [open, setOpen] = useState(false)
  const known = knownLotConflicts(roadmapSync)
  const badge = conflictBadge(0, { lots: known.entries.length, partial: known.partial })
  return (
    <>
      {badge !== null && (
        <button type="button" className="btn rm-lc-open" onClick={() => setOpen(true)}>
          {GLYPH_BADGES.scales} {t('roadmap.lotConflict.button')} <span className="rm-badge">{badge}</span>
        </button>
      )}
      {open && <LotConflictDialog known={known} cards={items} onClose={() => setOpen(false)} />}
    </>
  )
}
