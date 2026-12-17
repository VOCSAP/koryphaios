// clodex is a PROVIDER, not a CLI: its `clodex-claude` wrapper launches the
// operator's real `claude` binary against a local proxy, so an OpenAI model
// reaches a session as `--model <alias>` or `--model clodex:<provider>:<model>`
// on a Claude Code command line. Offering that section means answering four
// questions: is the wrapper on PATH, is the proxy up, which models does the
// current clodex config resolve to, and does the patched binary still match the
// installed claude. All IO is injected so the decisions are exercised under
// `bun test` without electron and without spawning anything.

import { execFile } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseRuntimeRecord, RUNTIME_FILE } from './clodex-process-io'
import { reportError } from './log'
import { buildDetectCommand } from './model-registry'
import { createMissingDirTracker } from './session-command'
import { CLODEX_WRAPPER_BIN } from './session-kind'
import { buildShellInvocation } from './shell-command'
import type { BridgeState, ModelEntry } from '../shared/models'

/** Error scope of every trace emitted by this module. */
const SCOPE = 'clodex'

/** clodex's own CLI, which owns the resolved model list. */
const CLODEX_BIN = 'clodex'
/** The binary the wrapper patches; its version decides the patch freshness. */
const CLAUDE_BIN = 'claude'

/**
 * sanitizeFlagValue's allow-list, since the value ends up on a shell command
 * line, opening on a letter or digit: the CLI reads a leading dash as an option.
 */
export const CLODEX_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,127}$/

/** A picker section stays scannable; a runaway config cannot flood it. */
export const MAX_CLODEX_MODELS = 20

const SEMVER_RE = /\d+\.\d+\.\d+/

const PROBE_TIMEOUT_MS = 15_000

export interface ClodexProbeResult {
  state: BridgeState
  models: ModelEntry[]
}

/** Injected IO: every subprocess, file read and trace of the probe. */
export interface ClodexDeps {
  /** Is `bin` on the operator's PATH (login shell, like the CLI detection)? */
  probeBin(bin: string): Promise<boolean>
  /** Run a fixed command with fixed args; never rejects for a non-zero exit. */
  run(cmd: string, args: string[]): Promise<{ code: number; stdout: string }>
  /** File content, or null when the file does not exist. Throws on any other failure. */
  readFile(path: string): string | null
  env: NodeJS.ProcessEnv
  onError(scope: string, message: string, err?: unknown): void
}

/**
 * Wrapper absent, or the probe itself unusable: the section is not offered.
 * The patch state stays 'unknown' rather than 'none' — nothing was read.
 */
export function absentBridge(): ClodexProbeResult {
  return { state: { installed: false, serverUp: false, patch: 'unknown' }, models: [] }
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

/**
 * clodex's own home resolution, so the Deck reads the same manifest the
 * wrapper wrote: `$CLODEX_HOME` when set, else `~/.clodex`.
 */
export function clodexHome(env: NodeJS.ProcessEnv): string {
  return nonEmpty(env.CLODEX_HOME) ?? join(homedir(), '.clodex')
}

/** Manifest written by `clodex patch`, holding the patched claude version. */
export function clodexManifestPath(env: NodeJS.ProcessEnv): string {
  return join(clodexHome(env), 'patch-state.json')
}

export type PatchedClaude =
  | { ok: true; path: string }
  | { ok: false; reason: 'absent' | 'unreadable' | 'invalid'; err?: unknown }

const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/

/** The claude.exe `clodex patch` rewrote, which the wrapper must run rather than a .cmd it would hand to a shell. */
export function readPatchedClaude(deps: Pick<ClodexDeps, 'readFile' | 'env'>): PatchedClaude {
  let manifest: string | null
  try {
    manifest = deps.readFile(clodexManifestPath(deps.env))
  } catch (err) {
    return { ok: false, reason: 'unreadable', err }
  }
  if (manifest === null) return { ok: false, reason: 'absent' }
  let parsed: unknown
  try {
    parsed = JSON.parse(manifest)
  } catch (err) {
    return { ok: false, reason: 'invalid', err }
  }
  const path = parsed && typeof parsed === 'object' ? (parsed as { binaryPath?: unknown }).binaryPath : undefined
  if (typeof path !== 'string' || !WINDOWS_ABSOLUTE.test(path) || !/\.exe$/i.test(path)) {
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true, path }
}

/**
 * Parse one `clodex models --json` line (an array of resolved model metadata)
 * into picker entries. The alias, else the id, is what reaches `--model`: an
 * entry whose id is missing, mistyped or outside the flag allow-list is DROPPED
 * rather than shown, since picking it would silently produce a command line
 * without a model, and an alias outside that list is ignored for the same
 * reason. An unparseable or non-array payload throws — the caller traces it.
 */
export function parseClodexModels(raw: string): ModelEntry[] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) {
    throw new Error('clodex models --json did not return a JSON array')
  }
  const out: ModelEntry[] = []
  const seen = new Set<string>()
  const aliases = new Set<string>()
  for (const item of parsed) {
    if (out.length >= MAX_CLODEX_MODELS) break
    if (!item || typeof item !== 'object') continue
    const entry = item as {
      id?: unknown
      alias?: unknown
      displayName?: unknown
      modelId?: unknown
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!CLODEX_MODEL_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    const alias = nonEmpty(entry.alias)
    const displayName = nonEmpty(entry.displayName)
    const label = alias
      ? `${alias} · ${displayName ?? nonEmpty(entry.modelId) ?? id}`
      : (displayName ?? id)
    const usable = alias && CLODEX_MODEL_ID_RE.test(alias) && !aliases.has(alias) ? alias : undefined
    if (usable) aliases.add(usable)
    out.push({ id, label, ...(usable ? { alias: usable } : {}) })
  }
  return out
}

