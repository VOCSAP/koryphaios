import { useEffect, useRef, useState } from 'react'
import type { RoadmapItem, RoadmapPriority, RoadmapStatus } from '@shared/types'
import { GLYPHS, GLYPH_ACTIONS, GLYPH_BADGES } from './icons'
import { useDeck } from '../store'
import { useT } from '../i18n'
import { useRoadmapData } from '../roadmap-data'
import { assignFeedback, stopFeedback } from '../dispatch-feedback'
import { ConfirmDialog } from './ConfirmDialog'
import { MobileSheet } from './MobileSheet'
import { KIND_ICONS, RoadmapItemModal } from './RoadmapItemModal'
import { DEFAULT_HOLD_GESTURE, HoldGesture } from '@shared/hold-gesture'
import { buildAppendToQueue, isRoadmapLocked } from '@shared/workflow'
import { namedLotOf } from '../lot-lane'
import { LotConflictEntry } from './LotConflictDialog'
import { doneElsewhereByCard, LotMobileNotices, useLotMobileReads } from './LotMobileNotices'
import { ElsewhereChip } from './LotChips'
import type { RoadmapLotDoneElsewhere } from '@shared/types'

// One column at a time, full-width cards, moves through an action sheet, plus a
// floating basket: long-press seizes a card into a thumbnail tray docked above
// the tab bar, and tapping the thumbnail after navigating drops it in the new
// column.
// Sources data from the same useRoadmapData() hook as the desktop kanban rather
// than its own poll, so it gets the reorder-id invariant for free; this view
// never sets filter criteria, so board always mirrors the full unfiltered list.

const STATUSES: RoadmapStatus[] = ['idea', 'planned', 'in_progress', 'done']
const PRIORITY_RANK: Record<RoadmapPriority, number> = { must: 0, should: 1, could: 2, wont: 3 }
const PRIORITIES: RoadmapPriority[] = ['must', 'should', 'could', 'wont']

/** Compact edit buffer (mobile v1: the fields that matter on the go). */
interface QuickEdit {
  id: string
  title: string
  priority: RoadmapPriority
  description: string
}

