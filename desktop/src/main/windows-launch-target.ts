// Pure: the program a Windows tile names, as an absolute .exe plus the arguments that must precede the
// tile's own, or a typed refusal that sends the caller back to the shell.
//
// The walk copies Windows PowerShell 5.1: the first PATH directory holding a candidate wins, and inside it
// name.ps1 comes first, then PATHEXT order, then the bare name. A winner that is not an .exe is never
// skipped for a later candidate, since the shell would have run that winner.

import { win32 } from 'node:path'
import type { LaunchRequest } from './shell-command'

export type LaunchRefusal =
  | 'empty-name'
  | 'relative-path'
  | 'relative-path-entry'
  | 'not-found'
  | 'unsupported-type'
  | 'unknown-shim'
  | 'shim-script-outside'
  | 'node-not-found'

type Refused = { ok: false; reason: LaunchRefusal; path?: string }

export type LaunchTarget = { ok: true; file: string; prefixArgs: string[] } | Refused

export interface LaunchTargetDeps {
  path: string
  pathext: string
  existsSync: (path: string) => boolean
  readText: (path: string) => string
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/

// npm cmd-shim layouts: $basedir and %dp0% are the shim's own directory.
const PS1_BASEDIR = /^\$basedir=Split-Path \$MyInvocation\.MyCommand\.Definition -Parent\s*$/m
const PS1_SIBLING_NODE = /^\s*& "\$basedir\/node\$exe"\s+"\$basedir\/([^"]+\.js)" \$args\s*$/m
const CMD_DP0 = /^SET dp0=%~dp0\s*$/im
const CMD_SIBLING_NODE = /^\s*SET "_prog=%dp0%\\node\.exe"\s*$/im
const CMD_RUN = /"%_prog%"\s+"%dp0%\\([^"]+\.js)" %\*\s*$/m
const SHELL_EXPANDED = /[%$`]/

function pathEntries(path: string): string[] {
  return path
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry !== '')
}

function pathextList(pathext: string): string[] {
  return pathext
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.'))
}

function candidateNames(name: string, pathext: readonly string[]): string[] {
  const ext = win32.extname(name).toLowerCase()
  if (ext === '.ps1' || pathext.includes(ext)) return [name]
  return [`${name}.ps1`, ...pathext.map((e) => `${name}${e}`), name]
}

function findOnPath(names: readonly string[], deps: LaunchTargetDeps): Refused | string {
  for (const dir of pathEntries(deps.path)) {
    if (!ABSOLUTE.test(dir)) return { ok: false, reason: 'relative-path-entry', path: dir }
    for (const candidate of names) {
      const full = win32.join(dir, candidate)
      if (deps.existsSync(full)) return full
    }
  }
  return { ok: false, reason: 'not-found' }
}

/** Case-insensitive, and past a separator: C:\a\nodejs2\x.js is not inside C:\a\nodejs. */
export function isInsideDir(dir: string, path: string): boolean {
  const root = `${win32.resolve(dir).replace(/[\\/]+$/, '')}\\`
  return win32.resolve(path).toLowerCase().startsWith(root.toLowerCase())
}

function shimScript(file: string, text: string): { script: string } | { reason: LaunchRefusal } {
  const ext = win32.extname(file).toLowerCase()
  const match =
    ext === '.ps1'
      ? PS1_BASEDIR.test(text) ? PS1_SIBLING_NODE.exec(text) : null
      : CMD_DP0.test(text) && CMD_SIBLING_NODE.test(text) ? CMD_RUN.exec(text) : null
  const relative = match?.[1]
  if (relative === undefined || SHELL_EXPANDED.test(relative)) return { reason: 'unknown-shim' }
  if (win32.isAbsolute(relative) || relative.includes(':') || relative.split(/[\\/]/).includes('..')) {
    return { reason: 'shim-script-outside' }
  }
  const dir = win32.dirname(file)
  const script = win32.resolve(dir, relative)
  return isInsideDir(dir, script) ? { script } : { reason: 'shim-script-outside' }
}

function classify(file: string, deps: LaunchTargetDeps): LaunchTarget {
  const ext = win32.extname(file).toLowerCase()
  if (ext === '.exe') return { ok: true, file, prefixArgs: [] }
  if (ext !== '.ps1' && ext !== '.cmd') return { ok: false, reason: 'unsupported-type', path: file }
  const shim = shimScript(file, deps.readText(file))
  if ('reason' in shim) return { ok: false, reason: shim.reason, path: file }
  const { script } = shim
  const sibling = win32.join(win32.dirname(file), 'node.exe')
  if (deps.existsSync(sibling)) return { ok: true, file: sibling, prefixArgs: [script] }
  const node = findOnPath(['node.exe'], deps)
  if (typeof node !== 'string') return node.reason === 'not-found' ? { ok: false, reason: 'node-not-found', path: file } : node
  return { ok: true, file: node, prefixArgs: [script] }
}

export function resolveWindowsLaunchTarget(name: string, deps: LaunchTargetDeps): LaunchTarget {
  const program = name.trim()
  if (program === '') return { ok: false, reason: 'empty-name' }
  if (ABSOLUTE.test(program)) {
    return deps.existsSync(program) ? classify(program, deps) : { ok: false, reason: 'not-found', path: program }
  }
  if (/[\\/:]/.test(program)) return { ok: false, reason: 'relative-path', path: program }
  const found = findOnPath(candidateNames(program, pathextList(deps.pathext)), deps)
  return typeof found === 'string' ? classify(found, deps) : found
}

const NEEDS_QUOTES = /[ \t\n\v"]/

function quoteArg(arg: string): string {
  if (arg.includes('\0')) throw new Error('a command line argument cannot hold a NUL character')
  if (arg !== '' && !NEEDS_QUOTES.test(arg)) return arg
  let quoted = '"'
  let backslashes = 0
  for (const c of arg) {
    if (c === '\\') {
      backslashes++
      continue
    }
    quoted += '\\'.repeat(c === '"' ? backslashes * 2 + 1 : backslashes) + c
    backslashes = 0
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`
}

