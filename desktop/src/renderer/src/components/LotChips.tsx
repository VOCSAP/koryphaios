import type { RoadmapLotBranches, RoadmapLotDoneElsewhere, RoadmapLotForeignBranch } from '@shared/types'
import { GLYPH_BADGES } from './icons'
import { BRANCH_CHIP, lotBranchCount, type LotBranchView } from '../lot-lane'
import { lotWhen } from '../lot-when'

type T = (key: string, params?: Record<string, string | number>) => string

export function LotDot({ color }: { color: number | null }): React.JSX.Element {
  return color === null ? (
    <span className="wf-lot-dot is-empty" />
  ) : (
    <span className="wf-lot-dot" style={{ '--lot-color': `var(--lot-${color})` } as React.CSSProperties} />
  )
}

export function LotBranchChip({
  view,
  branches,
  t
}: {
  view: Exclude<LotBranchView, 'none'>
  branches: RoadmapLotBranches
  t: T
}): React.JSX.Element {
  return (
    <span className="rm-badge wf-lot-state is-interrupted" title={t(BRANCH_CHIP[view].hint)}>
      {GLYPH_BADGES.warning} {t(BRANCH_CHIP[view].label, { count: lotBranchCount(view, branches) })}
    </span>
  )
}

const ELSEWHERE_CHIP: Record<
  RoadmapLotDoneElsewhere['status'],
  { className: string; glyph: React.JSX.Element; label: string; hint: string }
> = {
  done: {
    className: 'rm-badge wf-elsewhere rm-badge-status-done',
    glyph: GLYPH_BADGES.checkboxOn,
    label: 'roadmap.lot.doneElsewhere.done',
    hint: 'roadmap.lot.doneElsewhere.doneHint'
  },
  archived: {
    className: 'rm-badge wf-elsewhere',
    glyph: GLYPH_BADGES.archive,
    label: 'roadmap.lot.doneElsewhere.archived',
    hint: 'roadmap.lot.doneElsewhere.archivedHint'
  }
}

export function ElsewhereChip({
  status,
  t
}: {
  status: RoadmapLotDoneElsewhere['status']
  t: T
}): React.JSX.Element {
  const chip = ELSEWHERE_CHIP[status]
  return (
    <span className={chip.className} title={t(chip.hint)}>
      {chip.glyph} {t(chip.label)}
    </span>
  )
}

/** One foreign execution as the operator reads it: the broker that declares it, never trusted, and its declared start when it has one. */
export function branchEntryText(t: T, f: RoadmapLotForeignBranch, locale: string | undefined): string {
  const named = { execution: f.execution_ref, origin: f.origin_broker_id.slice(0, 8) }
  return f.started_at === undefined
    ? t('roadmap.lot.branches.entry', named)
    : t('roadmap.lot.branches.entryStarted', { ...named, date: lotWhen(f.started_at, locale) })
}
