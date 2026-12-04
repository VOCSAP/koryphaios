import type { AtomicDispatchRefusal } from '../../../shared/types'
import { isNamedRoadmapLot, type RoadmapLotRefusalCode } from '../../../shared/roadmap-lot'
import type { BrokerEndpoint } from './broker-client'
import { oneLine, windowRunRef } from './dispatch'
import { validateReorderWaves } from './roadmap-reorder-validate'
import {
  LOT_BRANCH_DIGEST,
  RoadmapRequestError,
  closeLotExecution,
  confirmLotBranch,
  createRoadmapLot,
  deleteRoadmapLot,
  fetchLotExecutionState,
  listRoadmapLots,
  moveRoadmapLot,
  orderRoadmapLot,
  removeLotSend,
  renameRoadmapLot,
  resumeLotExecution
} from './roadmap-service'
import type {
  DispatchResult,
  LotGestureCode,
  LotGestureRefusal,
  LotGestureResult,
  RoadmapItem,
  RoadmapLot,
  RoadmapLotState
} from '../shared/types'

type BrokerLotCode = RoadmapLotRefusalCode | Extract<AtomicDispatchRefusal, `lot_execution_${string}`>

// Keyed by the broker's codes, so one added there fails the typecheck here.
const BROKER_CODES: Record<BrokerLotCode, LotGestureCode> = {
  lot_invalid_request: 'lot_invalid_request',
  lot_unauthorized: 'lot_unauthorized',
  lot_replica_read_only: 'lot_replica_read_only',
  lot_unknown: 'lot_unknown',
  lot_unknown_card: 'lot_unknown_card',
  lot_unknown_send: 'lot_unknown_send',
  lot_closed: 'lot_closed',
  lot_mismatch: 'lot_mismatch',
  lot_directive: 'lot_directive',
  lot_card_locked: 'lot_card_locked',
  lot_card_terminal: 'lot_card_terminal',
  lot_card_inactive: 'lot_card_inactive',
  lot_queue_incomplete: 'lot_queue_incomplete',
  lot_queue_stale: 'lot_queue_stale',
  lot_open_send: 'lot_open_send',
  lot_execution_open_sends: 'lot_execution_open_sends',
  lot_execution_held: 'lot_execution_held',
  lot_execution_interrupted: 'lot_execution_interrupted',
  lot_execution_not_started: 'lot_execution_not_started',
  lot_execution_unproven: 'lot_execution_unproven',
  lot_execution_grantee: 'lot_execution_grantee',
  lot_execution_controller: 'lot_execution_controller',
  lot_execution_stale: 'lot_execution_stale',
  lot_execution_replica: 'lot_execution_replica',
  lot_execution_concurrent: 'lot_execution_concurrent',
  lot_frontier_too_wide: 'lot_frontier_too_wide',
  lot_executions_full: 'lot_executions_full',
  lot_broker_mismatch: 'lot_broker_mismatch',
  lot_quarantined: 'lot_quarantined'
}

const MAX_IDS = 500
const MAX_ID_LENGTH = 200
const MAX_NAME_LENGTH = 120

/** What one gesture reads of the window, resolved once. */
export interface LotGestureContext {
  endpoint: BrokerEndpoint
  projectKey: string
  groupId: string
  groupSecretHash: string | null
  /** The run the window has published, with the group it was published for. */
  run: { runRef: string; groupId: string } | null
}

export interface LotGestureDeps {
  open: () => LotGestureContext
  /** The session a resumed lot is handed to; null when there is none. */
  lead: () => string | null
  /** The operator's own dispatch of one lot. */
  dispatch: (lotId: string) => Promise<DispatchResult>
  /** Called once the broker handed a resumed lot to this window, whose watcher may now advance it. */
  resumed: (lotId: string) => void
  /** The log file alone: an error may quote the broker, and a paired phone reads the journal. */
  trace: (message: string, error: unknown) => void
  /** The journal: constant text only. */
  reportError: (message: string) => void
}

