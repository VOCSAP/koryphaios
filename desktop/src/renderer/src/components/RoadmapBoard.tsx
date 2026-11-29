import type { RoadmapItem, RoadmapLot, RoadmapPriority, RoadmapStatus } from '@shared/types'
import { isRoadmapLocked } from '@shared/workflow'
import { lotColorOf, namedLotOf } from '../lot-lane'
import { AgentStopControls } from './AgentStopControls'
import { GLYPH_BADGES } from './icons'
import { KIND_ICONS, RoadmapItemId } from './RoadmapItemModal'
import { useDeck } from '../store'
import { type TFn } from '../i18n'

// Card 3b0fda5f: the kanban board, extracted out of RoadmapView.tsx so it can
// sit next to the new filter panel/chips without RoadmapView itself growing
// further. Receives an ALREADY-FILTERED `items` prop (RoadmapView/roadmap-
// data.ts own the unfiltered list and the filter criteria) -- this component
// has no way to reach past what it was handed, by construction.

/** Column order of the board; 'archived' joins only when the toggle is on. */
export const BOARD_COLUMNS: RoadmapStatus[] = ['idea', 'planned', 'in_progress', 'done']
const PRIORITY_RANK: Record<RoadmapPriority, number> = { must: 0, should: 1, could: 2, wont: 3 }

function BoardCard({
  item,
  lots,
  onOpen,
  onMenu,
  onPrio,
  onDragStart,
  onDragEnd,
  t
}: {
  item: RoadmapItem
  lots: readonly RoadmapLot[]
  onOpen: () => void
  onMenu: (x: number, y: number) => void
  onPrio: (x: number, y: number) => void
  onDragStart: (e: React.DragEvent) => void
  onDragEnd: () => void
  t: TFn
}): React.JSX.Element {
  const locked = isRoadmapLocked(item)
  // Offline replica: the card diverged from the upstream, or its lock is
  // contested there. Both are rings on the card itself, not badges only: the
  // operator must see them while scanning a column, not after opening one.
  const conflicted = item.sync_state === 'conflict'
  const contested = item.lock_scope === 'contested'
  const openConflict = useDeck((s) => s.openRoadmapConflict)
  // Card 99d3a9eb, AC2: the priority chip's setPriority() write needs the
  // same gate as every other write path on this card -- reused below for
  // both the drag guard (arbitrage 2) and the chip's click guard.
  const closed = item.status === 'done' || item.status === 'archived'
  // A closed card (done or archived) does not drag to another column.
  const draggable = !locked && !closed
  const stateTitle = conflicted
    ? t('roadmap.sync.conflictHint')
    : contested
      ? t('roadmap.sync.contestedHint', { name: item.locked_by ?? '' })
      : item.lock_scope === 'remote'
        ? t('roadmap.sync.remoteLockHint', { name: item.locked_by ?? '' })
        : locked
          ? t('roadmap.lockedHint')
          : undefined
  const lotId = namedLotOf(item)
  const lot = lotId === null ? undefined : lots.find((l) => l.id === lotId)
  const lotColor = lotColorOf(item, lots)
  return (
    <button
      className={`rm-card${lotColor !== null ? ' rm-card-lot' : ''}${locked ? ' rm-card-locked' : ''}${item.status === 'archived' ? ' rm-card-archived' : ''}${conflicted ? ' rm-card-conflict' : ''}${contested ? ' rm-card-contested' : ''}`}
      style={lotColor !== null ? ({ '--lot-color': `var(--lot-${lotColor})` } as React.CSSProperties) : undefined}
      draggable={draggable}
      onDragStart={draggable ? onDragStart : undefined}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onMenu(e.clientX, e.clientY)
      }}
      title={stateTitle}
    >
      <span className="rm-card-head">
        {/* Priority quick-switch (K7): the chip opens a styled dropdown, no
            detail view needed. A span, not a button (nested buttons are
            invalid inside the card button). */}
        <span
          className={`rm-prio-chip rm-prio-${item.priority}${locked || closed ? ' rm-prio-chip-inert' : ''}`}
          role={locked || closed ? undefined : 'button'}
          title={
            locked || closed
              ? t(`roadmap.priority.${item.priority}`)
              : `${t(`roadmap.priority.${item.priority}`)} — ${t('roadmap.prioPick')}`
          }
          onClick={(e) => {
            e.stopPropagation()
            // Card 99d3a9eb, AC2: same gate as every other write path on a
            // closed/locked card -- this chip was the one entry point that
            // had none, a click straight on the card (not via right-click).
            if (locked || closed) return
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            onPrio(r.left, r.bottom + 4)
          }}
        >
          <span className="rm-prio-dot" />
        </span>
        <span className="rm-kind" title={t(`roadmap.kind.${item.kind}`)}>
          {KIND_ICONS[item.kind]}
        </span>
        <span className="rm-title">{item.title}</span>
      </span>
      <span className="rm-badges">
        {/* Short id first, Trello card-number position: the operator reads the
            board but agents address cards by id, so the link has to be on the
            miniature, not only in the detail modal. */}
        <RoadmapItemId item={item} t={t} />
        {lot && (
          <span className="rm-badge rm-badge-lot" title={t('roadmap.lot.badgeTitle', { name: lot.name })}>
            {lot.name}
          </span>
        )}
        <span className={`rm-badge rm-badge-value-${item.value}`}>
          {t('roadmap.value')}: {t(`roadmap.level.${item.value}`)}
        </span>
        <span className={`rm-badge rm-badge-effort-${item.effort}`}>
          {t('roadmap.effort')}: {t(`roadmap.level.${item.effort}`)}
        </span>
        {item.queue !== null && (
          <span className="rm-badge rm-badge-queue" title={t('roadmap.queueSection')}>
            {GLYPH_BADGES.clepsydra} #{item.queue}
          </span>
        )}
        {/* Replication conflict: the badge is the direct way into the
            arbitration dialog, so the operator does not have to open the
            card first. A span with role="button", like the priority chip --
            this card IS a <button>, and a nested one is invalid. */}
        {conflicted && (
          <span
            className="rm-badge rm-badge-conflict"
            role="button"
            title={t('roadmap.sync.conflictHint')}
            onClick={(e) => {
              e.stopPropagation()
              openConflict(item.id)
            }}
          >
            {GLYPH_BADGES.warning} {t('roadmap.sync.conflictBadge')}
          </span>
        )}
        {/* A lock held UPSTREAM by a third party: same glyph as a local
            work-lock (it blocks local agents just the same), a different
            title so the operator knows nobody on this machine holds it. */}
        {item.lock_scope === 'remote' ? (
          <span
            className="rm-badge rm-badge-lock-remote"
            title={t('roadmap.sync.remoteLockHint', { name: item.locked_by ?? '' })}
          >
            {GLYPH_BADGES.lock} {item.locked_by}
          </span>
        ) : (
          locked && (
            <span className="rm-badge rm-badge-locked" title={t('roadmap.lockedHint')}>
              {GLYPH_BADGES.lock} {item.locked_by}
            </span>
          )
        )}
        {/* Card 442084b7: operator-only park flag. Neither the lock glyph
            (an agent's own claim) nor the archive glyph/dimming (a lifecycle
            end-state) -- an extinguished torch reads as "deliberately set
            aside", distinct from both, and its own muted tone (--fg-dim)
            avoids lock's amber and queue's accent blue. */}
        {item.inactive && (
          <span className="rm-badge rm-badge-inactive" title={t('roadmap.inactiveHint')}>
            {GLYPH_BADGES.torchOut} {t('roadmap.inactiveBadge')}
          </span>
        )}
        {item.tags.map((tag) => (
          <span key={tag} className="rm-badge rm-badge-tag">
            #{tag}
          </span>
        ))}
      </span>
    </button>
  )
}