/** From this release Claude Code is compiled ahead of time: `clodex patch` has nothing to edit. */
const FIRST_UNPATCHABLE_CLAUDE = '2.1.339'

/** Whether `versionText`, a version or a `claude --version` line, names such a build. */
export function isUnpatchableClaude(versionText: string | null): boolean {
  const version = versionText === null ? undefined : SEMVER_RE.exec(versionText)?.[0]
  return !!version && version.localeCompare(FIRST_UNPATCHABLE_CLAUDE, undefined, { numeric: true }) >= 0
}

/**
 * Compare the claude version recorded by `clodex patch` with the installed
 * one. 'none' = never patched, 'unknown' = one of the two could not be read
 * (the caller traces that case; the operator sees an inconclusive badge, never
 * a false 'fresh').
 */
export function patchStateFor(
  manifestJson: string | null,
  claudeVersionOutput: string | null
): BridgeState['patch'] {
  if (isUnpatchableClaude(claudeVersionOutput)) return 'not-needed'
  if (manifestJson === null) return 'none'
  let manifest: unknown
  try {
    manifest = JSON.parse(manifestJson)
  } catch {
    // A truncated or hand-edited manifest decides nothing; the caller traces it.
    return 'unknown'
  }
  const recorded =
    manifest && typeof manifest === 'object'
      ? (manifest as { claudeVersion?: unknown }).claudeVersion
      : undefined
  if (typeof recorded !== 'string') return 'unknown'
  const patched = SEMVER_RE.exec(recorded)?.[0]
  const installed =
    typeof claudeVersionOutput === 'string' ? SEMVER_RE.exec(claudeVersionOutput)?.[0] : undefined
  if (!patched || !installed) return 'unknown'
  return patched === installed ? 'fresh' : 'stale'
}

async function probePatchState(deps: ClodexDeps): Promise<BridgeState['patch']> {
  let version: string | null = null
  try {
    const result = await deps.run(CLAUDE_BIN, ['--version'])
    if (result.code === 0) version = result.stdout
    else deps.onError(SCOPE, `\`claude --version\` exited with code ${result.code}`)
  } catch (err) {
    deps.onError(SCOPE, '`claude --version` could not be run', err)
  }
  if (isUnpatchableClaude(version)) return 'not-needed'

  const path = clodexManifestPath(deps.env)
  let manifest: string | null
  try {
    manifest = deps.readFile(path)
  } catch (err) {
    deps.onError(SCOPE, `patch manifest ${path} could not be read`, err)
    return 'unknown'
  }

  const state = patchStateFor(manifest, version)
  if (state === 'unknown') {
    deps.onError(SCOPE, `patch freshness undecidable from ${path} and \`claude --version\``)
  }
  return state
}

/**
 * Full bridge probe. An absent wrapper short-circuits (nothing else is worth
 * spawning); every later step degrades on its own — a dead proxy still lists
 * models, an unreadable model list still reports the proxy — and each failure
 * leaves a trace, so a silently empty section never passes for "no models".
 */
export async function probeClodex(deps: ClodexDeps): Promise<ClodexProbeResult> {
  let installed = false
  try {
    installed = await deps.probeBin(CLODEX_WRAPPER_BIN)
  } catch (err) {
    deps.onError(SCOPE, `PATH probe for \`${CLODEX_WRAPPER_BIN}\` failed`, err)
  }
  if (!installed) return absentBridge()

  let serverUp = false
  try {
    const check = await deps.run(CLODEX_WRAPPER_BIN, ['--check'])
    serverUp = check.code === 0
  } catch (err) {
    deps.onError(SCOPE, `\`${CLODEX_WRAPPER_BIN} --check\` could not be run`, err)
  }

  let models: ModelEntry[] = []
  try {
    const listed = await deps.run(CLODEX_BIN, ['models', '--json'])
    if (listed.code === 0) models = parseClodexModels(listed.stdout)
    else deps.onError(SCOPE, `\`clodex models --json\` exited with code ${listed.code}`)
  } catch (err) {
    deps.onError(SCOPE, '`clodex models --json` returned an unusable payload', err)
    models = []
  }

  const patch = await probePatchState(deps)
  return { state: { installed, serverUp, patch }, models }
}

export function readFileIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** What comparing the running proxy's age with its config reads. */
export interface ClodexStaleDeps {
  readFile: ClodexDeps['readFile']
  /** Epoch milliseconds of the last write, or null when the file does not exist. */
  mtimeMs(path: string): number | null
  isPidAlive(pid: number): boolean
  env: NodeJS.ProcessEnv
  onError: ClodexDeps['onError']
}

