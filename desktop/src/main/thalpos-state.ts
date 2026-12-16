// The supervisor side of thalpos's state-v1 observation: one JSON file per Claude process and conversation under
// `<configDir>/thalpos/state-v1/<observerId>/`. The accepted shapes, names and lease are the plugin's contract.
// The files are advisory: any same-user process can write them.

import { lstatSync, opendirSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs'
import { opendir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileIdentity, fileIdentityMismatch, readBounded, type FileIdentity } from '../shared/ttsr-fs'

const LEASE_MS = 45_000
const FUTURE_TOLERANCE_MS = 5_000
const MAX_BYTES = 4096
const ORPHAN_AGE_MS = 24 * 60 * 60_000
const RESCAN_MS = 60 * 60_000
const PASS_ENTRY_BUDGET = 64
const PASS_REMOVAL_BUDGET = 16

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const OBSERVER_ID = new RegExp(`^${UUID}$`)
const SESSION_SEGMENT = /^[A-Za-z0-9-]{1,64}$/
const FINAL_NAME = /^[A-Za-z0-9-]{1,64}\.json$/
const TEMP_NAME = new RegExp(`^[A-Za-z0-9-]{1,64}\\.json\\.tmp-${UUID}$`)
// The slot, and the temporary its writer renames into it.
const START_SLOT_NAME = new RegExp(`^desk-session-start-${UUID}\\.txt(?:\\.[0-9a-f]{12}\\.tmp)?$`)
const KEYS = ['v', 'observerId', 'sessionId', 'observedAtMs', 'phase', 'source', 'untilMs', 'nextPingAtMs'] as const
const PHASES: readonly unknown[] = ['inactive', 'scheduled', 'in-flight', 'waiting']
const SOURCES: readonly unknown[] = ['manual', 'autostart']
// What readBounded answers when the file it opened is not the one it had checked.
const REPLACED_REASON = fileIdentityMismatch({ dev: 0n, ino: 1n }, { dev: 0n, ino: 2n })

export type ThalposObservationV1 = {
  v: 1
  observerId: string
  sessionId: string
  observedAtMs: number
  phase: 'inactive' | 'scheduled' | 'in-flight' | 'waiting'
  source: null | 'manual' | 'autostart'
  untilMs: number | null
  nextPingAtMs: number | null
}

export type ObserverIds = { observerId: string; sessionId: string }

/** A configuration folder `resolveConfigRoot` accepted. */
export type ValidatedConfigRoot = string & { readonly __validatedConfigRoot: true }

export type Reading =
  | { kind: 'ok'; doc: ThalposObservationV1 }
  | { kind: 'absent' }
  /** The file or a folder changed under the read, as a renewal does. */
  | { kind: 'replaced' }
  | { kind: 'refused'; reason: string }

export type DirReader = { read: () => Promise<{ name: string } | null>; close: () => Promise<void> }

type Report = (detail: string, error?: unknown) => void
type Lstat = (path: string) => BigIntStats

const realLstat: Lstat = (path) => lstatSync(path, { bigint: true })

function isObserverId(value: unknown): value is string {
  return typeof value === 'string' && OBSERVER_ID.test(value)
}

function isSessionSegment(value: unknown): value is string {
  return typeof value === 'string' && SESSION_SEGMENT.test(value)
}

function isAbsoluteLocalPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (path !== path.trim() || [...path].some((char) => char.charCodeAt(0) < 32)) return false
  // Each host's own form only: `/x` follows the current drive on win32, `C:\x` is relative elsewhere.
  if (!(platform === 'win32' ? /^[A-Za-z]:[\\/]/ : /^\/(?![\\/])/).test(path)) return false
  return path.split(/[\\/]/).every((segment) => segment !== '.' && segment !== '..')
}

/**
 * The plugin's choice of configuration folder: the first non-empty variable decides alone, and an unusable value
 * turns the export off rather than falling back.
 */
export function resolveConfigRoot(
  variables: { claudeConfigDir?: string; userProfile?: string; home?: string },
  platform: NodeJS.Platform = process.platform
): ValidatedConfigRoot | undefined {
  const candidates: [string | undefined, boolean][] = [
    [variables.claudeConfigDir, false],
    [variables.userProfile, true],
    [variables.home, true]
  ]
  for (const [value, isHome] of candidates) {
    if (value === undefined || value.trim() === '') continue
    if (!isAbsoluteLocalPath(value, platform)) return undefined
    return (isHome ? `${value.replace(/[\\/]+$/, '')}/.claude` : value) as ValidatedConfigRoot
  }
  return undefined
}