export interface LotGestures {
  list: () => Promise<LotGestureResult<{ lots: RoadmapLot[]; writable: boolean }>>
  state: (lotId: unknown) => Promise<LotGestureResult<{ state: RoadmapLotState }>>
  create: (name: unknown) => Promise<LotGestureResult<{ lot: RoadmapLot }>>
  rename: (lotId: unknown, name: unknown) => Promise<LotGestureResult<{ lot: RoadmapLot }>>
  remove: (lotId: unknown) => Promise<LotGestureResult<{ lot: RoadmapLot; released: string[] }>>
  move: (ids: unknown, from: unknown, to: unknown) => Promise<LotGestureResult<{ items: RoadmapItem[] }>>
  order: (
    lotId: unknown,
    waves: unknown,
    expectedQueueRev: unknown
  ) => Promise<LotGestureResult<{ queueRev: number; items: RoadmapItem[] }>>
  resume: (lotId: unknown, expectedEpoch: unknown) => Promise<LotGestureResult<{ epoch: number }>>
  closeExecution: (
    lotId: unknown,
    expectedEpoch: unknown,
    confirmCardIds: unknown
  ) => Promise<LotGestureResult<{ settled: string[] }>>
  removeSend: (lotId: unknown, expectedEpoch: unknown, cardId: unknown) => Promise<LotGestureResult<{ settled: number }>>
  /** `digest` is the one of the branch state the operator read. */
  confirmBranch: (lotId: unknown, digest: unknown) => Promise<LotGestureResult<{ digest: string }>>
  dispatch: (lotId: unknown) => Promise<DispatchResult>
}

class LotRefused extends Error {
  constructor(
    readonly code: LotGestureCode,
    detail: string,
    readonly openCardIds?: string[]
  ) {
    super(`${code}: ${detail}`)
    this.name = 'LotRefused'
  }
}

function invalid(what: string): never {
  throw new LotRefused('lot_invalid_request', what)
}

const isId = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && v.length <= MAX_ID_LENGTH && oneLine(v) === v

const idArg = (v: unknown, what: string): string => (isId(v) ? v : invalid(what))

const namedLot = (v: unknown): string =>
  isId(v) && isNamedRoadmapLot(v) ? v : invalid('a lot id other than the default one is required')

const lotRef = (v: unknown): string | null => (v === null ? null : idArg(v, 'a lot id or null is required'))

const idList = (v: unknown): string[] =>
  Array.isArray(v) && v.length <= MAX_IDS && v.every(isId) ? v : invalid('a list of card ids is required')

const countArg = (v: unknown, min: number): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : invalid(`an integer of at least ${min} is required`)

const digestArg = (v: unknown): string =>
  typeof v === 'string' && LOT_BRANCH_DIGEST.test(v) ? v : invalid('the digest of a branch state is 64 lowercase hex characters')

function nameArg(v: unknown): string {
  const name = typeof v === 'string' && oneLine(v) === v ? v.trim() : ''
  if (name === '' || name.length > MAX_NAME_LENGTH) invalid(`a lot name of 1 to ${MAX_NAME_LENGTH} characters is required`)
  return name
}

function wavesArg(v: unknown): string[][] {
  const bound = `waves of at most ${MAX_IDS} card ids in all are required`
  if (!Array.isArray(v) || v.length > MAX_IDS) invalid(bound)
  // Sized wave by wave, so nothing walks an oversized argument.
  let total = 0
  for (const wave of v) {
    if (!Array.isArray(wave) || (total += wave.length) > MAX_IDS || !wave.every(isId)) invalid(bound)
  }
  const waves = v as string[][]
  const checked = validateReorderWaves(waves.flat(), waves)
  return checked.ok ? checked.waves : invalid(checked.error)
}

function refusalOf(error: unknown): LotGestureRefusal {
  const refusal = (code: LotGestureCode, openCardIds?: string[]): LotGestureRefusal => ({
    ok: false,
    code,
    ...(openCardIds ? { openCardIds } : {})
  })
  if (error instanceof LotRefused) return refusal(error.code, error.openCardIds)
  if (!(error instanceof RoadmapRequestError)) return refusal('failed')
  const body = (error.body ?? {}) as { code?: unknown; open_card_ids?: unknown }
  const open = Array.isArray(body.open_card_ids) && body.open_card_ids.every(isId) ? body.open_card_ids : undefined
  if (typeof body.code === 'string' && Object.hasOwn(BROKER_CODES, body.code)) {
    return refusal(BROKER_CODES[body.code as BrokerLotCode], open)
  }
  // Every refusal of a lot route carries a code: a bare 404 is a broker without the route.
  return refusal(error.status === 404 && body.code === undefined ? 'unsupported' : 'failed')
}

