// The operator's decision on one lot conflict: composed from a reading made here, and judged by the broker.
import { randomUUID } from 'node:crypto'
import type { RoadmapLotMutationReason, RoadmapLotResolutionRefusalCode, RoadmapSyncLotResolveRequest } from '../../../shared/types'
import type { BrokerEndpoint } from './broker-client'
import { isLotConflictId } from './roadmap-lot-detail'
import { composeLotResolution, type LotResolutionCard, type LotResolutionChoice } from './roadmap-lot-resolution'
import { RoadmapRequestError, fetchLotConflictDetail, listRoadmap, sendLotResolution } from './roadmap-service'
import { lotConflictChoices, lotConflictModel } from '../shared/roadmap-lot-conflict'
import type {
  LotComposeResult,
  LotConflictDetailRead,
  LotResolutionBlockReason,
  LotResolutionFailure,
  LotResolutionSeen,
  LotResolveResult,
  RoadmapItem
} from '../shared/types'

export interface LotResolutionGestureDeps {
  open: () => { endpoint: BrokerEndpoint; projectKey: string }
  read: (endpoint: BrokerEndpoint, projectKey: string, conflictId: string) => Promise<LotConflictDetailRead>
  /** Every card of the project, archived ones included. */
  cards: (endpoint: BrokerEndpoint, projectKey: string) => Promise<RoadmapItem[]>
  /** Signs the decision anew and posts it; answers the broker's parsed body. */
  send: (endpoint: BrokerEndpoint, decision: RoadmapSyncLotResolveRequest) => Promise<unknown>
  /** The log file alone: an error may quote the broker, and a paired phone reads the journal. */
  trace: (message: string, error: unknown) => void
  /** Tells the journal, which a paired phone reads, that a resolution failed. */
  reportFailure: () => void
  /** Milliseconds on a clock that never goes back; the process clock by default. */
  now?: () => number
}

export interface LotResolutionGestures {
  compose: (conflictId: unknown, choice: unknown) => Promise<LotComposeResult>
  /** `preview` is the handle of the composition the operator read. */
  resolve: (preview: unknown) => Promise<LotResolveResult>
}

/** The broker side of the gestures, as the application wires it. */
export const lotResolutionBroker: Pick<LotResolutionGestureDeps, 'read' | 'cards' | 'send'> = {
  read: fetchLotConflictDetail,
  cards: (endpoint, projectKey) => listRoadmap(endpoint, projectKey, { include_archived: true }),
  send: sendLotResolution
}

// Keyed by the core codes, so one added there fails the typecheck here.
const REFUSALS = {
  lot_offline_unsupported: true,
  lot_resolution_unproven: true,
  lot_resolution_misbound: true,
  lot_resolution_too_large: true,
  lot_resolution_misrouted: true,
  lot_resolution_invalid: true,
  lot_resolution_reused: true,
  lot_resolution_pending: true,
  lot_resolution_stale: true,
  lot_resolution_blocked: true,
  lot_directive: true,
  lot_conflict_unknown: true,
  lot_conflict_merged: true,
  lot_conflict_stale: true,
  lot_conflict_too_wide: true
} satisfies Record<RoadmapLotResolutionRefusalCode, true>

// Keyed by the core reasons, so one added there fails the typecheck here.
const REASONS = {
  identity: true,
  unknown_base: true,
  remote_absent: true,
  closed_vs_work: true,
  name: true,
  color: true,
  closure: true,
  membership: true,
  waves: true,
  purged: true,
  open_execution: true,
  open_send: true,
  locked: true,
  card_state: true,
  source: true,
  default_queue: true,
  fact_provenance: true
} satisfies Record<RoadmapLotMutationReason, true>

const PREVIEW_HANDLE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PREVIEW_TTL_MS = 600_000
const PREVIEWS_MAX = 16
const REASONS_MAX = 32
const STRANGE_TEXT_MAX = 1024

/** What main composed for one conflict, held until the broker answers for good; the window gets its handle alone. */
interface Preview {
  handle: string
  project_key: string
  conflict_id: string
  endpoint: BrokerEndpoint
  broker_id: string
  choice: LotResolutionChoice
  seen: LotResolutionSeen
  resolution_id: string
  expires_at: number
  /** Set once it leaves, and sent again unchanged while its answer is missing. */
  decision?: RoadmapSyncLotResolveRequest
}

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const atLeast = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min
const holdsOnly = (v: Record<string, unknown>, keys: string[]): boolean => Object.keys(v).every((key) => keys.includes(key))