export function classifyEntryName(name: string): { kind: 'final' | 'temp' | 'unknown' } {
  if (FINAL_NAME.test(name)) return { kind: 'final' }
  return { kind: TEMP_NAME.test(name) ? 'temp' : 'unknown' }
}

export function isObservation(value: unknown, expected?: ObserverIds): value is ThalposObservationV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== KEYS.length || !KEYS.every((key) => keys.includes(key))) return false
  const doc = value as Record<(typeof KEYS)[number], unknown>
  if (doc.v !== 1 || !isObserverId(doc.observerId) || !isSessionSegment(doc.sessionId)) return false
  if (expected !== undefined && (doc.observerId !== expected.observerId || doc.sessionId !== expected.sessionId)) return false
  if (!Number.isSafeInteger(doc.observedAtMs) || (doc.observedAtMs as number) <= 0 || !PHASES.includes(doc.phase)) return false
  if (doc.phase === 'inactive') return doc.source === null && doc.untilMs === null && doc.nextPingAtMs === null
  if (!SOURCES.includes(doc.source) || !Number.isSafeInteger(doc.untilMs)) return false
  const untilMs = doc.untilMs as number
  if (untilMs <= (doc.observedAtMs as number)) return false
  if (doc.phase !== 'scheduled') return doc.nextPingAtMs === null
  return Number.isSafeInteger(doc.nextPingAtMs) && (doc.nextPingAtMs as number) >= 0 && (doc.nextPingAtMs as number) < untilMs
}

/** Whether the document still vouches for a warm cache. Reading it again never extends this lease. */
export function acceptsProtection(doc: ThalposObservationV1, expected: ObserverIds, nowMs: number): boolean {
  if (!isObservation(doc, expected)) return false
  if (doc.phase !== 'scheduled' && doc.phase !== 'in-flight') return false
  if (doc.untilMs === null || !(nowMs < doc.untilMs)) return false
  return doc.observedAtMs <= nowMs + FUTURE_TOLERANCE_MS && nowMs - doc.observedAtMs < LEASE_MS
}

/** Every folder from the drive or filesystem root down to `folder` included. */
function foldersDownTo(folder: string): string[] {
  const folders = [resolve(folder)]
  while (dirname(folders[0]!) !== folders[0]) folders.unshift(dirname(folders[0]!))
  return folders
}

/**
 * Every folder from the drive or filesystem root down to `<root>/thalpos/state-v1`, then the observer's when one
 * is named: a link anywhere on the way would lead elsewhere.
 */
function protocolFolders(root: string, observerId?: string): string[] {
  const folders = foldersDownTo(root)
  const stateDir = join(root, 'thalpos', 'state-v1')
  folders.push(join(root, 'thalpos'), stateDir)
  if (observerId !== undefined) folders.push(join(stateDir, observerId))
  return folders
}

export function observationFile(root: string, ids: ObserverIds): string {
  return join(root, 'thalpos', 'state-v1', ids.observerId, `${ids.sessionId}.json`)
}

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

/** Each folder's identity, outermost first; null when one is missing. A link, a non-folder or a share throws. */
function inspectFolders(
  folders: readonly string[],
  lstat: Lstat,
  canonicalize: (path: string) => string = realpathSync.native
): FileIdentity[] | null {
  const seen: FileIdentity[] = []
  for (const path of folders) {
    let stats: BigIntStats
    try {
      stats = lstat(path)
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return null
      throw error
    }
    if (!stats.isDirectory()) throw new Error(`${path} is a link or not a folder`)
    seen.push(fileIdentity(stats))
  }
  // A mapped network drive passes every lstat; only its canonical form names the share.
  const deepest = folders.at(-1)!
  if (!isAbsoluteLocalPath(canonicalize(deepest))) throw new Error(`${deepest} is not on a local drive`)
  return seen
}