function RoadmapCard({
  item,
  onTap,
  onSeize,
  onDetach,
  onOptions,
  elsewhere,
  t
}: {
  item: RoadmapItem
  onTap: () => void
  onSeize: () => void
  onDetach: () => void
  onOptions: () => void
  /** Done or archived upstream while still open here, as its lot's state tells. */
  elsewhere: RoadmapLotDoneElsewhere['status'] | undefined
  t: (key: string) => string
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [seized, setSeized] = useState(false)
  const locked = isRoadmapLocked(item)
  // Offline replica: same two states as the kanban card, same meaning.
  const conflicted = item.sync_state === 'conflict'
  const contested = item.lock_scope === 'contested'
  const openConflict = useDeck((s) => s.openRoadmapConflict)

  // Callbacks are read through a ref rather than closed over directly, so the
  // listener effect's deps stay [locked] only and a re-render mid-press does
  // not tear down the gesture and abort an in-progress seize/drag.
  const cbRef = useRef({ onSeize, onDetach, onOptions })
  cbRef.current = { onSeize, onDetach, onOptions }

  // Native listeners (not React synthetic): touchmove must be NON-passive so
  // preventDefault can keep the scroll from starting once the card is seized
  // (EXPLORATION §4 grammaire gestuelle — the window exploited is "scroll not
  // started yet"). React registers touch listeners passively, hence the ref.
  useEffect(() => {
    const el = ref.current
    if (!el || locked) return
    const gesture = new HoldGesture(DEFAULT_HOLD_GESTURE)
    let timer: number | null = null
    let seizedNow = false

    const clear = (): void => {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      seizedNow = false
      setSeized(false)
    }
    const onDown = (e: TouchEvent): void => {
      const t0 = e.touches[0]
      if (!t0 || e.touches.length > 1) return
      gesture.down(t0.clientX, t0.clientY, e.timeStamp)
      timer = window.setTimeout(() => {
        if (gesture.tick(performance.now()) === 'seized') {
          seizedNow = true
          setSeized(true)
          navigator.vibrate?.(15)
          cbRef.current.onSeize()
        }
      }, DEFAULT_HOLD_GESTURE.holdMs + 10)
    }
    const onMove = (e: TouchEvent): void => {
      const t0 = e.touches[0]
      if (!t0) return
      if (seizedNow) e.preventDefault()
      const outcome = gesture.move(t0.clientX, t0.clientY, e.timeStamp)
      if (outcome === 'seized') {
        seizedNow = true
        setSeized(true)
        navigator.vibrate?.(15)
        cbRef.current.onSeize()
      } else if (outcome === 'detach') {
        clear()
        navigator.vibrate?.([10, 30, 20])
        cbRef.current.onDetach()
      } else if (outcome === 'cancel') {
        clear()
      }
    }
    const onUp = (e: TouchEvent): void => {
      const outcome = gesture.up(e.timeStamp)
      const wasSeized = seizedNow
      clear()
      if (outcome === 'options' && wasSeized) cbRef.current.onOptions()
    }
    const onCancel = (): void => {
      gesture.cancel()
      clear()
    }
    const onCtx = (e: Event): void => e.preventDefault()
    el.addEventListener('touchstart', onDown, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: false })
    el.addEventListener('touchend', onUp, { passive: true })
    el.addEventListener('touchcancel', onCancel, { passive: true })
    el.addEventListener('contextmenu', onCtx)
    return () => {
      el.removeEventListener('touchstart', onDown)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onUp)
      el.removeEventListener('touchcancel', onCancel)
      el.removeEventListener('contextmenu', onCtx)
      clear()
    }
  }, [locked])

  return (
    <div
      ref={ref}
      className={`mrm-card${locked ? ' mrm-card-locked' : ''}${seized ? ' mrm-card-seized' : ''}${conflicted ? ' rm-card-conflict' : ''}${contested ? ' rm-card-contested' : ''}`}
      onClick={onTap}
    >
      <div className="mrm-card-head">
        <span className="mrm-kind">{KIND_ICONS[item.kind]}</span>
        <span className="mrm-title">{item.title}</span>
        {/* Tapping the mark opens the arbitration dialog directly; the tap on
            the card itself keeps opening the card, as everywhere else. */}
        {conflicted && (
          <span
            className="mrm-conflict"
            role="button"
            title={t('roadmap.sync.conflictHint')}
            onClick={(e) => {
              e.stopPropagation()
              openConflict(item.id)
            }}
          >
            {GLYPH_BADGES.warning}
          </span>
        )}
        {(locked || item.lock_scope === 'remote') && (
          <span className="mrm-lock">{GLYPH_BADGES.lock}</span>
        )}
        {/* Card 442084b7 (review A4, team-lead's arbitration): badge only on
            mobile, same "see without opening the menu" promise this file
            already keeps for the lock -- the toggle stays desktop-only,
            carded separately. No color rule needed, matches mrm-lock's own
            plain currentColor treatment. */}
        {item.inactive && <span className="mrm-inactive">{GLYPH_BADGES.torchOut}</span>}
        {item.queue !== null && <span className="mrm-queue">#{item.queue}</span>}
      </div>
      <div className="mrm-card-meta">
        <span className={`mrm-prio mrm-prio-${item.priority}`}>{t(`roadmap.priority.${item.priority}`)}</span>
        {elsewhere && <ElsewhereChip status={elsewhere} t={t} />}
        {item.tags.slice(0, 3).map((tag) => (
          <span key={tag} className="mrm-tag">
            {tag}
          </span>
        ))}
      </div>
    </div>
  )
}