function choiceArg(raw: unknown): LotResolutionChoice | null {
  if (!record(raw)) return null
  const { kind, branch } = raw
  if (kind === 'keep') return holdsOnly(raw, ['kind']) ? { kind } : null
  if ((kind !== 'adopt' && kind !== 'new_lot') || !atLeast(branch, 0) || !holdsOnly(raw, ['kind', 'branch'])) return null
  return { kind, branch }
}

const cardsOf = (items: readonly RoadmapItem[]): Map<string, LotResolutionCard> =>
  new Map(
    items.map((item) => [
      item.id,
      { lot_id: item.lot_id ?? null, terminal: item.status === 'done' || item.status === 'archived', inactive: item.inactive === true }
    ])
  )

/** Throws on an answer that does not say what became of this decision. */
function readAnswer(raw: unknown, decision: RoadmapSyncLotResolveRequest): { outcome: 'resolved' | 'pending'; replayed: boolean } {
  const answer = record(raw) ? raw : {}
  const { outcome, replayed } = answer
  if (
    answer.resolution_id !== decision.resolution_id ||
    answer.conflict_id !== decision.conflict_id ||
    (outcome !== 'resolved' && outcome !== 'pending') ||
    typeof replayed !== 'boolean'
  ) {
    throw new Error('the answer to a lot resolution is not readable')
  }
  return { outcome, replayed }
}

const isReason = (v: unknown): v is RoadmapLotMutationReason => typeof v === 'string' && Object.hasOwn(REASONS, v)

/** `strange` takes the text of reasons the broker tells that this Deck cannot name. */
function refusal(
  body: Record<string, unknown>,
  code: RoadmapLotResolutionRefusalCode,
  strange: (raw: string) => void
): LotResolutionFailure {
  const { reasons, revision, merged_into } = body
  const listed = Array.isArray(reasons) && reasons.length <= REASONS_MAX
  const told: LotResolutionBlockReason[] = listed ? reasons.filter(isReason) : []
  const unnamed = listed ? reasons.filter((reason) => !isReason(reason)) : []
  if (unnamed.length > 0) told.push('unrecognised')
  if (unnamed.length > 0 || (!listed && reasons !== undefined)) {
    strange(JSON.stringify(listed ? unnamed : reasons).slice(0, STRANGE_TEXT_MAX))
  }
  return {
    ok: false,
    code,
    ...(listed ? { reasons: told } : {}),
    ...(atLeast(revision, 1) ? { revision } : {}),
    ...(isLotConflictId(merged_into) ? { merged_into } : {})
  }
}

/** What a failed send tells, and whether the broker has answered for good. */
function sendFailure(error: unknown, strange: (raw: string) => void): { failure: LotResolutionFailure; answered: boolean } {
  const lost = { failure: { ok: false, code: 'no_answer' } as const, answered: false }
  if (!(error instanceof RoadmapRequestError) || error.status >= 500) return lost
  const body = record(error.body) ? error.body : {}
  const { code } = body
  if (typeof code === 'string') {
    const known = Object.hasOwn(REFUSALS, code)
    const failure: LotResolutionFailure = known
      ? refusal(body, code as RoadmapLotResolutionRefusalCode, strange)
      : { ok: false, code: 'failed' }
    return { failure, answered: true }
  }
  return error.status === 404 ? { failure: { ok: false, code: 'unsupported' }, answered: true } : lost
}