function sameFolders(folders: readonly string[], seen: readonly FileIdentity[], lstat: Lstat): boolean {
  const current = inspectFolders(folders, lstat)
  return current !== null && current.every((identity, i) => fileIdentityMismatch(identity, seen[i]!) === null)
}

export function readObservation(root: ValidatedConfigRoot, ids: ObserverIds, read: typeof readBounded = readBounded): Reading {
  if (!isAbsoluteLocalPath(root) || !isObserverId(ids.observerId) || !isSessionSegment(ids.sessionId)) {
    return { kind: 'refused', reason: 'the configuration folder or an identifier is not usable' }
  }
  const folders = protocolFolders(root, ids.observerId)
  try {
    const seen = inspectFolders(folders, realLstat)
    if (seen === null) return { kind: 'absent' }
    const file = read(observationFile(root, ids), { cap: MAX_BYTES, follow: false, overflow: 'refuse' })
    if (file.kind === 'absent') return file
    if (file.kind === 'refused') return file.reason === REPLACED_REASON ? { kind: 'replaced' } : file
    if (!sameFolders(folders, seen, realLstat)) return { kind: 'replaced' }
    const doc: unknown = JSON.parse(file.bytes.toString('utf8'))
    if (!isObservation(doc, ids)) return { kind: 'refused', reason: 'not a state-v1 document of this conversation' }
    return { kind: 'ok', doc }
  } catch (error) {
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
  }
}

type Verdict = 'remove' | 'recent' | 'future' | 'not-a-file' | 'changed' | 'gone'

/** Whether a protocol file may be unlinked now; `cutoffMs` null removes it whatever its age. */
function checkProtocolFile(
  path: string,
  folders: readonly string[],
  seen: readonly FileIdentity[],
  cutoffMs: bigint | null,
  lstat: Lstat
): Verdict {
  try {
    const first = lstat(path)
    if (!first.isFile()) return 'not-a-file'
    if (cutoffMs !== null && first.mtimeMs >= cutoffMs) {
      return first.mtimeMs > cutoffMs + BigInt(ORPHAN_AGE_MS + FUTURE_TOLERANCE_MS) ? 'future' : 'recent'
    }
    // Looked at again right before the removal: the file may have been renewed or a folder swapped.
    const again = lstat(path)
    if (!again.isFile() || fileIdentityMismatch(fileIdentity(first), fileIdentity(again)) !== null) return 'changed'
    if (cutoffMs !== null && again.mtimeMs >= cutoffMs) return 'changed'
    return sameFolders(folders, seen, lstat) ? 'remove' : 'changed'
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return 'gone'
    throw error
  }
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error
  }
}

function removeFolderIfEmpty(path: string): void {
  try {
    rmdirSync(path)
  } catch (error) {
    const code = errnoOf(error)
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error
  }
}

/**
 * Cleanup for a process that has exited: its protocol files whatever their age, then its folder if empty. Only
 * the observerId minted for that process may be passed. What a bounded walk leaves is the collector's.
 */
export function removeObserverFiles(root: ValidatedConfigRoot, observerId: string, report: Report): void {
  if (!isAbsoluteLocalPath(root) || !isObserverId(observerId)) {
    report('exit cleanup refused: the configuration folder or the observer id is not usable')
    return
  }
  const folders = protocolFolders(root, observerId)
  const observerDir = folders.at(-1)!
  try {
    const seen = inspectFolders(folders, realLstat)
    if (seen === null) return
    const dir = opendirSync(observerDir, { bufferSize: 1 })
    try {
      for (let consumed = 0; consumed < PASS_ENTRY_BUDGET; consumed++) {
        const entry = dir.readSync()
        if (entry === null) break
        if (classifyEntryName(entry.name).kind === 'unknown') continue
        const path = join(observerDir, entry.name)
        if (checkProtocolFile(path, folders, seen, null, realLstat) === 'remove') unlinkIfPresent(path)
      }
    } finally {
      dir.closeSync()
    }
    if (sameFolders(folders, seen, realLstat)) removeFolderIfEmpty(observerDir)
  } catch (error) {
    report(`exit cleanup of observer ${observerId} stopped`, error)
  }
}

/** One report per kind of problem: a broken tree must not grow the log or this set. */
function reportingOnce(report: Report): (kind: string, detail: string, error?: unknown) => void {
  const reported = new Set<string>()
  return (kind, detail, error) => {
    const key = `${kind}:${errnoOf(error) ?? ''}`
    if (reported.has(key)) return
    reported.add(key)
    report(detail, error)
  }
}