export function createLotGestures(deps: LotGestureDeps): LotGestures {
  const attempt = async <T extends object>(
    what: string,
    lotId: unknown,
    work: () => Promise<T>
  ): Promise<LotGestureResult<T>> => {
    try {
      return { ok: true, ...(await work()) }
    } catch (e) {
      const refused = refusalOf(e)
      const target = isId(lotId) ? ` on "${lotId}"` : ''
      deps.trace(`lot ${what} refused${target}: ${refused.code}`, e)
      if (refused.code === 'failed') {
        const status = e instanceof RoadmapRequestError ? ` (HTTP ${e.status})` : ''
        deps.reportError(`lot ${what} failed${target}${status}, detail in the Deck log file`)
      }
      return refused
    }
  }

  return {
    list: () =>
      attempt('list', null, async () => {
        const { endpoint, projectKey } = deps.open()
        return listRoadmapLots(endpoint, projectKey)
      }),
    state: (lotId) =>
      attempt('state', lotId, async () => {
        const id = idArg(lotId, 'a lot id is required')
        const { endpoint, projectKey } = deps.open()
        return { state: await fetchLotExecutionState(endpoint, projectKey, id) }
      }),
    create: (name) =>
      attempt('create', null, async () => {
        const wanted = nameArg(name)
        const { endpoint, projectKey } = deps.open()
        return { lot: await createRoadmapLot(endpoint, projectKey, wanted) }
      }),
    rename: (lotId, name) =>
      attempt('rename', lotId, async () => {
        const request = { lotId: namedLot(lotId), name: nameArg(name) }
        const { endpoint, projectKey } = deps.open()
        return { lot: await renameRoadmapLot(endpoint, { projectKey, ...request }) }
      }),
    remove: (lotId) =>
      attempt('delete', lotId, async () => {
        const id = namedLot(lotId)
        const { endpoint, projectKey } = deps.open()
        return deleteRoadmapLot(endpoint, { projectKey, lotId: id })
      }),
    move: (ids, from, to) =>
      attempt('move', to, async () => {
        const request = { ids: idList(ids), from: lotRef(from), to: lotRef(to) }
        if (request.ids.length === 0) invalid('a move names at least one card')
        const { endpoint, projectKey } = deps.open()
        return { items: await moveRoadmapLot(endpoint, { projectKey, ...request }) }
      }),
    order: (lotId, waves, expectedQueueRev) =>
      attempt('order', lotId, async () => {
        const request = {
          lotId: namedLot(lotId),
          waves: wavesArg(waves),
          expectedQueueRev: countArg(expectedQueueRev, 0)
        }
        const { endpoint, projectKey } = deps.open()
        const answer = await orderRoadmapLot(endpoint, { projectKey, ...request })
        return { queueRev: answer.queue_rev, items: answer.items }
      }),
    resume: (lotId, expectedEpoch) =>
      attempt('resume', lotId, async () => {
        const request = { lotId: namedLot(lotId), expectedEpoch: countArg(expectedEpoch, 1) }
        const { endpoint, projectKey, groupId, groupSecretHash, run } = deps.open()
        const runRef = windowRunRef(run, groupId)
        if (runRef === null) throw new LotRefused('lot_execution_unproven', 'this window has no live run for its group')
        const toPeerId = deps.lead()
        if (toPeerId === null) throw new LotRefused('no_lead', 'no session to hand the lot to')
        const { epoch } = await resumeLotExecution(endpoint, {
          projectKey,
          ...request,
          toPeerId,
          groupId,
          groupSecretHash,
          runRef
        })
        deps.resumed(request.lotId)
        return { epoch }
      }),
    closeExecution: (lotId, expectedEpoch, confirmCardIds) =>
      attempt('close execution', lotId, async () => {
        const request = {
          lotId: namedLot(lotId),
          expectedEpoch: countArg(expectedEpoch, 1),
          ...(confirmCardIds === undefined ? {} : { confirmCardIds: idList(confirmCardIds) })
        }
        const { endpoint, projectKey } = deps.open()
        const outcome = await closeLotExecution(endpoint, { projectKey, ...request })
        if (!outcome.closed) {
          throw new LotRefused(
            'lot_execution_open_sends',
            `${outcome.openCardIds.length} send(s) are open`,
            outcome.openCardIds
          )
        }
        return { settled: outcome.settled }
      }),
    removeSend: (lotId, expectedEpoch, cardId) =>
      attempt('remove send', lotId, async () => {
        const request = {
          lotId: idArg(lotId, 'a lot id is required'),
          expectedEpoch: countArg(expectedEpoch, 0),
          cardId: idArg(cardId, 'a card id is required')
        }
        const { endpoint, projectKey } = deps.open()
        const { settled } = await removeLotSend(endpoint, { projectKey, ...request })
        return { settled }
      }),
    confirmBranch: (lotId, digest) =>
      attempt('confirm branch', lotId, async () => {
        const request = { lotId: namedLot(lotId), digest: digestArg(digest) }
        const { endpoint, projectKey } = deps.open()
        // Read to refuse alone: the digest signed stays the one the renderer sent back.
        const { branches } = await fetchLotExecutionState(endpoint, projectKey, request.lotId)
        if (!branches) throw new LotRefused('unsupported', 'the broker tells no branch of this lot')
        if (branches.quarantined) {
          throw new LotRefused('lot_quarantined', 'the lot holds one execution under two origins')
        }
        if (branches.digest !== request.digest) {
          throw new LotRefused('lot_execution_stale', 'the branches moved since they were read')
        }
        if (branches.unread_fields) {
          throw new LotRefused('branches_unread', 'the broker tells more of the branches than this Deck reads')
        }
        if (branches.awaiting_total > 0) {
          throw new LotRefused('branches_awaiting', 'an execution of the lot rests on facts the broker does not hold')
        }
        if (branches.foreign_total > branches.foreign.length) {
          throw new LotRefused('branches_truncated', 'the lot holds more foreign executions than the operator is shown')
        }
        const { digest: confirmed } = await confirmLotBranch(endpoint, { projectKey, ...request })
        return { digest: confirmed }
      }),
    dispatch: async (lotId) => {
      if (!isId(lotId) || !isNamedRoadmapLot(lotId)) {
        deps.trace('lot dispatch refused: lot_invalid_request', new Error('a lot id other than the default one is required'))
        return { sent: false, reason: 'error' }
      }
      return deps.dispatch(lotId)
    }
  }
}

