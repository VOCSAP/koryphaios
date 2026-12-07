import { Fragment } from 'react'
import type { RoadmapItem } from '@shared/types'
import {
  lotCardStands,
  rankAnchor,
  writtenRank,
  type LotChange,
  type LotConflictBranchQueue,
  type LotConflictRankOp,
  type LotConflictSnapshot,
  type LotResolutionCard
} from '../../../shared/roadmap-lot-conflict'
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

/** Reads a card where the resolution reads it, to strike what adopting leaves out. */
export type CardReader = (id: string) => LotResolutionCard | undefined

const rankPlace = (rank: LotConflictRankOp): 'before' | 'after' | 'with' | 'start' | 'end' =>
  rank.op === 'join' ? 'with' : 'before' in rank ? 'before' : 'after' in rank ? 'after' : rank.at

function Ranked({ id, left, cards }: { id: string; left: boolean; cards: Cards }): React.JSX.Element {
  if (!left) return <CardRef id={id} cards={cards} />
  return (
    <s className="rm-lc-dropped">
      <CardRef id={id} cards={cards} />
    </s>
  )
}

// A card the resolution cannot read gets adopting refused (`card_unknown`): nothing of that rank is struck, its id is shown.
function RankOp({ t, rank, cards, read }: { t: TFn; rank: LotConflictRankOp; cards: Cards; read: CardReader }): React.JSX.Element {
  const anchor = rankAnchor(rank)
  const standing = rank.ids.filter((id) => lotCardStands(read(id)))
  const refused =
    rank.ids.some((id) => read(id) === undefined) || (anchor !== undefined && standing.length > 0 && read(anchor) === undefined)
  const skipped = !refused && writtenRank(rank, read) === null
  const left = (id: string): boolean => !refused && (skipped || !standing.includes(id))
  return (
    <li>
      {rank.ids.map((id, index) => (
        <Fragment key={id}>
          {index > 0 && ', '}
          <Ranked id={id} left={left(id)} cards={cards} />
        </Fragment>
      ))}
      {' → '}
      <span className="rm-lc-note">{t(`roadmap.lotConflict.branch.rank.${rankPlace(rank)}`)}</span>
      {anchor !== undefined && (
        <>
          {' '}
          <Ranked id={anchor} left={skipped && read(anchor) !== undefined} cards={cards} />
        </>
      )}
      {rank.ids.some(left) && <span className="rm-lc-note"> {t('roadmap.lotConflict.branch.rank.dropped')}</span>}
    </li>
  )
}

export function QueueChange({
  t,
  queue,
  cards,
  read
}: {
  t: TFn
  queue: LotConflictBranchQueue
  cards: Cards
  read: CardReader
}): React.JSX.Element {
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
      {queue.ranks && queue.ranks.length > 0 && (
        <Row label={t('roadmap.lotConflict.branch.queueRanks')}>
          <ol className="rm-lc-ranks">
            {queue.ranks.map((rank, index) => (
              <RankOp key={index} t={t} rank={rank} cards={cards} read={read} />
            ))}
          </ol>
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