/**
 * The arguments of a Windows command line under the MSVCRT rules, the same bytes the tile launcher
 * writes for its child. The program is left out: node-pty quotes the file itself and appends this
 * string verbatim, whereas an argument array would be re-quoted by node-pty's own rules.
 */
export function windowsCommandLine(args: readonly string[]): string {
  return args.map(quoteArg).join(' ')
}

const LAUNCHER_PROGRAMS = new Set(['claude', 'clodex-claude'])

export function isLauncherProgram(program: string): boolean {
  const name = win32.basename(program.trim()).toLowerCase().replace(/\.(?:exe|cmd|ps1)$/, '')
  return LAUNCHER_PROGRAMS.has(name)
}

export function tileLauncherPathFor(isPackaged: boolean, resourcesPath: string, appPath: string): string {
  return isPackaged
    ? win32.join(resourcesPath, 'tile-launcher', 'kory-tile-launcher.exe')
    : win32.join(appPath, 'tile-launcher-dist', 'kory-tile-launcher.exe')
}

export interface TileLaunchInput {
  platform: NodeJS.Platform
  sandboxed: boolean
  /** The command line was rewritten by the sandbox wrapper. */
  wrapped: boolean
  /** cfg.shell or interactiveShell: the operator's shell reads the launch. */
  shellOwnsBase: boolean
  command: { kind: 'argv'; program: string; args: string[] } | { kind: 'shell'; line: string }
  deckPid: number
  /** The launcher exe when it exists; called last, so only a tile the launcher would run reports its absence. */
  launcher: () => string | null
}

export function planTileLaunch(input: TileLaunchInput): LaunchRequest | null {
  if (input.platform !== 'win32' || input.sandboxed || input.wrapped || input.shellOwnsBase) return null
  const { command } = input
  if (command.kind !== 'argv' || !isLauncherProgram(command.program)) return null
  const launcher = input.launcher()
  return launcher === null ? null : { launcher, deckPid: input.deckPid, program: command.program, args: command.args }
}
