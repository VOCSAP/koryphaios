import type { RoadmapItem } from '@shared/types'
import type { LotChange, LotConflictBranchQueue, LotConflictSnapshot } from '../../../shared/roadmap-lot-conflict'
// Every string of a conflict comes from another broker or an agent: what it hides is shown.
import { revealFormatChars as reveal } from '../../../../../shared/text'
import type { TFn } from '../i18n'
import { lotWhen } from '../lot-when'
import { useDeck } from '../store'

export type Cards = readonly RoadmapItem[]

/** The name of the machine this Deck runs on, or the words that stand for it while none is known. */
export function useDeckHost(t: TFn): string {
  return useDeck((s) => s.roadmapSync.host) || t('roadmap.lot.thisMachine')
}

export function Wire({ value }: { value: string }): React.JSX.Element {
  return <code className="rm-lc-wire">{reveal(value)}</code>
}

export function Row({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="rm-lc-row">
      <span className="rm-lc-label">{label}</span>
      <span>{children}</span>
    </div>
  )
}

export function CardRef({ id, cards }: { id: string; cards: Cards }): React.JSX.Element {
  const card = cards.find((one) => one.id === id)
  if (!card) return <Wire value={id} />
  return (
    <span>
      {reveal(card.title)} <Wire value={id.slice(0, 8)} />
    </span>
  )
}

export function CardList({ t, ids, cards }: { t: TFn; ids: readonly string[]; cards: Cards }): React.JSX.Element {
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

export function Waves({ t, waves, cards }: { t: TFn; waves: LotConflictSnapshot['waves']; cards: Cards }): React.JSX.Element {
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

export function When({ at }: { at: string }): React.JSX.Element {
  const locale = useDeck((s) => s.config?.locale) || undefined
  return <span>{reveal(lotWhen(at, locale))}</span>
}

export function Closure({ t, at }: { t: TFn; at: string | null }): React.JSX.Element {
  return at === null ? <span>{t('roadmap.lotConflict.openLot')}</span> : <When at={at} />
}

export function Snapshot({ t, snapshot, cards }: { t: TFn; snapshot: LotConflictSnapshot; cards: Cards }): React.JSX.Element {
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

export function Change({ t, change, cards }: { t: TFn; change: LotChange; cards: Cards }): React.JSX.Element {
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

export function QueueChange({ t, queue, cards }: { t: TFn; queue: LotConflictBranchQueue; cards: Cards }): React.JSX.Element {
  return (
    <div className="rm-lc-change">
      <h5>{t('roadmap.lotConflict.branch.defaultQueue')}</h5>
      {queue.entering.length > 0 && (
        <Row label={t('roadmap.lotConflict.branch.queueEntering')}>
          <CardList t={t} ids={queue.entering} cards={cards} />
        </Row>
      )}
      {queue.leaving.length > 0 && (
        <Row label={t('roadmap.lotConflict.branch.queueLeaving')}>
          <CardList t={t} ids={queue.leaving} cards={cards} />
        </Row>
      )}
    </div>
  )
}

export type LotChangeKind = 'name' | 'color' | 'closure' | 'joined' | 'left' | 'waves' | 'new' | 'unknown' | 'none'

export function changeKinds(change: LotChange): LotChangeKind[] {
  if (change === 'new' || change === 'unknown') return [change]
  const kinds: LotChangeKind[] = []
  if (change.name) kinds.push('name')
  if (change.color) kinds.push('color')
  if (change.closed_at) kinds.push('closure')
  if (change.joined.length > 0) kinds.push('joined')
  if (change.left.length > 0) kinds.push('left')
  if (change.waves_changed) kinds.push('waves')
  return kinds.length === 0 ? ['none'] : kinds
}

export function BranchNumber({ n }: { n: number }): React.JSX.Element {
  return <Wire value={`#${n}`} />
}

export function LotTitle({ t, name, lotId }: { t: TFn; name: string | null; lotId: string }): React.JSX.Element {
  return (
    <h4>
      {name === null ? t('roadmap.lotConflict.unnamed') : reveal(name)} <Wire value={lotId.slice(0, 8)} />
    </h4>
  )
}
