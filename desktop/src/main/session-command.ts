// Fork-on-every-resume: a new session launches with its own --session-id;
// resuming forks the previous session into a fresh id so two live processes
// never share a session id. The resume form omits stored args and never
// re-passes --agent/--model, which Claude Code auto-restores on --fork-session.
// The initial prompt is typed into the live terminal once it's up, not composed
// into the spawned command line — argv on this interactive-PTY path can't be
// redirected to stdin/file without breaking live keystrokes.

import { join, posix } from 'node:path'
import { isToolNameList } from '../shared/tool-names'
import { sanitizeFlagValue } from '../shared/flag-value'
import { claudePluginOmissions } from './mods-working-copy'
import {
  clodexRelayArgvIssue,
  dialectArgvIssue,
  parseArgvText,
  quoteArgvToken,
  renderArgvForShell,
  renderCommandForShell,
  reservedArgvIssue,
  type SessionCommand,
  type ShellDialect
} from './session-argv'
import { CLODEX_WRAPPER_BIN, isClaudeLaunch, isClodexLaunch } from './session-kind'

/**
 * Pulled out as a pure constant so index.ts's host resolution and
 * sandbox-command.ts's sandboxed-copy basename stay pinned to the same string
 * without an import cycle (sandbox-command.ts cannot import the electron-heavy
 * index.ts).
 */
export const DECK_PLUGIN_DIRNAME = 'deck-plugin'
export const DECK_LEAD_PLUGIN_DIRNAME = 'deck-lead-plugin'
const SANDBOX_CLAUDE_DIR = '/home/kory/.claude'
export const SANDBOX_DECK_PLUGIN_DIR = posix.join(SANDBOX_CLAUDE_DIR, DECK_PLUGIN_DIRNAME)

/**
 * Pure decision behind index.ts's getDeckPluginDir: a packaged app reads the
 * plugin from `resourcesPath`, a dev checkout reads it from the repo via
 * `appPath`. Extracted here instead of left inline in index.ts (an
 * electron-importing module) so this exact resolution -- and in particular
 * its basename -- is bun-testable against SANDBOX_DECK_PLUGIN_NAME. Before
 * this existed, the reviewer measured the invariant "the copy's destination
 * basename equals what --plugin-dir is rewritten to" as asserted by comment
 * only, unreachable by any test.
 */
export function deckPluginDirFor(isPackaged: boolean, resourcesPath: string, appPath: string): string {
  return join(isPackaged ? resourcesPath : appPath, DECK_PLUGIN_DIRNAME)
}

export function deckLeadPluginDirFor(isPackaged: boolean, resourcesPath: string, appPath: string): string {
  return join(isPackaged ? resourcesPath : appPath, DECK_LEAD_PLUGIN_DIRNAME)
}

export const MODS_DIRNAME = 'mods'

export function modsDirFor(isPackaged: boolean, resourcesPath: string, appPath: string): string {
  return join(isPackaged ? resourcesPath : appPath, MODS_DIRNAME)
}

export type SpawnMode = 'fresh' | 'resume'