export function registerLotChannels(
  regHandle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void,
  lots: LotGestures
): void {
  regHandle('roadmapLot:list', () => lots.list())
  regHandle('roadmapLot:state', (_e, lotId) => lots.state(lotId))
  regHandle('roadmapLot:create', (_e, name) => lots.create(name))
  regHandle('roadmapLot:rename', (_e, lotId, name) => lots.rename(lotId, name))
  regHandle('roadmapLot:delete', (_e, lotId) => lots.remove(lotId))
  regHandle('roadmapLot:move', (_e, ids, from, to) => lots.move(ids, from, to))
  regHandle('roadmapLot:order', (_e, lotId, waves, rev) => lots.order(lotId, waves, rev))
  regHandle('roadmapLot:resume', (_e, lotId, epoch) => lots.resume(lotId, epoch))
  regHandle('roadmapLot:close-execution', (_e, lotId, epoch, confirmed) => lots.closeExecution(lotId, epoch, confirmed))
  regHandle('roadmapLot:remove-send', (_e, lotId, epoch, cardId) => lots.removeSend(lotId, epoch, cardId))
  regHandle('roadmapLot:confirm-branch', (_e, lotId, digest) => lots.confirmBranch(lotId, digest))
  regHandle('roadmapLot:dispatch', (_e, lotId) => lots.dispatch(lotId))
}