export function RoadmapList(): React.JSX.Element {
  const t = useT()
  const showToast = useDeck((s) => s.showToast)
  const sessions = useDeck((s) => s.sessions)
  const { queue, includeArchived: showArchived, setIncludeArchived, refresh, error: fetchError } =
    // facets: false (review round 2, point 8) -- this layout has no filter
    // panel and renders no facet counter, so it opts out of the broker's
    // per-poll facet aggregation entirely.
    useRoadmapData({ facets: false })
  // The hook never has filter criteria set here (no filter/search UI on
  // mobile), so `queue.all` always mirrors the full unfiltered list -- kept
  // as `items` below to minimise the diff against every existing lookup.
  const items = queue.all
  const lotReads = useLotMobileReads(items)
  const elsewhere = doneElsewhereByCard(lotReads)
  const setShowArchived = setIncludeArchived
  const [tab, setTab] = useState<RoadmapStatus | 'archived'>('planned')
  // Mutation failures (upsert/stop/queue/assign/archive) are view-local: the
  // hook's `error` only ever reflects the last fetch. Either one renders the
  // same banner (`error` below).
  const [mutationError, setMutationError] = useState<string | null>(null)
  const error = fetchError ?? mutationError
  const [sheetItem, setSheetItem] = useState<RoadmapItem | null>(null)
  const [moveItemSheet, setMoveItemSheet] = useState<RoadmapItem | null>(null)
  const [assignItem, setAssignItem] = useState<RoadmapItem | null>(null)
  const [detail, setDetail] = useState<RoadmapItem | null>(null)
  const [confirmDone, setConfirmDone] = useState<RoadmapItem | null>(null)
  const [edit, setEdit] = useState<QuickEdit | null>(null)
  /** Floating basket (MB4): seized-then-detached cards, by id. */
  const [basket, setBasket] = useState<RoadmapItem[]>([])
  /** Undo snackbar for the last drop: revert to the previous status. */
  const [undo, setUndo] = useState<{ item: RoadmapItem; from: RoadmapStatus } | null>(null)

  const upsert = async (patch: Parameters<typeof window.api.roadmapUpsert>[0]): Promise<void> => {
    try {
      await window.api.roadmapUpsert(patch)
      await refresh()
    } catch (e) {
      setMutationError(e instanceof Error ? e.message : String(e))
    }
  }

  const addDep = async (childId: string, parentId: string): Promise<void> => {
    const child = items.find((i) => i.id === childId)
    if (!child || child.depends_on.includes(parentId)) return
    await upsert({ id: childId, depends_on: [...child.depends_on, parentId] })
  }

  const removeDep = async (childId: string, parentId: string): Promise<void> => {
    const child = items.find((i) => i.id === childId)
    if (!child) return
    await upsert({ id: childId, depends_on: child.depends_on.filter((d) => d !== parentId) })
  }

  const applyMove = async (item: RoadmapItem, status: RoadmapStatus): Promise<void> => {
    const from = item.status as RoadmapStatus
    await upsert({ id: item.id, status })
    setBasket((b) => b.filter((x) => x.id !== item.id))
    setUndo({ item, from })
    window.setTimeout(() => setUndo((u) => (u?.item.id === item.id ? null : u)), 5000)
  }

  // Card 99d3a9eb, B2: the single gate BOTH move paths funnel through --
  // the masked "Deplacer vers" sheet entry, and the basket chip's drop
  // (detach() -> basket -> this), which stayed unconditioned on `closed`
  // even with the sheet entry hidden. One `closed` check here closes the
  // family by construction instead of chasing each entry point.
  const moveTo = (item: RoadmapItem, status: RoadmapStatus): void => {
    const closed = item.status === 'done' || item.status === 'archived'
    if (item.status === status || isRoadmapLocked(item) || closed) return
    if (status === 'done') setConfirmDone(item)
    else void applyMove(item, status)
  }

  const stop = async (item: RoadmapItem): Promise<void> => {
    try {
      const f = stopFeedback(await window.api.roadmapStop(item.id))
      showToast(f.key, f.level)
      await refresh()
    } catch (e) {
      setMutationError(e instanceof Error ? e.message : String(e))
    }
  }

  // Appends item to the end of the queue, pulling its unmet, unqueued
  // dependencies along with it (dependency-first, right before it) in the
  // SAME reorder commit -- delegates to buildAppendToQueue (shared/workflow)
  // against the hook's branded `queue`, same builder RoadmapView's desktop
  // queueItem uses, so both layouts stay on the one reorder-id invariant.
  const queueItem = async (item: RoadmapItem): Promise<void> => {
    const payload = buildAppendToQueue(queue, item.id)
    try {
      await window.api.roadmapReorder(payload.ids, payload.waves)
      await refresh()
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e)
      window.api.reportError('roadmap', `queue add failed: ${detail}`)
      setMutationError(detail)
    }
  }

  const assign = async (item: RoadmapItem, peerId: string): Promise<void> => {
    setAssignItem(null)
    try {
      const f = assignFeedback(await window.api.roadmapAssign(item.id, peerId))
      showToast(f.key, f.level, { params: f.params })
      await refresh()
    } catch (e) {
      setMutationError(e instanceof Error ? e.message : String(e))
    }
  }

  const archive = async (item: RoadmapItem): Promise<void> => {
    try {
      await window.api.roadmapArchive(item.id)
      showToast('toast.roadmapArchived')
      await refresh()
    } catch (e) {
      setMutationError(e instanceof Error ? e.message : String(e))
    }
  }

  const liveAgents = sessions.filter((s) => !s.supervisor && s.status !== 'exited' && s.peerId)

  const tabs: (RoadmapStatus | 'archived')[] = showArchived ? [...STATUSES, 'archived'] : STATUSES
  const inTab = items
    .filter((i) => i.status === tab)
    .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])
  const count = (s: RoadmapStatus | 'archived'): number => items.filter((i) => i.status === s).length

  const detach = (item: RoadmapItem): void => {
    setBasket((b) => (b.some((x) => x.id === item.id) ? b : [...b, item]))
  }

  return (
    <div className="mrm">
      <div className="mrm-tabs">
        {tabs.map((s) => (
          <button
            key={s}
            className={`mrm-tab${tab === s ? ' is-active' : ''}`}
            onClick={() => setTab(s)}
          >
            {t(`roadmap.status.${s}`)}
            <span className="mrm-tab-count">{count(s)}</span>
          </button>
        ))}
        <button
          className={`mrm-tab mrm-tab-arch${showArchived ? ' is-active' : ''}`}
          onClick={() => {
            setShowArchived(!showArchived)
            if (tab === 'archived') setTab('planned')
          }}
        >
          {GLYPH_BADGES.archive}
        </button>
      </div>
      <LotConflictEntry items={items} />
      <LotMobileNotices data={lotReads} items={items} />
      {error && <div className="mrm-error">{error}</div>}
      <div className="mrm-list">
        {inTab.length === 0 && <div className="mrm-empty">{t('mobile.roadmapEmpty')}</div>}
        {inTab.map((item) => (
          <RoadmapCard
            key={item.id}
            item={item}
            t={t}
            onTap={() => setDetail(item)}
            onSeize={() => undefined}
            onDetach={() => detach(item)}
            onOptions={() => setSheetItem(item)}
            elsewhere={elsewhere.get(item.id)}
          />
        ))}
      </div>

      {/* Floating basket tray (MB4): thumb-zone docked, above the tab bar. */}
      {basket.length > 0 && (
        <div className="mrm-basket">
          <span className="mrm-basket-hint">{t('mobile.basketHint')}</span>
          {basket.map((b) => (
            <button
              key={b.id}
              className="mrm-basket-chip"
              onClick={() => {
                if (tab === 'archived') return
                // Resolve the LIVE item by id: the snapshot captured at detach
                // time can be stale after a poll (an agent may have moved or
                // locked it while it floated). moveTo then sees the real state.
                const live = items.find((i) => i.id === b.id)
                if (!live) {
                  setBasket((cur) => cur.filter((x) => x.id !== b.id))
                  return
                }
                moveTo(live, tab)
              }}
            >
              {KIND_ICONS[b.kind]} {b.title.slice(0, 24)}
            </button>
          ))}
          <button className="mrm-basket-clear" onClick={() => setBasket([])}>
            {GLYPH_ACTIONS.close}
          </button>
        </div>
      )}

      {undo && (
        <div className="mrm-undo">
          <span>{t('mobile.moved')}</span>
          <button
            onClick={() => {
              void applyMove(undo.item, undo.from)
              setUndo(null)
            }}
          >
            {t('mobile.undo')}
          </button>
        </div>
      )}

      {/* Action sheet — the mobile mirror of the desktop right-click menu,
          plus "Soulever" as the discoverable path to the basket. Card
          99d3a9eb, arbitrage 1: a closed (done/archived) card MASKS the
          actions that advance/modify it, same discipline as the desktop
          menu -- only Archive/Restore and Soulever (arbitrage 4, always
          unconditioned) survive. */}
      {sheetItem &&
        (() => {
          const closed = sheetItem.status === 'done' || sheetItem.status === 'archived'
          const archived = sheetItem.status === 'archived'
          return (
            <MobileSheet onClose={() => setSheetItem(null)} title={sheetItem.title}>
              {!closed && (
                <button
                  className="msheet-item"
                  onClick={() => {
                    setMoveItemSheet(sheetItem)
                    setSheetItem(null)
                  }}
                >
                  ⇢ {t('mobile.moveTo')}
                </button>
              )}
              <button
                className="msheet-item"
                onClick={() => {
                  detach(sheetItem)
                  setSheetItem(null)
                }}
              >
                <span className="msheet-icon">{GLYPH_BADGES.lift}</span> {t('mobile.lift')}
              </button>
              {!closed && (
                <button
                  className="msheet-item"
                  disabled={isRoadmapLocked(sheetItem)}
                  onClick={() => {
                    setEdit({
                      id: sheetItem.id,
                      title: sheetItem.title,
                      priority: sheetItem.priority,
                      description: sheetItem.description
                    })
                    setSheetItem(null)
                  }}
                >
                  <span className="msheet-icon">{GLYPH_ACTIONS.edit}</span> {t('roadmap.menuEdit')}
                </button>
              )}
              {!closed && namedLotOf(sheetItem) !== null && (
                <p className="msheet-hint">
                  <span className="msheet-icon">{GLYPH_BADGES.clepsydra}</span> {t('roadmap.lot.mobileHint')}
                </p>
              )}
              {!closed && namedLotOf(sheetItem) === null && (
                <button
                  className="msheet-item"
                  disabled={isRoadmapLocked(sheetItem) || sheetItem.queue !== null}
                  onClick={() => {
                    void queueItem(sheetItem)
                    setSheetItem(null)
                  }}
                >
                  <span className="msheet-icon">{GLYPH_BADGES.clepsydra}</span>{' '}
                  {t('roadmap.menuQueue')}
                </button>
              )}
              {!closed && (
                <button
                  className="msheet-item"
                  disabled={isRoadmapLocked(sheetItem) || liveAgents.length === 0}
                  onClick={() => {
                    setAssignItem(sheetItem)
                    setSheetItem(null)
                  }}
                >
                  <span className="msheet-icon">{GLYPHS.agents}</span> {t('roadmap.menuAssign')}
                </button>
              )}
              {isRoadmapLocked(sheetItem) && (
                <button
                  className="msheet-item"
                  onClick={() => {
                    void stop(sheetItem)
                    setSheetItem(null)
                  }}
                >
                  <span className="msheet-icon">{GLYPH_ACTIONS.stop}</span> {t('roadmap.stop')}
                </button>
              )}
              {/* Card 99d3a9eb: was mislabeled trash/roadmap.menuDelete for an
                  action that always called archive() -- same fix as desktop,
                  plus the archived-card Restore branch the modal already had. */}
              {archived ? (
                <button
                  className="msheet-item"
                  disabled={isRoadmapLocked(sheetItem)}
                  onClick={() => {
                    void upsert({ id: sheetItem.id, status: 'planned' })
                    setSheetItem(null)
                  }}
                >
                  <span className="msheet-icon">{GLYPH_ACTIONS.restore}</span>{' '}
                  {t('roadmap.restore')}
                </button>
              ) : (
                <button
                  className="msheet-item msheet-item-danger"
                  disabled={isRoadmapLocked(sheetItem)}
                  onClick={() => {
                    void archive(sheetItem)
                    setSheetItem(null)
                  }}
                >
                  <span className="msheet-icon">{GLYPH_BADGES.archive}</span>{' '}
                  {t('roadmap.archive')}
                </button>
              )}
            </MobileSheet>
          )
        })()}

      {moveItemSheet && (
        <MobileSheet onClose={() => setMoveItemSheet(null)} title={t('mobile.moveTo')}>
          {STATUSES.filter((s) => s !== moveItemSheet.status).map((s) => (
            <button
              key={s}
              className="msheet-item"
              onClick={() => {
                moveTo(moveItemSheet, s)
                setMoveItemSheet(null)
              }}
            >
              {t(`roadmap.status.${s}`)}
            </button>
          ))}
        </MobileSheet>
      )}

      {assignItem && (
        <MobileSheet onClose={() => setAssignItem(null)} title={t('roadmap.menuAssign')}>
          {liveAgents.map((s) => (
            <button
              key={s.id}
              className="msheet-item"
              onClick={() => void assign(assignItem, s.peerId!)}
            >
              {s.name} ({s.peerId})
            </button>
          ))}
        </MobileSheet>
      )}

      {edit && (
        <MobileSheet onClose={() => setEdit(null)} title={t('roadmap.menuEdit')}>
          <input
            className="msheet-input"
            value={edit.title}
            onChange={(e) => setEdit({ ...edit, title: e.target.value })}
          />
          <div className="msheet-prio-row">
            {PRIORITIES.map((p) => (
              <button
                key={p}
                className={`mrm-prio mrm-prio-${p}${edit.priority === p ? ' is-active' : ''}`}
                onClick={() => setEdit({ ...edit, priority: p })}
              >
                {t(`roadmap.priority.${p}`)}
              </button>
            ))}
          </div>
          <textarea
            className="msheet-textarea"
            rows={5}
            value={edit.description}
            onChange={(e) => setEdit({ ...edit, description: e.target.value })}
          />
          <button
            className="msheet-item msheet-item-primary"
            disabled={!edit.title.trim()}
            onClick={() => {
              void upsert({
                id: edit.id,
                title: edit.title.trim(),
                priority: edit.priority,
                description: edit.description
              })
              setEdit(null)
            }}
          >
            {t('common.save')}
          </button>
        </MobileSheet>
      )}

      {confirmDone && (
        <ConfirmDialog
          title={t('roadmap.confirmDoneTitle')}
          message={t('roadmap.confirmDoneMessage', { title: confirmDone.title })}
          confirmLabel={t('roadmap.confirmDone')}
          onCancel={() => setConfirmDone(null)}
          onConfirm={() => {
            void applyMove(confirmDone, 'done')
            setConfirmDone(null)
          }}
        />
      )}

      {detail && (
        <RoadmapItemModal
          item={items.find((i) => i.id === detail.id) ?? detail}
          queueHint={namedLotOf(detail) === null ? null : t('roadmap.lot.mobileHint')}
          items={items}
          onClose={() => setDetail(null)}
          onEdit={() => {
            setEdit({
              id: detail.id,
              title: detail.title,
              priority: detail.priority,
              description: detail.description
            })
            setDetail(null)
          }}
          onLaunch={() => {
            setAssignItem(detail)
            setDetail(null)
          }}
          onStop={() => {
            void stop(detail)
            setDetail(null)
          }}
          onQueue={() => {
            void queueItem(detail)
            setDetail(null)
          }}
          onUnqueue={() => {
            void upsert({ id: detail.id, queue: null })
            setDetail(null)
          }}
          onArchive={() => {
            void archive(detail)
            setDetail(null)
          }}
          onRestore={() => {
            void upsert({ id: detail.id, status: 'planned' })
            setDetail(null)
          }}
          onAddDep={(parentId) => void addDep(detail.id, parentId)}
          onRemoveDep={(parentId) => void removeDep(detail.id, parentId)}
        />
      )}
    </div>
  )
}