type OpenFolder = {
  reader: DirReader
  folders: string[]
  seen: FileIdentity[]
  entries: number
  removed: boolean
}

/**
 * Removes the files and empty folders a crashed process left, any launcher's, once a day old. Each pass consumes a
 * bounded number of entries and keeps its place; a finished traversal starts again after RESCAN_MS.
 */
export function createOrphanCollector(deps: {
  root: ValidatedConfigRoot
  now: () => number
  report: Report
  openDir?: (path: string) => Promise<DirReader>
  lstat?: Lstat
  canonicalize?: (path: string) => string
}): { pass: () => Promise<void>; stop: () => Promise<void> } {
  const lstat = deps.lstat ?? realLstat
  const openDir = deps.openDir ?? ((path: string) => opendir(path, { bufferSize: 1 }))
  const topFolders = protocolFolders(deps.root)
  let top: DirReader | null = null
  let current: OpenFolder | null = null
  let nextScanAt = 0
  let running = false
  let stopped = !isAbsoluteLocalPath(deps.root)
  if (stopped) deps.report('orphan collection refused: the configuration folder is not usable')

  const once = reportingOnce(deps.report)
  const cutoff = (): bigint => BigInt(Math.floor(deps.now() - ORPHAN_AGE_MS))

  const close = async (reader: DirReader): Promise<void> => {
    try {
      await reader.close()
    } catch (error) {
      once('close', 'a folder handle did not close', error)
    }
  }
  const closeCurrent = async (): Promise<void> => {
    const folder = current
    current = null
    if (folder) await close(folder.reader)
  }
  const closeAll = async (): Promise<void> => {
    await closeCurrent()
    const reader = top
    top = null
    if (reader) await close(reader)
  }

  const openFolder = async (name: string): Promise<OpenFolder | null> => {
    if (!isObserverId(name)) {
      once('foreign-folder', `${name} is not an observer folder, kept`)
      return null
    }
    const folders = protocolFolders(deps.root, name)
    try {
      const seen = inspectFolders(folders, lstat, deps.canonicalize)
      if (seen === null) return null
      return { reader: await openDir(folders.at(-1)!), folders, seen, entries: 0, removed: false }
    } catch (error) {
      once('observer-folder', `${name} cannot be listed, kept`, error)
      return null
    }
  }

  /** 1 when a removal was attempted. */
  const collect = (folder: OpenFolder, name: string): number => {
    const path = join(folder.folders.at(-1)!, name)
    if (classifyEntryName(name).kind === 'unknown') {
      once('unknown-name', `${path} is not a protocol file, kept`)
      return 0
    }
    let attempts = 0
    try {
      const verdict = checkProtocolFile(path, folder.folders, folder.seen, cutoff(), lstat)
      if (verdict === 'not-a-file') once(verdict, `${path} is not a regular file, kept`)
      if (verdict === 'future') once(verdict, `${path} is dated ahead of the clock, kept`)
      if (verdict !== 'remove') return 0
      attempts = 1
      unlinkIfPresent(path)
      folder.removed = true
    } catch (error) {
      once('remove', `${path} could not be removed`, error)
    }
    return attempts
  }

  /** The folder goes when this traversal emptied it, or when it was found empty and a day old. */
  const dropFolder = (folder: OpenFolder): number => {
    const path = folder.folders.at(-1)!
    try {
      if (!folder.removed && !(folder.entries === 0 && lstat(path).mtimeMs < cutoff())) return 0
      if (sameFolders(folder.folders, folder.seen, lstat)) removeFolderIfEmpty(path)
    } catch (error) {
      once('folder', `${path} could not be removed`, error)
    }
    return 1
  }

  const walk = async (): Promise<void> => {
    if (top === null) {
      if (deps.now() < nextScanAt) return
      if (inspectFolders(topFolders, lstat, deps.canonicalize) === null) {
        nextScanAt = deps.now() + RESCAN_MS
        return
      }
      top = await openDir(topFolders.at(-1)!)
    }
    let consumed = 0
    let removals = 0
    while (!stopped && consumed < PASS_ENTRY_BUDGET && removals < PASS_REMOVAL_BUDGET) {
      if (current === null) {
        const entry: { name: string } | null = await top.read()
        if (entry === null) {
          await closeAll()
          nextScanAt = deps.now() + RESCAN_MS
          return
        }
        consumed++
        current = await openFolder(entry.name)
        continue
      }
      const folder: OpenFolder = current
      try {
        const entry = await folder.reader.read()
        if (entry !== null) {
          consumed++
          folder.entries++
          removals += collect(folder, entry.name)
          continue
        }
        removals += dropFolder(folder)
      } catch (error) {
        once('listing', `${folder.folders.at(-1)} cannot be listed further`, error)
      }
      await closeCurrent()
    }
  }

  return {
    pass: async () => {
      if (running || stopped) return
      running = true
      try {
        await walk()
      } catch (error) {
        once('walk', 'the observation folder cannot be walked', error)
        await closeAll()
        nextScanAt = deps.now() + RESCAN_MS
      } finally {
        if (stopped) await closeAll()
        running = false
      }
    },
    stop: async () => {
      stopped = true
      if (!running) await closeAll()
    }
  }
}