export interface SessionCommandInput {
  /** Base launch command (resolved launchCommand or a per-session override). */
  baseCommand: string
  /** The session id to launch under. For resume this is the NEW (forked) id. */
  sessionId: string
  /** For resume: the previous session id to --resume from. */
  prevSessionId?: string
  /** Extra launch args appended on a fresh launch only (e.g. "--agent foo"). */
  args?: string
  /**
   * `--model` of a resume, for a tile whose stored model must win over the one
   * --fork-session restores from the transcript. A fresh launch carries it in args.
   */
  resumeModel?: string
  /**
   * Reasoning effort level for `--effort`. Re-passed on BOTH fresh and resume
   * (unlike --agent/--model, --effort is not auto-restored by --fork-session).
   * Empty/undefined => omit the flag entirely (Claude's default effort).
   */
  effort?: string
  /** Absolute paths to embedded plugins, passed on both fresh and resumed sessions. */
  pluginDirs?: readonly string[]
  /**
   * Path to a generated .mcp config, emitted as `--mcp-config "<path>"` on
   * BOTH fresh and resume (not restored by --fork-session, like --effort).
   * Used by the supervisor's deck-control bridge (PLAN C5).
   */
  mcpConfig?: string
  /**
   * Emitted as `--strict-mcp-config` on BOTH fresh and resume, next to
   * --mcp-config: --fork-session restores neither, so a resumed tile would
   * otherwise reload every user MCP server.
   */
  strictMcpConfig?: boolean
  /**
   * Emitted as `--disallowedTools "<a,b>"` on BOTH fresh and resume:
   * --fork-session does not restore it, so a resumed read-only or demo tile
   * would get Bash and Write back. Every name is checked against the tool-name
   * allow-list and the line is refused, never trimmed, on a bad one.
   */
  disallowedTools?: readonly string[]
  /**
   * Path to a generated system-prompt extension, emitted as
   * `--append-system-prompt-file "<path>"` on BOTH fresh and resume (the
   * system prompt is rebuilt at every launch). Used to anchor the
   * supervisor's role at harness level (PLAN C8).
   */
  appendSystemPromptFile?: string
  /** Generated Claude settings value, emitted once on fresh and resume launches. */
  settings?: string
  /**
   * Shell that will read the line: a sandbox runs the container's bash whatever the host is.
   * Absent => the host's own (PowerShell on win32, POSIX elsewhere).
   */
  dialect?: ShellDialect
  /** The launch runs in a sandbox, where the Deck owns --plugin-dir. */
  sandboxed?: boolean
  /** An interactive profile or an explicit shell reads the base command, so it may hold shell syntax. */
  shellOwnsBase?: boolean
  mode: SpawnMode
}

/**
 * A flag the Deck composes itself, kept apart from its spelling so that one
 * list yields both the shell line and the argv.
 */
interface DeckFlag {
  name: string
  /** Absent for a switch. */
  value?: string
  /** 'single': quoted for the destination dialect. Otherwise the value is double-quoted. */
  quote?: 'single'
}

function defaultDialect(): ShellDialect {
  return process.platform === 'win32' ? 'powershell' : 'posix'
}

function renderDeckFlags(flags: readonly DeckFlag[], dialect: ShellDialect): string {
  return flags
    .map((flag) => {
      if (flag.value === undefined) return ` ${flag.name}`
      return ` ${flag.name} ${flag.quote === 'single' ? quoteArgvToken(flag.value, dialect) : `"${flag.value}"`}`
    })
    .join('')
}

function deckFlagsArgv(flags: readonly DeckFlag[]): string[] {
  return flags.flatMap((flag) => (flag.value === undefined ? [flag.name] : [flag.name, flag.value]))
}

/** The model a fresh launch of these free args hands the CLI, which keeps the last `--model`. */
export function modelInArgs(args: string): string | undefined {
  const parsed = parseArgvText(args.trim())
  if (!parsed.ok) return undefined
  let model: string | undefined
  parsed.argv.forEach((token, i) => {
    if (token === '--model') model = parsed.argv[i + 1]
    else if (token.startsWith('--model=')) model = token.slice('--model='.length)
  })
  return model
}

function resumeModelFlags(model?: string): DeckFlag[] {
  const m = sanitizeFlagValue(model ?? '')
  return m ? [{ name: '--model', value: m }] : []
}

/**
 * Sanitized and double-quoted the same way as the agent/model flags built
 * alongside it, closing this field for every caller at once — the operator's
 * menu, a template, a restored workspace, and a deck-control agent — rather
 * than one entry point at a time.
 */
function effortFlags(effort?: string): DeckFlag[] {
  const e = sanitizeFlagValue(effort ?? '')
  return e ? [{ name: '--effort', value: e }] : []
}

function mcpConfigFlags(mcpConfig?: string): DeckFlag[] {
  const p = mcpConfig?.trim()
  return p ? [{ name: '--mcp-config', value: p }] : []
}

function strictMcpConfigFlags(strict?: boolean): DeckFlag[] {
  return strict === true ? [{ name: '--strict-mcp-config' }] : []
}

