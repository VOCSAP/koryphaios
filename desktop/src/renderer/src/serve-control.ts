import type { ServeChannelState, ServeStartRefusal } from '../../shared/types'

export type ServeBadgeKind = 'starting' | 'ready' | 'stopping' | 'failed'

export interface ServeControl {
  /** What a click on the toolbar button does; null while the button is disabled. */
  action: 'start' | 'stop' | null
  disabled: boolean
  titleKey: string
  badge: { kind: ServeBadgeKind; labelKey: string; text?: string } | null
}

/** The sandbox gates starting a server, never stopping one already running. */
export function serveControl(
  state: Pick<ServeChannelState, 'status' | 'url' | 'error'> | null,
  opts: { sandboxEnabled: boolean; pending: boolean; stopPending: boolean }
): ServeControl {
  const status = state?.status ?? 'idle'
  if (opts.stopPending && status === 'ready') {
    return { action: null, disabled: true, titleKey: 'serve.stopping', badge: { kind: 'stopping', labelKey: 'serve.badgeStopping' } }
  }
  if (status === 'starting') {
    return { action: null, disabled: true, titleKey: 'serve.starting', badge: { kind: 'starting', labelKey: 'serve.badgeStarting' } }
  }
  if (opts.pending && status !== 'ready' && status !== 'stopping') {
    return { action: null, disabled: true, titleKey: 'serve.approving', badge: { kind: 'starting', labelKey: 'serve.badgeApproving' } }
  }
  if (status === 'stopping') {
    return { action: null, disabled: true, titleKey: 'serve.stopping', badge: { kind: 'stopping', labelKey: 'serve.badgeStopping' } }
  }
  if (status === 'ready') {
    return {
      action: 'stop',
      disabled: false,
      titleKey: 'serve.stop',
      badge: { kind: 'ready', labelKey: 'serve.badgeReady', ...(state?.url ? { text: state.url } : {}) }
    }
  }
  const failed: ServeControl['badge'] =
    status === 'failed'
      ? { kind: 'failed', labelKey: 'serve.badgeFailed', ...(state?.error ? { text: state.error } : {}) }
      : null
  if (opts.sandboxEnabled) {
    return { action: null, disabled: true, titleKey: 'serve.sandboxDisabled', badge: failed }
  }
  return { action: 'start', disabled: false, titleKey: status === 'failed' ? 'serve.retry' : 'serve.start', badge: failed }
}

/**
 * The url the webview should load for this state change, or null. Only the
 * transition INTO ready navigates: every later serve:changed of the same run
 * repeats ready, and reloading on each would wipe the page the operator is on.
 */
export function servedUrlToLoad(prev: Pick<ServeChannelState, 'status' | 'url'> | null, next: Pick<ServeChannelState, 'status' | 'url'>): string | null {
  if (next.status !== 'ready' || !next.url) return null
  if (prev?.status === 'ready' && prev.url === next.url) return null
  return next.url
}

/** 'failed' is not toasted: serve:changed already carries it to the failed badge. */
export function serveRefusalOutcome(
  reason: ServeStartRefusal
): { kind: 'panel' } | { kind: 'badge' } | { kind: 'toast'; key: string; variant: 'info' | 'error' } {
  switch (reason) {
    case 'config':
      return { kind: 'panel' }
    case 'failed':
      return { kind: 'badge' }
    case 'refused':
      // The operator's own answer in the approval dialog: information, not a fault.
      return { kind: 'toast', key: 'serve.refusedApproval', variant: 'info' }
    case 'dir':
      return { kind: 'toast', key: 'serve.refusedDir', variant: 'error' }
    case 'sandbox':
      return { kind: 'toast', key: 'serve.refusedSandbox', variant: 'error' }
    case 'busy':
      return { kind: 'toast', key: 'serve.refusedBusy', variant: 'error' }
    case 'quitting':
      return { kind: 'toast', key: 'serve.refusedQuitting', variant: 'error' }
  }
}