/** The live server whose routes predate the current config, as `pid:startedAt`, or null. */
export type ClodexStaleCheck = () => string | null

/** The config.json fields a server turns into routes, once, when it starts. */
const ROUTE_FIELDS = ['favoriteModels', 'modelAliases', 'modelContextModes'] as const

function routeFingerprint(config: string): string {
  const parsed = JSON.parse(config) as Record<string, unknown> | null
  return JSON.stringify(ROUTE_FIELDS.map((field) => parsed?.[field] ?? null))
}

/** The server `clodex-claude` launches against: proxy before endpoint, newest first. */
function preferredServer(runtime: string, isPidAlive: ClodexStaleDeps['isPidAlive']) {
  const parsed: unknown = JSON.parse(runtime)
  if (!Array.isArray(parsed)) throw new TypeError('the clodex server list is not a JSON array')
  return parsed
    .flatMap((item) => parseRuntimeRecord(item) ?? [])
    .filter((server) => isPidAlive(server.pid))
    .sort((a, b) => Number(b.mode === 'proxy') - Number(a.mode === 'proxy') || b.startedAt - a.startedAt)[0]
}

/**
 * clodex also rewrites config.json for launches that change no route, so a
 * newer mtime counts only when the routed fields differ from those this server
 * was last seen with, or when it was never seen with any.
 */
export function createClodexStaleCheck(deps: ClodexStaleDeps): ClodexStaleCheck {
  const seen = new Map<string, string>()
  const runtimeReads = createMissingDirTracker()
  const configReads = createMissingDirTracker()
  return () => {
    const home = clodexHome(deps.env)
    let server: ReturnType<typeof preferredServer>
    try {
      const runtime = deps.readFile(join(home, RUNTIME_FILE))
      server = runtime === null ? undefined : preferredServer(runtime, deps.isPidAlive)
      runtimeReads.check(true)
    } catch (err) {
      if (runtimeReads.check(false)) deps.onError(SCOPE, 'the clodex server list could not be read', err)
      return null
    }
    if (!server) return null
    try {
      const path = join(home, 'config.json')
      // Content before mtime: a write in between then shows on the next call.
      const config = deps.readFile(path)
      const mtime = deps.mtimeMs(path)
      const fingerprint = config === null ? null : routeFingerprint(config)
      configReads.check(true)
      if (fingerprint === null || mtime === null) return null
      const key = `${server.pid}:${server.startedAt}`
      if (mtime <= server.startedAt) {
        seen.set(key, fingerprint)
        return null
      }
      return seen.get(key) === fingerprint ? null : key
    } catch (err) {
      if (configReads.check(false)) deps.onError(SCOPE, 'the clodex config could not be checked', err)
      return null
    }
  }
}

function mtimeIfExists(path: string): number | null {
  try {
    return statSync(path).mtimeMs
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** `kill(pid, 0)` as a liveness answer: only ESRCH says the process is gone. */
export function createLivenessProbe(
  kill: (pid: number, signal: 0) => unknown,
  onError: ClodexDeps['onError']
): ClodexStaleDeps['isPidAlive'] {
  const undecided = new Set<number>()
  return (pid) => {
    try {
      kill(pid, 0)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ESRCH') {
        undecided.delete(pid)
        return false
      }
      if (code !== 'EPERM') {
        if (!undecided.has(pid)) onError(SCOPE, 'the liveness of a clodex server could not be probed', err)
        undecided.add(pid)
        return true
      }
    }
    undecided.delete(pid)
    return true
  }
}

/** One instance for every caller, so the fingerprint a catalog read recorded counts at tile launch. */
export const staleClodexProxy: ClodexStaleCheck = createClodexStaleCheck({
  readFile: readFileIfExists,
  mtimeMs: mtimeIfExists,
  isPidAlive: createLivenessProbe((pid, signal) => process.kill(pid, signal), reportError),
  env: process.env,
  onError: reportError
})

/**
 * Production IO: login-shell subprocesses, same PATH resolution as the
 * frontier CLI detection (a GUI app inherits none of the operator's shell
 * PATH). Command lines are built from module constants only — nothing
 * operator-, repo- or agent-supplied is interpolated into them.
 */
export function defaultClodexDeps(shell: string): ClodexDeps {
  const runLine = (command: string): Promise<{ code: number; stdout: string }> => {
    const inv = buildShellInvocation({ command, shell, interactive: false })
    return new Promise((resolve) => {
      execFile(inv.file, inv.args, { timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
        const code = (err as { code?: unknown } | null)?.code
        resolve({ code: err ? (typeof code === 'number' ? code : 1) : 0, stdout: stdout ?? '' })
      })
    })
  }
  return {
    probeBin: async (bin) => (await runLine(buildDetectCommand(bin))).code === 0,
    run: (cmd, args) => runLine([cmd, ...args].join(' ')),
    readFile: readFileIfExists,
    env: process.env,
    onError: reportError
  }
}