/** Throws on a name outside the allow-list. */
function disallowedToolsFlags(tools?: readonly string[]): DeckFlag[] {
  if (tools === undefined || tools.length === 0) return []
  if (!isToolNameList(tools)) throw new Error('disallowedTools holds a name outside the tool-name allow-list')
  return [{ name: '--disallowedTools', value: tools.join(',') }]
}

function appendSystemPromptFlags(path?: string): DeckFlag[] {
  const p = path?.trim()
  return p ? [{ name: '--append-system-prompt-file', value: p }] : []
}

function settingsFlags(settings?: string): DeckFlag[] {
  const value = settings?.trim()
  return value ? [{ name: '--settings', value, quote: 'single' }] : []
}

/** One `--plugin-dir` for every non-empty embedded plugin directory. */
function pluginFlags(pluginDirs?: readonly string[]): DeckFlag[] {
  return (pluginDirs ?? [])
    .map((pluginDir) => pluginDir.trim())
    .filter(Boolean)
    .map((pluginDir) => ({ name: '--plugin-dir', value: pluginDir }))
}

const SHELL_SYNTAX = /[|&;<>(){}[\]*?~#!%^,@\r\n]/

const BASE_NOT_PLAIN =
  'contain a base command that is not plain words (variable, operator, brace, bracket or substitution) and no shell is set to read it'

/**
 * The base as an argv, when it is plain words and quotes. Null when a shell
 * reads more into it than the grammar does (expansion, operators, a leading
 * variable assignment), so the line stays a shell command.
 */
function plainBaseArgv(base: string, dialect: ShellDialect): string[] | null {
  if (/[$`]/.test(base)) return null
  const outsideQuotes = base.replace(/"[^"]*"|'[^']*'/g, '')
  if (SHELL_SYNTAX.test(outsideQuotes)) return null
  if (dialect === 'posix' && outsideQuotes.includes('\\')) return null
  const parsed = parseArgvText(base)
  if (!parsed.ok || parsed.argv.length === 0) return null
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(parsed.argv[0]!)) return null
  return parsed.argv
}

function shellBaseIssue(base: string): string | undefined {
  if (base.includes('$(') || base.includes('`') || base.includes('${') || /\$[A-Za-z_]/.test(base)) {
    return 'contain a shell substitution'
  }
  if (/(?:^|\s)--(?=\s|$)/.test(base)) return 'contain a bare option separator'
  const normalized = base.replace(/["'\\^]/g, '')
  return normalized.includes('--settings') ? 'contain a settings flag that is managed by the Deck' : undefined
}

export function claudeSettingsIssue(
  base: string,
  args: string | undefined,
  sandboxed = false,
  dialect: ShellDialect = 'posix',
  shellOwnsBase = false
): string | undefined {
  const baseArgv = plainBaseArgv(base, dialect)
  if (baseArgv === null && base.trim() !== '' && !shellOwnsBase) return BASE_NOT_PLAIN
  const relay = clodexRelays(base, baseArgv, dialect)
  const baseIssue = baseArgv
    ? reservedArgvIssue(baseArgv, { sandboxed }) ??
      (shellOwnsBase ? undefined : dialectArgvIssue(baseArgv, dialect)) ??
      (relay ? clodexRelayArgvIssue(baseArgv.slice(1)) : undefined)
    : shellBaseIssue(base)
  if (baseIssue) return baseIssue
  const extra = args?.trim()
  if (!extra) return undefined
  const parsed = parseArgvText(extra)
  if (!parsed.ok) return parsed.reason
  return reservedArgvIssue(parsed.argv, { sandboxed }) ?? dialectArgvIssue(parsed.argv, dialect) ?? (relay ? clodexRelayArgvIssue(parsed.argv) : undefined)
}

/** The program is read from the parsed base too: isClodexLaunch does not read a path in apostrophes. */
function clodexRelays(base: string, baseArgv: readonly string[] | null, dialect: ShellDialect): boolean {
  if (dialect !== 'powershell') return false
  const program = baseArgv?.[0]?.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/, '')
  return program === CLODEX_WRAPPER_BIN || isClodexLaunch(base)
}

export function pluginDirsForTile(
  deckPluginDir: string,
  deckLeadPluginDir: () => string,
  hasDeckLeadTools: boolean,
  sandboxed: boolean,
  modDirs: readonly string[] = [],
  omittedModDirs: readonly string[] = []
): { pluginDirs: readonly string[]; rolePluginOmitted: boolean } {
  const activeModDirs = sandboxed ? modDirs : modDirs.filter((dir) => !omittedModDirs.includes(dir))
  if (sandboxed) {
    return {
      pluginDirs: deckPluginDir.trim() ? [SANDBOX_DECK_PLUGIN_DIR, ...activeModDirs] : [...activeModDirs],
      rolePluginOmitted: hasDeckLeadTools
    }
  }
  if (!hasDeckLeadTools) return { pluginDirs: [deckPluginDir, ...activeModDirs], rolePluginOmitted: false }
  return { pluginDirs: [deckPluginDir, deckLeadPluginDir(), ...activeModDirs], rolePluginOmitted: false }
}

export interface PluginDirsWithClaudePluginOmissionsInput {
  deckPluginDir: string
  deckLeadPluginDir: () => string
  hasDeckLeadTools: boolean
  sandboxed: boolean
  modDirs: readonly string[]
  modCopies: readonly { plugin: string; hostDir: string }[]
  globalSettings: string
  cwd: string
  trace: (message: string) => void
  reportRolePluginOmitted: () => void
}

export function pluginDirsWithClaudePluginOmissions(input: PluginDirsWithClaudePluginOmissionsInput): readonly string[] {
  const omissions = input.sandboxed ? [] : claudePluginOmissions(input.globalSettings, input.cwd, input.modCopies)
  for (const omission of omissions) input.trace(`mod "${omission.plugin}" omitted because it is active in ${omission.source}`)
  const selected = pluginDirsForTile(
    input.deckPluginDir,
    input.deckLeadPluginDir,
    input.hasDeckLeadTools,
    input.sandboxed,
    input.modDirs,
    omissions.map((omission) => omission.hostDir)
  )
  if (selected.rolePluginOmitted) input.reportRolePluginOmitted()
  return selected.pluginDirs
}

export interface PluginDirsResolverDeps {
  deckPluginDir: () => string
  deckLeadPluginDir: () => string
  globalSettings: string
  trace: (message: string) => void
  reportRolePluginOmitted: () => void
}

export function makePluginDirsResolver(deps: PluginDirsResolverDeps): (
  hasDeckLeadTools: boolean,
  sandboxed: boolean,
  modDirs?: readonly string[],
  modCopies?: readonly { plugin: string; hostDir: string }[],
  cwd?: string
) => readonly string[] {
  return (hasDeckLeadTools, sandboxed, modDirs = [], modCopies = [], cwd = '') => pluginDirsWithClaudePluginOmissions({
    deckPluginDir: deps.deckPluginDir(),
    deckLeadPluginDir: deps.deckLeadPluginDir,
    hasDeckLeadTools,
    sandboxed,
    modDirs,
    modCopies,
    globalSettings: deps.globalSettings,
    cwd,
    trace: deps.trace,
    reportRolePluginOmitted: deps.reportRolePluginOmitted
  })
}

/**
 * Reports a missing plugin dir exactly once per episode of absence, not once
 * per process (too late for a mid-run deletion) nor once per spawn (log spam
 * for an ordinary dev checkout with no plugin build).
 * Pure state machine with no fs/electron import, so the transition semantics
 * are unit-testable under bun independently of the caller's impure
 * existsSync/reportError wiring.
 */
export function createMissingDirTracker(): { check(exists: boolean): boolean } {
  let reported = false
  return {
    /**
     * Call with whether the watched dir currently exists. Returns true
     * exactly once per transition into "missing" -- covers both "already
     * missing at the very first check" and "was present, just disappeared".
     * Returns false on every subsequent call while it stays missing (no
     * spam), and re-arms (next disappearance reports again) as soon as a
     * call observes the dir present again.
     */
    check(exists: boolean): boolean {
      if (exists) {
        reported = false
        return false
      }
      if (reported) return false
      reported = true
      return true
    }
  }
}

/**
 * Quote a free-text prompt as ONE argument of the command string the PTY shell
 * parses (shell-command.ts: POSIX `sh -l -c "<cmd>"`, win32 PowerShell
 * `-Command <cmd>`). Single quotes are the only quoting that is inert in both
 * flavours (no $/backtick expansion); the embedded-quote escape differs:
 * POSIX `'\''`, PowerShell doubles it (`''`) and also the typographic
 * apostrophes it reads as a closing quote. Newlines survive inside quotes.
 */
export function quotePromptArg(prompt: string, plat: NodeJS.Platform = process.platform): string {
  return quoteArgvToken(prompt, plat === 'win32' ? 'powershell' : 'posix')
}

export { sanitizeFlagValue }

interface FreeArgs {
  text: string
  argv: string[]
}

const NO_FREE_ARGS: FreeArgs = { text: '', argv: [] }

/**
 * The free args of a claude launch, compiled by the closed grammar and
 * rendered one token at a time; throws on a reserved token or one the dialect
 * cannot pass intact. Any other launch keeps them as verbatim shell text.
 */
function freeArgs(base: string, args: string | undefined, dialect: ShellDialect, sandboxed: boolean, relay: boolean): FreeArgs {
  const extra = args?.trim()
  if (!extra) return NO_FREE_ARGS
  if (!isClaudeLaunch(base) && !relay) return { text: extra, argv: [] }
  const parsed = parseArgvText(extra)
  if (!parsed.ok) throw new Error(`args ${parsed.reason}`)
  const issue =
    reservedArgvIssue(parsed.argv, { sandboxed }) ??
    dialectArgvIssue(parsed.argv, dialect) ??
    (relay ? clodexRelayArgvIssue(parsed.argv) : undefined)
  if (issue) throw new Error(`args ${issue}`)
  return { text: renderArgvForShell(parsed.argv, dialect), argv: parsed.argv }
}

interface Launch {
  base: string
  dialect: ShellDialect
  baseArgv: string[] | null
  before: DeckFlag[]
  free: FreeArgs
  after: DeckFlag[]
}

function composeLaunch(input: SessionCommandInput): Launch {
  const base = input.baseCommand.trim()
  const dialect = input.dialect ?? defaultDialect()
  const claude = isClaudeLaunch(base)
  const plain = claude ? plainBaseArgv(base, dialect) : null
  if (claude && base !== '' && plain === null && input.shellOwnsBase !== true) throw new Error(`Claude launch ${BASE_NOT_PLAIN.replace(/^contain/, 'contains')}`)
  const baseArgv = input.shellOwnsBase === true ? null : plain
  const relayArgv = claude ? plain : plainBaseArgv(base, dialect)
  const relay = clodexRelays(base, relayArgv, dialect)
  const relayIssue = relay && relayArgv ? clodexRelayArgvIssue(relayArgv.slice(1)) : undefined
  if (relayIssue) throw new Error(`Claude launch base ${relayIssue.replace(/^contain/, 'contains')}`)
  const head = [
    ...pluginFlags(input.pluginDirs),
    ...mcpConfigFlags(input.mcpConfig),
    ...strictMcpConfigFlags(input.strictMcpConfig),
    ...disallowedToolsFlags(input.disallowedTools),
    ...appendSystemPromptFlags(input.appendSystemPromptFile)
  ]

  if (input.mode === 'resume' && input.prevSessionId) {
    // No args / --agent: Claude auto-restores them on --fork-session, and the
    // model too unless resumeModel overrides it.
    // --effort, --mcp-config, --strict-mcp-config, --disallowedTools and
    // --settings are the exceptions (not auto-restored). --append-system-prompt-file
    // is restored from the transcript's prompt snapshot; re-passing it does not duplicate it.
    // Ids are quoted although UUID-shaped: prevSessionId can come from a file in a dir mounted into sandbox containers.
    return {
      base,
      dialect,
      baseArgv,
      before: [
        ...head,
        { name: '--resume', value: input.prevSessionId },
        { name: '--fork-session' },
        { name: '--session-id', value: input.sessionId },
        ...resumeModelFlags(input.resumeModel),
        ...effortFlags(input.effort),
        ...settingsFlags(input.settings)
      ],
      free: NO_FREE_ARGS,
      after: []
    }
  }

  // Both launches end with the Deck settings: Claude keeps the last --settings it sees.
  return {
    base,
    dialect,
    baseArgv,
    before: [...head, { name: '--session-id', value: input.sessionId }],
    free: freeArgs(base, input.args, dialect, input.sandboxed === true, relay),
    after: [...effortFlags(input.effort), ...settingsFlags(input.settings)]
  }
}

function renderLine({ base, dialect, baseArgv, before, free, after }: Launch): string {
  const head = baseArgv ? renderCommandForShell(baseArgv, dialect) : base
  return `${head}${renderDeckFlags(before, dialect)}${free.text ? ` ${free.text}` : ''}${renderDeckFlags(after, dialect)}`
}

export function buildSessionCommandLine(input: SessionCommandInput): string {
  return renderLine(composeLaunch(input))
}

/**
 * The same launch as an argv, when the base is a claude command made of plain
 * words: the Deck flags and the compiled free args are values, never text a
 * shell reads. Any other launch stays the shell line.
 */
export function buildSessionCommand(input: SessionCommandInput): SessionCommand {
  const launch = composeLaunch(input)
  const { baseArgv, before, free, after } = launch
  if (baseArgv === null) return { kind: 'shell', line: renderLine(launch) }
  const [program, ...baseArgs] = baseArgv
  return { kind: 'argv', program: program!, args: [...baseArgs, ...deckFlagsArgv(before), ...free.argv, ...deckFlagsArgv(after)] }
}

/**
 * Encodes text as bracketed paste with the \r submit keystroke in a single
 * write: on Windows/ConPTY split writes coalesce into one read, and Claude
 * Code's tokenizer only isolates a control character when the whole read is
 * under 64 characters, so the text could land unsubmitted. The closing paste
 * marker ends the text run, so the trailing \r is always its own token.
 * Every ESC byte is stripped first (text can come from a cloned repo's
 * template): a literal escape could close the paste early and let the rest
 * run as keystrokes. A bare \r or \r\n becomes \n, since not every terminal
 * app treats a raw CR inside a paste as literal.
 */
export function encodeSubmittedKeystrokes(text: string): string {
  // eslint-disable-next-line no-control-regex
  const safe = text.replace(/\x1b/g, '').replace(/\r\n?/g, '\n')
  return `\x1b[200~${safe}\x1b[201~\r`
}

/**
 * Encode an initial prompt as post-spawn PTY keystrokes (150eb188):
 * session-service writes this once a fresh tile's startup-ack fires, instead
 * of composing the prompt into the spawned command line.
 *
 * Thin alias over `encodeSubmittedKeystrokes` above, which carries the whole
 * rationale. Kept under its own name because this is where the encoding was
 * introduced; card 6168b7f4 generalized the SAME encoding to
 * `SessionService.injectCommand` rather than growing a second, subtly
 * different one next to it.
 */
export function encodeInitialPromptKeystrokes(prompt: string): string {
  return encodeSubmittedKeystrokes(prompt)
}

/**
 * Whether a fresh spawn should record `prompt` for post-startup-ack keystroke
 * injection (150eb188). Pure predicate so the once-per-spawn invariant (never
 * on resume, never for an empty/whitespace-only prompt) stays unit-testable
 * even though the Map it gates (`pendingPrompt` in session-service.ts) lives
 * on a class that imports node-pty and can't be constructed under bun.
 */
export function shouldInjectPrompt(mode: SpawnMode, prompt: string | undefined): boolean {
  return mode === 'fresh' && !!prompt?.trim()
}