export interface RoadmapBoardProps {
  /** Already-filtered board slice (roadmap-data.ts's `board`), never the full queue. */
  items: RoadmapItem[]
  showArchived: boolean
  /**
   * Distinguishes an empty roadmap from filters matching zero items — must OR
   * in every filtering dimension applied to items before this point (criteria
   * and the client-side hideInactive toggle), or a narrow filter reads as an
   * empty backlog.
   */
  hasActiveFilters: boolean
  onClearFilters: () => void
  /** Replaces the generic "no card matches" line when a filter knows why it is empty. */
  emptyFilteredText?: string
  loaded: boolean
  error: string | null
  dragId: string | null
  dropCol: RoadmapStatus | null
  onDragStartItem: (item: RoadmapItem) => void
  onDragEndItem: () => void
  onDragOverCol: (status: RoadmapStatus) => void
  onDragLeaveCol: (status: RoadmapStatus) => void
  onDropCol: (status: RoadmapStatus) => void
  onOpen: (item: RoadmapItem) => void
  onMenu: (item: RoadmapItem, x: number, y: number) => void
  onPrio: (item: RoadmapItem, x: number, y: number) => void
  /**
   * Card f95ccfa6: passed the column's OWN already-filtered `rows` (never
   * `items` in full, never the unfiltered queue) -- the confirmation this
   * fires must announce exactly the population the operator can see, and
   * this component is the only one that HAS that filtered slice by the time
   * it is rendering the 'done' column's header.
   */
  onArchiveAll: (items: RoadmapItem[]) => void
  /** True for the whole loop, not just the confirm: a second click before the batch finishes would re-fire the same N requests. */
  archiveAllBusy: boolean
  /** Every lot of the project, closed ones included: a card of a closed lot keeps its name, not its colour. */
  lots?: readonly RoadmapLot[]
  t: TFn
}

