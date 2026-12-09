import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ServeChannelStartResult, ServeChannelState, ServeRevealResult, ServeStartRefusal } from '../shared/types'
import { electProjectEntry, projectEntryCandidates } from '../shared/project-dirs'
import { resolveWithin } from './explorer-service'
import {
  resolveApprovedServeConfig,
  type ServeApprovalPrompt,
  type ServeConfigReadResult
} from './serve-config'
import type { ServeService } from './serve-service'

export interface ServeIpcDeps {
  /** Throws unless the directory is in the Deck's work-dir allow-set. */
  requireWorkDir(dir: unknown): Promise<string>
  sandboxEnabled(): boolean
  readServeConfig(dir: string): Promise<ServeConfigReadResult>
  projectKey(dir: string): string
  approvalsFile(): string
  /** Native approval dialog; `servePath` is the file the operator can be sent to when it does not fit. */
  confirm(prompt: ServeApprovalPrompt, servePath: string): Promise<boolean>
  serve: Pick<ServeService, 'start' | 'stop' | 'state'>
  reportError(scope: string, message: string, error?: unknown): void
  /** The Deck log file only, never the journal: a paired phone reads the journal. */
  traceError(scope: string, message: string, error: unknown): void
  showItemInFolder(path: string): void
  /** The rolling serve log of this Deck, under its session state. */
  serveLogPath(): string
}

const SANDBOX_REFUSAL = 'starting a host server is refused in sandbox mode'

/**
 * The renderer only names a directory: the action is rebuilt here from the
 * serve.json on disk and approved again on every start, so no value from the
 * renderer reaches the spawn. A non-string directory is refused here because
 * the IPC requireWorkDir maps it to '', which resolves to the process cwd.
 */
export function createServeIpc(deps: ServeIpcDeps) {
  let servedDir: string | null = null
  let approving = false

  const status = (): ServeChannelState => ({ ...deps.serve.state(), dir: servedDir })

  const refused = (reason: ServeStartRefusal, message: string): ServeChannelStartResult => ({ ok: false, reason, message, state: status() })

  const refuse = (reason: ServeStartRefusal, message: string, error?: unknown): ServeChannelStartResult => {
    if (error === undefined) {
      deps.reportError('serve', `serve start refused (${reason}): ${message}`)
    } else {
      deps.traceError('serve', `serve start refused (${reason}): ${message}`, error)
      deps.reportError('serve', `serve start refused (${reason}): ${message}, detail in the Deck log file`)
    }
    return refused(reason, message)
  }

  const start = async (requested: unknown): Promise<ServeChannelStartResult> => {
    if (typeof requested !== 'string' || requested === '') {
      return refuse('dir', 'the directory must be a non-empty string')
    }
    let dir: string
    try {
      dir = await deps.requireWorkDir(requested)
    } catch (error) {
      return refuse('dir', 'the directory is not one of this Deck project directories', error)
    }
    if (deps.sandboxEnabled()) return refuse('sandbox', SANDBOX_REFUSAL)
    const read = await deps.readServeConfig(dir)
    if ('error' in read) {
      // The validation text quotes serve.json: it goes back to the Deck window (serve:* is never reachable from a phone) and to the log file, not to the journal.
      deps.traceError('serve', 'serve start refused (config)', read.error)
      deps.reportError('serve', 'serve start refused (config): serve.json could not be used, detail in the Deck log file')
      return refused('config', `serve.json: ${read.error}`)
    }
    // One dialog at a time: a repeated start while it is open would stack prompts for the same command.
    if (approving) return refuse('busy', 'an approval dialog for serve.json is already open')
    approving = true
    let approval: Awaited<ReturnType<typeof resolveApprovedServeConfig>>
    try {
      approval = await resolveApprovedServeConfig({
        config: read.config,
        projectKey: deps.projectKey(dir),
        approvalsFile: deps.approvalsFile(),
        confirm: (prompt) => deps.confirm(prompt, read.path)
      })
    } finally {
      approving = false
    }
    if ('error' in approval) return refuse('refused', 'the operator refused this serve command')
    // The approval dialog can stay open while the operator turns the sandbox on.
    if (deps.sandboxEnabled()) return refuse('sandbox', SANDBOX_REFUSAL)
    const started = await deps.serve.start(approval.action)
    if (started.outcome === 'busy') return refuse('busy', 'a dev server is already running for this Deck')
    if (started.outcome === 'quitting') return refuse('quitting', 'the Deck is quitting')
    if (started.outcome === 'refused') return refuse('refused', 'the serve action was not approved')
    servedDir = dir
    if (started.state.status === 'failed') {
      // The run reported its error when it failed; the state text quotes it, so it stays out of this line.
      deps.reportError('serve', 'serve start refused (failed)')
      return refused('failed', started.state.error ?? 'the dev server failed to start')
    }
    return { ok: true, dir, state: { ...started.state, dir } }
  }

  const stop = async (): Promise<ServeChannelState> => {
    await deps.serve.stop()
    return status()
  }

  // A paired phone reads the journal: a host path, or an fs error quoting one, goes to the Deck log file only.
  const revealRefused = (
    reason: Exclude<ServeRevealResult, { ok: true }>['reason'],
    message: string,
    detail?: { text: string; error: unknown }
  ): ServeRevealResult => {
    if (detail) {
      deps.traceError('serve', `serve reveal refused (${reason}): ${detail.text}`, detail.error)
      deps.reportError('serve', `serve reveal refused (${reason}): ${message}, detail in the Deck log file`)
    } else {
      deps.reportError('serve', `serve reveal refused (${reason}): ${message}`)
    }
    return { ok: false, reason }
  }

  // Only shows: creating the folder would write into a cloned repository through a .claude that may be a link.
  const reveal = async (requested: unknown): Promise<ServeRevealResult> => {
    if (typeof requested !== 'string' || requested === '') {
      return revealRefused('dir', 'the directory must be a non-empty string')
    }
    let dir: string
    try {
      dir = await deps.requireWorkDir(requested)
    } catch (error) {
      return revealRefused('dir', 'the directory is not one of this Deck project directories', {
        text: `${requested} is not one of this Deck project directories`,
        error
      })
    }
    const elected = electProjectEntry(dir, 'serve.json')
    const target = (elected ?? projectEntryCandidates(dir, 'serve.json')[0]!).rel
    for (let rel = target; ; rel = dirname(rel)) {
      let real: string
      try {
        real = await resolveWithin(dir, rel)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if ((code === 'ENOENT' || code === 'ENOTDIR') && rel !== '.') continue
        if (code === undefined) {
          return revealRefused('outside', 'the serve.json path resolves outside the project', { text: `${rel} resolves outside ${dir}`, error })
        }
        return revealRefused('failed', 'a folder of the serve.json path could not be resolved', { text: `could not resolve ${rel} in ${dir}`, error })
      }
      deps.showItemInFolder(real)
      return { ok: true, exact: elected !== null && rel === target }
    }
  }

  const revealLog = async (): Promise<ServeRevealResult> => {
    const path = deps.serveLogPath()
    try {
      await stat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return revealRefused('missing', 'no serve log yet, the dev server has not written one')
      }
      return revealRefused('failed', 'the serve log is not readable', { text: `no readable serve log at ${path}`, error })
    }
    deps.showItemInFolder(path)
    return { ok: true, exact: true }
  }

  return { status, start, stop, reveal, revealLog }
}
