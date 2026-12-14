import type { CompanionCandidateRef, CompanionCandidateView, CompanionPairingAuth } from '../shared/companion-pairing'
import type { CompanionDecisionResult, CompanionInfo, CompanionInterface } from '../shared/types'

export const COMPANION_LOCAL_FAILURE_BOUND = 5

export interface CompanionIpcDeps {
  auth: Pick<CompanionPairingAuth, 'pendingCandidates' | 'confirm' | 'reject' | 'currentEpoch'>
  /** True only for a genuine local IPC event, never for a call relayed from a companion client. */
  isLocal: (event: unknown) => boolean
  onChange: () => void
  journal: (msg: string) => void
  maxFailures?: number
  /** The server validates the selection; this layer only decides who may ask. */
  start: (selection: unknown) => Promise<CompanionInfo>
  listInterfaces: () => Promise<CompanionInterface[]>
}

function copyRef(value: unknown): CompanionCandidateRef | null {
  if (typeof value !== 'object' || value === null) return null
  const { deckId, armEpoch, candidateId, clientKeyFingerprint } = value as Record<string, unknown>
  if (
    typeof deckId !== 'string' ||
    typeof armEpoch !== 'string' ||
    typeof candidateId !== 'string' ||
    typeof clientKeyFingerprint !== 'string'
  ) {
    return null
  }
  return { deckId, armEpoch, candidateId, clientKeyFingerprint }
}

export function createCompanionIpc(deps: CompanionIpcDeps) {
  const bound = deps.maxFailures ?? COMPANION_LOCAL_FAILURE_BOUND
  let failuresEpoch: string | null = null
  let failures = 0

  function requireLocal(event: unknown, channel: string): void {
    if (!deps.isLocal(event)) throw new Error(`${channel} refused: not a local caller`)
  }

  function decide(
    event: unknown,
    channel: string,
    ref: CompanionCandidateRef,
    act: (ref: CompanionCandidateRef) => ReturnType<CompanionPairingAuth['confirm']>
  ): CompanionDecisionResult {
    requireLocal(event, channel)
    if (deps.auth.currentEpoch !== failuresEpoch) {
      failuresEpoch = deps.auth.currentEpoch
      failures = 0
    }
    if (failures >= bound) {
      deps.journal(`companion: ${channel} refused, too many failed local attempts`)
      return { ok: false, reason: 'locked' }
    }
    const tuple = copyRef(ref)
    const result = tuple ? act(tuple) : ({ ok: false, reason: 'mismatch' } as const)
    if (!result.ok) failures += 1
    else deps.onChange()
    return result
  }

  return {
    start(event: unknown, selection: unknown): Promise<CompanionInfo> {
      requireLocal(event, 'companion:start')
      return deps.start(selection)
    },
    interfaces(event: unknown): Promise<CompanionInterface[]> {
      requireLocal(event, 'companion:interfaces')
      return deps.listInterfaces()
    },
    candidates(event: unknown): CompanionCandidateView[] {
      requireLocal(event, 'companion:candidates')
      return deps.auth.pendingCandidates()
    },
    confirm(event: unknown, ref: CompanionCandidateRef): CompanionDecisionResult {
      return decide(event, 'companion:confirm', ref, (r) => deps.auth.confirm(r))
    },
    reject(event: unknown, ref: CompanionCandidateRef): CompanionDecisionResult {
      return decide(event, 'companion:reject', ref, (r) => deps.auth.reject(r))
    }
  }
}