const NO_LOTS: readonly RoadmapLot[] = []

export function RoadmapBoard({
  items,
  lots = NO_LOTS,
  showArchived,
  hasActiveFilters,
  onClearFilters,
  emptyFilteredText,
  loaded,
  error,
  dragId,
  dropCol,
  onDragStartItem,
  onDragEndItem,
  onDragOverCol,
  onDragLeaveCol,
  onDropCol,
  onOpen,
  onMenu,
  onPrio,
  onArchiveAll,
  archiveAllBusy,
  t
}: RoadmapBoardProps): React.JSX.Element {
  const columns: RoadmapStatus[] = showArchived ? [...BOARD_COLUMNS, 'archived'] : BOARD_COLUMNS
  const columnItems = (status: RoadmapStatus): RoadmapItem[] =>
    items.filter((i) => i.status === status).sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])

  return (
    <>
      {error && <div className="roadmap-error">{t('roadmap.error', { error })}</div>}

      {loaded && items.length === 0 && !error && hasActiveFilters && (
        <p className="roadmap-empty">
          {emptyFilteredText ?? t('roadmap.emptyFiltered')}{' '}
          <button type="button" className="rm-empty-clear-filters" onClick={onClearFilters}>
            {t('roadmap.filter.clearAll')}
          </button>
        </p>
      )}
      {loaded && items.length === 0 && !error && !hasActiveFilters && (
        <p className="roadmap-empty">{t('roadmap.empty')}</p>
      )}
      {loaded && items.length > 0 && (
        <p className="roadmap-shown-count">{t('roadmap.shownCount', { count: items.length })}</p>
      )}

      <div className="rm-board">
        {columns.map((status) => {
          const rows = columnItems(status)
          const droppable = status !== 'archived'
          return (
            <section
              key={status}
              className={`rm-col rm-col-${status}${dropCol === status && dragId ? ' rm-col-over' : ''}`}
              onDragOver={
                droppable
                  ? (e) => {
                      e.preventDefault()
                      onDragOverCol(status)
                    }
                  : undefined
              }
              onDragLeave={droppable ? () => onDragLeaveCol(status) : undefined}
              onDrop={droppable ? () => onDropCol(status) : undefined}
            >
              <h3 className={`rm-col-head rm-col-head-${status}`}>
                {t(`roadmap.status.${status}`)}
                <span className="rm-count">{rows.length}</span>
                {/* Card aaf4537d: the fleet stop controls belong to the column
                    that shows what is running, not to the view's top bar --
                    the operator halts what they are looking at. */}
                {status === 'in_progress' && <AgentStopControls t={t} />}
                {/* Card f95ccfa6: same placement precedent as the stop
                    controls above -- a column-scoped mass action belongs in
                    THAT column's own header, not the view's top bar. `rows`
                    here is this render's own already-filtered slice for
                    'done' (hideInactive + criteria both already applied
                    upstream), passed through unchanged so the confirmation
                    this fires announces exactly what the operator can see. */}
                {status === 'done' && rows.length > 0 && (
                  <button
                    type="button"
                    className="icon-btn rm-archive-all-btn"
                    title={t('roadmap.archiveAllHint')}
                    aria-label={t('roadmap.archiveAllHint')}
                    disabled={archiveAllBusy}
                    onClick={() => onArchiveAll(rows)}
                  >
                    {GLYPH_BADGES.archive}
                  </button>
                )}
              </h3>
              <div className="rm-col-body">
                {rows.map((item) => (
                  <BoardCard
                    key={item.id}
                    item={item}
                    lots={lots}
                    onOpen={() => onOpen(item)}
                    onMenu={(x, y) => onMenu(item, x, y)}
                    onPrio={(x, y) => onPrio(item, x, y)}
                    onDragStart={(e) => {
                      e.dataTransfer.setData('text/plain', item.id)
                      e.dataTransfer.effectAllowed = 'move'
                      onDragStartItem(item)
                    }}
                    onDragEnd={onDragEndItem}
                    t={t}
                  />
                ))}
              </div>
            </section>
          )
        })}
      </div>
    </>
  )
}
