// Pure shell-invocation builder, kept free of node-pty so it is unit-testable under bun without the native addon.
//
// Default = a *login, non-interactive* shell (Unix `-l -c`, Windows
// `-NoProfile`). The login shell sets PATH; we deliberately avoid the
// interactive shell (`-i` / a loaded profile) because rc files (oh-my-zsh, NVM,
// conda, pyenv, PowerShell profile banners) spew noise into the PTY (DESIGN §7).
//
// Interactive mode is opt-in for users whose launch command is a shell alias
// that only resolves with rc loaded. To hide the rc noise we prepend a unique
// *start marker* and PtyManager strips everything up to and including it.

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { platform } from 'node:os'
import { resolveWindowsLaunchTarget, type LaunchRefusal } from './windows-launch-target'

export const JOB_PREAMBLE_PS =
  "Add-Type -ErrorAction Stop -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class KoryJob { [DllImport(\"kernel32.dll\", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, IntPtr n); [DllImport(\"kernel32.dll\", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, byte[] i, uint l); [DllImport(\"kernel32.dll\", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p); [DllImport(\"kernel32.dll\")] static extern IntPtr GetCurrentProcess(); public static IntPtr Handle; public static bool Enter() { Handle = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero); byte[] info = new byte[144]; BitConverter.GetBytes((uint)0x2800).CopyTo(info, 16); return Handle != IntPtr.Zero && SetInformationJobObject(Handle, 9, info, 144) && AssignProcessToJobObject(Handle, GetCurrentProcess()); } }'\n" +
  "if (-not [KoryJob]::Enter()) { throw 'job setup returned false' }\n" +
  '$global:KoryJobOk = $true'

export interface SpawnOpts {
  /** Full command line to run (already includes --session-id etc.). */
  command: string
  /** Shell override; empty => OS default ($SHELL / bash on Unix, powershell on Windows). */
  shell: string
  /** Load the interactive shell / profile (alias resolution) with marker stripping. */
  interactive: boolean
  killTreeOnClose?: boolean
  /** Started through the tile launcher, which owns the tile's Job Object, when the program resolves; `command` otherwise. */
  launch?: LaunchRequest
  /** The claude.exe a Windows clodex tile's wrapper must run; set only when the file exists and the env names none. */
  clodexClaudePath?: string
}

export interface LaunchRequest {
  launcher: string
  deckPid: number
  program: string
  args: string[]
}

export interface LaunchFs {
  existsSync: (path: string) => boolean
  readText: (path: string) => string
}

const NODE_FS: LaunchFs = { existsSync, readText: (path) => readFileSync(path, 'utf8') }

export interface ShellInvocation {
  file: string
  args: string[]
  /** Start marker to strip from PTY output, or null when not interactive. */
  marker: string | null
}

function makeMarker(): string {
  return `__CLAUDE_PEERS_START_${randomBytes(6).toString('hex')}__`
}

export function buildShellInvocation(
  opts: SpawnOpts,
  plat: NodeJS.Platform = platform()
): ShellInvocation {
  const marker = opts.interactive ? makeMarker() : null

  if (plat === 'win32') {
    const file = opts.shell || 'powershell.exe'
    // Keep the Job Object source out of -Command so AMSI can fail open to the requested command.
    const jobPreamble = opts.killTreeOnClose
      ? "$global:KoryJobOk = $false; try { & ([ScriptBlock]::Create($env:KORY_JOB_PS)); if (-not $global:KoryJobOk) { throw 'job not entered' } } catch { Write-Warning ('kory-job: tree kill disabled: ' + $_.FullyQualifiedErrorId) }; "
      : ''
    const command = marker ? `Write-Output '${marker}'; ${jobPreamble}${opts.command}` : `${jobPreamble}${opts.command}`
    // PowerShell has no `-i`; the profile loads by default. -NoProfile is the
    // non-interactive (clean) path; interactive lets the profile (aliases) load.
    const args = opts.interactive
      ? ['-NoLogo', '-Command', command]
      : ['-NoLogo', '-NoProfile', '-Command', command]
    return { file, args, marker }
  }

  const shell = opts.shell || process.env.SHELL || '/bin/bash'
  const command = marker ? `echo '${marker}'; ${opts.command}` : opts.command
  const args = opts.interactive ? ['-l', '-i', '-c', command] : ['-l', '-c', command]
  return { file: shell, args, marker }
}

export type SpawnLaunchRefusal = LaunchRefusal | 'ambiguous-path-env'

export interface SpawnPlan {
  invocation: ShellInvocation
  env: Record<string, string | undefined>
  launched: boolean
  /** Why a requested launch went through the shell instead, or null. */
  launchRefusal: SpawnLaunchRefusal | null
}

type EnvLookup = { value: string } | 'ambiguous'

// Windows env names ignore case, so two keys such as Path and PATH leave the child's value unknown.
function envValue(env: Record<string, string | undefined>, name: string): EnvLookup {
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === name && env[key] !== undefined)
  if (keys.length > 1) return 'ambiguous'
  return { value: keys.length === 1 ? env[keys[0]!]! : '' }
}

function launchInvocation(
  launch: LaunchRequest,
  env: Record<string, string | undefined>,
  fs: LaunchFs
): ShellInvocation | SpawnLaunchRefusal {
  const path = envValue(env, 'PATH')
  const pathext = envValue(env, 'PATHEXT')
  if (path === 'ambiguous' || pathext === 'ambiguous') return 'ambiguous-path-env'
  const target = resolveWindowsLaunchTarget(launch.program, { path: path.value, pathext: pathext.value, ...fs })
  if (!target.ok) return target.reason
  return {
    file: launch.launcher,
    args: ['--deck-pid', String(launch.deckPid), '--', target.file, ...target.prefixArgs, ...launch.args],
    marker: null
  }
}

/** The program of a launch is resolved from the PATH this very env hands the child, as the shell would have. */
export function buildSpawnPlan(
  opts: SpawnOpts,
  extraEnv: Record<string, string> | undefined,
  plat: NodeJS.Platform,
  fs: LaunchFs = NODE_FS
): SpawnPlan {
  const env: Record<string, string | undefined> = {
    ...process.env,
    // Populate the status-line peer_id cache so the Deck can show peer_id.
    CLAUDE_PEERS_STATUS_LINE_CACHE: '1',
    TERM: 'xterm-256color',
    ...extraEnv,
    CLAUDE_CODE_NO_FLICKER: '0',
    CLAUDE_CODE_NATIVE_CURSOR: '1'
  }
  const clodexClaude = envValue(env, 'CLODEX_CLAUDE_PATH')
  if (opts.clodexClaudePath !== undefined && clodexClaude !== 'ambiguous' && clodexClaude.value.trim() === '' && fs.existsSync(opts.clodexClaudePath)) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'CLODEX_CLAUDE_PATH') delete env[key]
    env.CLODEX_CLAUDE_PATH = opts.clodexClaudePath
  }
  const launched = opts.launch ? launchInvocation(opts.launch, env, fs) : null
  if (launched !== null && typeof launched !== 'string') {
    delete env.KORY_JOB_PS
    return { invocation: launched, env, launched: true, launchRefusal: null }
  }
  if (plat === 'win32') env.KORY_JOB_PS = JOB_PREAMBLE_PS
  return {
    invocation: buildShellInvocation({ ...opts, killTreeOnClose: true }, plat),
    env,
    launched: false,
    launchRefusal: launched
  }
}