/**
 * Removes the session-start slots a crashed Deck left in the peers folder, and the temporaries of an interrupted
 * write, once a day old, under the collector's bounds. A running tile's slot may go too: the conversation it names
 * is already followed in memory.
 */
export function createStartSlotCollector(deps: {
  peersDir: string
  now: () => number
  report: Report
  openDir?: (path: string) => Promise<DirReader>
  lstat?: Lstat
  canonicalize?: (path: string) => string
}): { pass: () => Promise<void>; stop: () => Promise<void> } {
  const lstat = deps.lstat ?? realLstat
  const openDir = deps.openDir ?? ((path: string) => opendir(path, { bufferSize: 1 }))
  const folders = foldersDownTo(deps.peersDir)
  const peersDir = folders.at(-1)!
  const once = reportingOnce(deps.report)
  let reader: DirReader | null = null
  let seen: FileIdentity[] = []
  let nextScanAt = 0
  let running = false
  let stopped = !isAbsoluteLocalPath(deps.peersDir)
  if (stopped) deps.report('session-start slot collection refused: the peers folder is not usable')

  const close = async (): Promise<void> => {
    const open = reader
    reader = null
    try {
      await open?.close()
    } catch (error) {
      once('close', 'the peers folder handle did not close', error)
    }
  }

  const collect = (path: string): number => {
    let attempts = 0
    try {
      const cutoffMs = BigInt(Math.floor(deps.now() - ORPHAN_AGE_MS))
      const verdict = checkProtocolFile(path, folders, seen, cutoffMs, lstat)
      if (verdict === 'not-a-file') once(verdict, `${path} is not a regular file, kept`)
      if (verdict === 'future') once(verdict, `${path} is dated ahead of the clock, kept`)
      if (verdict !== 'remove') return 0
      attempts = 1
      unlinkIfPresent(path)
    } catch (error) {
      once('remove', `${path} could not be removed`, error)
    }
    return attempts
  }

  const walk = async (): Promise<void> => {
    if (reader === null) {
      if (deps.now() < nextScanAt) return
      const identities = inspectFolders(folders, lstat, deps.canonicalize)
      if (identities === null) {
        nextScanAt = deps.now() + RESCAN_MS
        return
      }
      seen = identities
      reader = await openDir(peersDir)
    }
    let consumed = 0
    let removals = 0
    while (!stopped && consumed < PASS_ENTRY_BUDGET && removals < PASS_REMOVAL_BUDGET) {
      const entry = await reader.read()
      if (entry === null) {
        await close()
        nextScanAt = deps.now() + RESCAN_MS
        return
      }
      consumed++
      if (START_SLOT_NAME.test(entry.name)) removals += collect(join(peersDir, entry.name))
    }
  }

  return {
    pass: async () => {
      if (running || stopped) return
      running = true
      try {
        await walk()
      } catch (error) {
        once('walk', 'the peers folder cannot be walked', error)
        await close()
        nextScanAt = deps.now() + RESCAN_MS
      } finally {
        if (stopped) await close()
        running = false
      }
    },
    stop: async () => {
      stopped = true
      if (!running) await close()
    }
  }
}
