import { useCallback, useEffect, useRef, useState } from 'react'
import type { RoadmapItem, RoadmapLot, RoadmapLotDoneElsewhere } from '@shared/types'
import { useDeck } from '../store'
import { useT } from '../i18n'
import { GLYPH_BADGES } from './icons'
import { MobileSheet } from './MobileSheet'
import { BRANCH_CHIP, lotMobileNotices, lotsToRead, namedLotOf, type LotMobileRead } from '../lot-lane'
import { branchEntryText, ElsewhereChip, LotBranchChip, LotDot } from './LotChips'

export interface LotMobileReads {
  lots: RoadmapLot[]
  ids: string[]
  more: number
  reads: ReadonlyMap<string, LotMobileRead>
  /** The lot list itself could not be read: nothing below it is known. */
  listFailed: boolean
}

const NO_READS: LotMobileReads = { lots: [], ids: [], more: 0, reads: new Map(), listFailed: false }

/**
 * Reads, through the tier 0 lot channels, the state of the lots the phone tells
 * of: on mount, on a sync push, when the lot membership of the list changes and
 * when the page comes back into view. A later read wins over an earlier one; a
 * refresh that fails keeps the state last read.
 */
export function useLotMobileReads(items: readonly RoadmapItem[]): LotMobileReads {
  const roadmapSync = useDeck((s) => s.roadmapSync)
  const [data, setData] = useState<LotMobileReads>(NO_READS)
  const seq = useRef(0)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const offline = roadmapSync.status.lot_offline
  const conflictLots = typeof offline === 'object' ? offline.conflicts.map((c) => c.lot_id) : []
  const conflictRef = useRef(conflictLots)
  conflictRef.current = conflictLots
  const membership = items
    .map((i) => `${i.id}:${namedLotOf(i) ?? ''}`)
    .sort()
    .join('|')

  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current
    let lots: RoadmapLot[]
    try {
      const list = await window.api.roadmapLotList()
      if (mine !== seq.current) return
      if (!list.ok) {
        if (list.code === 'unsupported') setData(NO_READS)
        else setData((prev) => ({ ...prev, listFailed: true }))
        return
      }
      lots = list.lots
    } catch (e) {
      window.api.reportError('roadmap', `lot list read failed: ${e instanceof Error ? e.message : String(e)}`)
      if (mine === seq.current) setData((prev) => ({ ...prev, listFailed: true }))
      return
    }
    const { ids, more } = lotsToRead(lots, itemsRef.current, conflictRef.current)
    const answers = await Promise.all(
      ids.map(async (id): Promise<[string, LotMobileRead]> => {
        try {
          const r = await window.api.roadmapLotState(id)
          return [id, r.ok ? r.state : 'unreadable']
        } catch (e) {
          window.api.reportError('roadmap', `lot state read failed: ${e instanceof Error ? e.message : String(e)}`)
          return [id, 'unreadable']
        }
      })
    )
    if (mine !== seq.current) return
    setData((prev) => {
      const reads = new Map<string, LotMobileRead>()
      for (const [id, read] of answers) {
        const before = prev.reads.get(id)
        reads.set(id, read === 'unreadable' && before !== undefined && before !== 'unreadable' ? before : read)
      }
      return { lots, ids, more, reads, listFailed: false }
    })
  }, [])

  useEffect(() => {
    void load()
  }, [load, roadmapSync, membership])

  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      seq.current++
    }
  }, [load])

  return data
}

export function doneElsewhereByCard(data: LotMobileReads): Map<string, RoadmapLotDoneElsewhere['status']> {
  const byCard = new Map<string, RoadmapLotDoneElsewhere['status']>()
  for (const read of data.reads.values()) {
    if (read === 'unreadable') continue
    for (const c of read.done_elsewhere ?? []) byCard.set(c.card_id, c.status)
  }
  return byCard
}

/**
 * The lots the phone tells of, read-only: their branch chip, their cards
 * finished elsewhere, and a sheet listing both. Nothing here confirms, resumes
 * or edits a lot; those gestures stay in the Deck.
 */
export function LotMobileNotices({
  data,
  items
}: {
  data: LotMobileReads
  items: readonly RoadmapItem[]
}): React.JSX.Element | null {
  const t = useT()
  const remote = useDeck((s) => s.remote)
  const locale = useDeck((s) => s.config?.locale) || undefined
  const [openLot, setOpenLot] = useState<string | null>(null)
  const notices = lotMobileNotices(data.ids, data.reads, remote)
  if (!data.listFailed && notices.length === 0 && data.more === 0) return null
  const lotOf = (id: string): RoadmapLot | undefined => data.lots.find((l) => l.id === id)
  const titleOf = (id: string): string => items.find((i) => i.id === id)?.title ?? id
  const shown = openLot === null ? undefined : notices.find((n) => n.lotId === openLot)

  return (
    <div className="mrm-lots">
      {data.listFailed && (
        <div className="mrm-lot-row is-static">
          <span className="rm-badge wf-lot-state is-interrupted">
            {GLYPH_BADGES.warning} {t('roadmap.lot.mobileListFailed')}
          </span>
        </div>
      )}
      {notices.map((n) => {
        const lot = lotOf(n.lotId)
        return (
          <button key={n.lotId} type="button" className="mrm-lot-row" onClick={() => setOpenLot(n.lotId)}>
            <LotDot color={lot?.color ?? null} />
            <span className="mrm-lot-name">{lot?.name ?? n.lotId.slice(0, 8)}</span>
            {n.read === 'unreadable' && (
              <span className="rm-badge wf-lot-state is-interrupted">
                {GLYPH_BADGES.warning} {t('roadmap.lot.mobileStateFailed')}
              </span>
            )}
            {n.branches && n.view !== 'none' && <LotBranchChip view={n.view} branches={n.branches} t={t} />}
            {n.doneElsewhere.length > 0 && (
              <span className="rm-badge wf-elsewhere">
                {GLYPH_BADGES.checkboxOn} {t('roadmap.lot.mobileDoneElsewhere', { count: n.doneElsewhere.length })}
              </span>
            )}
          </button>
        )
      })}
      {data.more > 0 && <div className="mrm-lots-more">{t('roadmap.lot.mobileMore', { count: data.more })}</div>}
      {shown && (
        <MobileSheet onClose={() => setOpenLot(null)} title={lotOf(shown.lotId)?.name ?? shown.lotId.slice(0, 8)}>
          {shown.read === 'unreadable' && <p className="mrm-lot-note">{t('roadmap.lot.mobileStateFailed')}</p>}
          {shown.branches && shown.view !== 'none' && (
            <>
              <p className="mrm-lot-note">{t(BRANCH_CHIP[shown.view].hint)}</p>
              <ul className="mrm-lot-list">
                {shown.branches.foreign.map((f) => (
                  <li key={f.execution_ref} className="mrm-lot-entry">
                    {branchEntryText(t, f, locale)}
                  </li>
                ))}
              </ul>
            </>
          )}
          {shown.doneElsewhere.length > 0 && (
            <ul className="mrm-lot-list">
              {shown.doneElsewhere.map((c) => (
                <li key={c.card_id} className="mrm-lot-entry">
                  <span className="mrm-lot-card">{titleOf(c.card_id)}</span>
                  <ElsewhereChip status={c.status} t={t} />
                </li>
              ))}
            </ul>
          )}
        </MobileSheet>
      )}
    </div>
  )
}