export function createLotResolutionGestures(deps: LotResolutionGestureDeps): LotResolutionGestures {
  // One preview per project and conflict, the newest composed, in the order composed.
  const previews = new Map<string, Preview>()
  const now = deps.now ?? (() => performance.now())
  const failed = (error: unknown): LotResolutionFailure => {
    deps.trace('lot conflict resolution failed', error)
    deps.reportFailure()
    return { ok: false, code: 'failed' }
  }
  const invalid: LotResolutionFailure = { ok: false, code: 'invalid_request' }
  const unknownPreview: LotResolutionFailure = { ok: false, code: 'preview_unknown' }
  const moved: LotResolutionFailure = { ok: false, code: 'composition', refusal: { code: 'read_moved' } }

  const hold = (name: string, preview: Preview): void => {
    previews.delete(name)
    previews.set(name, preview)
    if (previews.size > PREVIEWS_MAX) previews.delete(previews.keys().next().value!)
  }
  const named = (handle: string): [string, Preview] | undefined => {
    const found = [...previews].find(([, preview]) => preview.handle === handle)
    return found && now() < found[1].expires_at ? found : undefined
  }
  const consume = (name: string, preview: Preview): void => {
    if (previews.get(name) === preview) previews.delete(name)
  }

  /** `shown` is null when this reading is the one about to be shown. */
  const composed = async (
    endpoint: BrokerEndpoint,
    projectKey: string,
    conflictId: string,
    choice: LotResolutionChoice,
    shown: LotResolutionSeen | null
  ) => {
    const detail = await deps.read(endpoint, projectKey, conflictId)
    if (detail.kind !== 'read') return { ok: false, code: `detail_${detail.kind}` } as const
    const model = lotConflictModel(detail.input, detail.effects)
    const choices = lotConflictChoices(model)
    if (choice.kind !== 'keep' && !choices.adopt[choice.branch]) return invalid
    const seen = shown ?? { revision: model.revision, facts_seq: model.effects.kind === 'read' ? model.effects.facts_seq : null }
    const cards = cardsOf(choice.kind === 'keep' ? [] : await deps.cards(endpoint, projectKey))
    const composition = composeLotResolution({ input: detail.input, model, choices, choice, cards, broker_id: detail.broker_id, seen })
    if (!composition.ok) return { ok: false, code: 'composition', refusal: composition.refusal } as const
    return { ok: true, composition, seen } as const
  }

  const deliver = async (
    endpoint: BrokerEndpoint,
    name: string,
    preview: Preview,
    decision: RoadmapSyncLotResolveRequest
  ): Promise<LotResolveResult> => {
    try {
      const answer = readAnswer(await deps.send(endpoint, decision), decision)
      consume(name, preview)
      return { ok: true, ...answer }
    } catch (error) {
      const { failure, answered } = sendFailure(error, (raw) =>
        deps.trace('lot conflict resolution blocked for reasons this Deck does not know', new Error(raw))
      )
      if (answered) consume(name, preview)
      deps.trace(`lot conflict resolution not confirmed: ${failure.code}`, error)
      if (failure.code === 'failed' || failure.code === 'no_answer') deps.reportFailure()
      return failure
    }
  }

  return {
    compose: async (conflictId, choice) => {
      const wanted = choiceArg(choice)
      if (!isLotConflictId(conflictId) || wanted === null) return invalid
      try {
        const { endpoint, projectKey } = deps.open()
        const built = await composed(endpoint, projectKey, conflictId, wanted, null)
        if (!built.ok) return built
        const { body, writes, restored } = built.composition
        const preview: Preview = {
          handle: randomUUID(),
          project_key: projectKey,
          conflict_id: conflictId,
          endpoint: { url: endpoint.url, token: endpoint.token },
          broker_id: body.broker_id,
          choice: wanted,
          seen: built.seen,
          resolution_id: body.resolution_id,
          expires_at: now() + PREVIEW_TTL_MS
        }
        hold(JSON.stringify([projectKey, conflictId]), preview)
        return { ok: true, preview: preview.handle, resolution_id: body.resolution_id, seen: built.seen, writes, restored }
      } catch (error) {
        return failed(error)
      }
    },
    resolve: async (handle) => {
      if (typeof handle !== 'string' || !PREVIEW_HANDLE.test(handle)) return invalid
      const found = named(handle)
      if (!found) return unknownPreview
      const [name, preview] = found
      try {
        const { endpoint, projectKey } = deps.open()
        const { url, token } = preview.endpoint
        if (projectKey !== preview.project_key || endpoint.url !== url || endpoint.token !== token) return moved
        // A decision already out is not composed again: the conflict it settled may read otherwise now.
        if (!preview.decision) {
          const built = await composed(endpoint, projectKey, preview.conflict_id, preview.choice, preview.seen)
          if (!built.ok) return built
          // A newer preview of this conflict takes this one's place, one composed during this reading too.
          if (previews.get(name) !== preview) return unknownPreview
          const { body } = built.composition
          if (body.broker_id !== preview.broker_id || body.resolution_id !== preview.resolution_id) return moved
          preview.decision = body
        }
        return await deliver(endpoint, name, preview, preview.decision)
      } catch (error) {
        return failed(error)
      }
    }
  }
}

export function registerLotResolutionChannels(
  regHandle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void,
  resolutions: LotResolutionGestures
): void {
  regHandle('roadmapSync:composeLotResolution', (_e, conflictId, choice) => resolutions.compose(conflictId, choice))
  regHandle('roadmapSync:resolveLotConflict', (_e, preview) => resolutions.resolve(preview))
}
