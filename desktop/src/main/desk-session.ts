// Deck side of the deterministic session-id back-channel (debt D1/D2/D10).
//
// The Deck injects a unique per-tile token (CLAUDE_PEERS_DESK_SESSION=<def.id>)
// into each PTY. The claude-peers core server.ts, at /register, writes the REAL
// minted CLAUDE_CODE_SESSION_ID into ~/.claude/peers/desk-session-<token>.txt
// (see shared/peer-cache.ts:writeDeskSessionId). This module reads that file so
// the Deck learns the exact real id for THAT tile, with no transcript-diff
// guessing -- deterministic even when several tiles boot in the same cwd at once.
//
// Pure node builtins only (no electron / node-pty), peersDir injectable, so it
// is unit-testable under bun. The filename + token sanitization MUST match
// shared/peer-cache.ts (deskSessionFileName / sanitizeSessionId).

import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { reportError } from './log'
import { fileIdentityMismatch, readBounded } from '../shared/ttsr-fs'
import { CONTEXT_CLEAR_ROTATION_WAIT_MS } from '../../../shared/context-timing'

export const PEERS_DIR = join(homedir(), '.claude', 'peers')
const MAX_BACKCHANNEL_BYTES = 4096

/** Mirror of shared/peer-cache.ts:sanitizeSessionId -- non-[A-Za-z0-9-] to '_', cap 64. */
export function sanitizeToken(token: string | undefined | null): string {
  if (!token) return ''
  const clean = token.replace(/[^A-Za-z0-9-]/g, '_')
  return clean.length > 64 ? clean.slice(0, 64) : clean
}

/** Mirror of shared/peer-cache.ts:deskSessionFileName -- must stay in sync. */
export function deskSessionFileName(token: string): string {
  return `desk-session-${sanitizeToken(token)}.txt`
}

export function deskSessionPath(token: string, peersDir: string = PEERS_DIR): string {
  return join(peersDir, deskSessionFileName(token))
}

/**
 * The token of the slot only the Deck plugin's SessionStart hook writes: the register of a claude-peers server, a
 * child claude's included, never reaches it. Named after the observer of one process, so that a late write of the
 * process it replaced lands elsewhere.
 */
export function startSlotToken(observerId: string): string {
  return `start-${observerId}`
}

/**
 * The file this value is read from is mounted into sandbox containers, so its
 * content is attacker-controlled: the adopted id later reaches the host shell
 * as `--resume <id>`.
 * Anything not matching [A-Za-z0-9-]{1,64} is dropped, never
 * sanitized-and-used, since a mangled id would resume the wrong conversation.
 */
const SESSION_ID_RE = /^[A-Za-z0-9-]{1,64}$/

export function isPlausibleSessionId(value: string): boolean {
  return SESSION_ID_RE.test(value)
}

/**
 * Read the real session id the core wrote for `token`, or null when the file is
 * absent/empty/implausible (older core, session not registered yet, or a
 * tampered file). Best-effort.
 */
export function readDeskSessionId(token: string, peersDir: string = PEERS_DIR): string | null {
  return readDeskSession(token, peersDir)?.sid ?? null
}

export type DeskSessionSource = 'register' | 'startup' | 'resume' | 'clear' | 'compact'

export interface DeskSessionRecord {
  sid: string
  source: DeskSessionSource
}

const reportedCorruptTokens = new Set<string>()
const reportedRefusedTokens = new Set<string>()
// What readBounded answers when the writer renamed a new record over the one being opened.
const REPLACED_REASON = fileIdentityMismatch({ dev: 0n, ino: 1n }, { dev: 0n, ino: 2n })

function traceRefused(token: string, why: string): void {
  if (reportedRefusedTokens.has(token)) return
  reportedRefusedTokens.add(token)
  reportError('session', 'a desk-session back-channel file was refused', new Error(`tile ${token}: ${why}`))
}

export const DESK_SESSION_SOURCES: ReadonlySet<string> = new Set(['register', 'startup', 'resume', 'clear', 'compact'])
export const CLEAR_BACKCHANNEL_ROTATION_WAIT_MS = CONTEXT_CLEAR_ROTATION_WAIT_MS
const CLEAR_BACKCHANNEL_POLL_MS = 100

export interface ClearDeskSessionWaitOptions {
  baselineSessionId?: string | null
  timeoutMs?: number
  pollMs?: number
  read?: () => DeskSessionRecord | null
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/**
 * The value and its writer. A legacy plain-text file reads as a register
 * write; a missing or unknown source reads as startup, so neither can pass
 * for a rotation.
 */
export function readDeskSession(token: string, peersDir: string = PEERS_DIR): DeskSessionRecord | null {
  if (!sanitizeToken(token)) return null
  try {
    const file = readBounded(deskSessionPath(token, peersDir), { cap: MAX_BACKCHANNEL_BYTES })
    if (file.kind === 'refused' && file.reason !== REPLACED_REASON) traceRefused(token, file.reason)
    if (file.kind !== 'ok') return null
    const raw = file.bytes.toString('utf8').trim()
    if (!raw) return null
    if (!raw.startsWith('{')) return isPlausibleSessionId(raw) ? { sid: raw, source: 'register' } : null
    let parsed: { sid?: unknown; source?: unknown }
    try {
      parsed = JSON.parse(raw) as { sid?: unknown; source?: unknown }
    } catch (error) {
      if (!reportedCorruptTokens.has(token)) {
        reportedCorruptTokens.add(token)
        reportError('session', `desk-session back-channel for tile ${token} is not valid JSON`, error)
      }
      return null
    }
    if (typeof parsed.sid !== 'string' || !isPlausibleSessionId(parsed.sid)) return null
    const source =
      typeof parsed.source === 'string' && DESK_SESSION_SOURCES.has(parsed.source)
        ? (parsed.source as DeskSessionSource)
        : 'startup'
    return { sid: parsed.sid, source }
  } catch (error) {
    traceRefused(token, error instanceof Error ? error.message : String(error))
    return null
  }
}

export async function waitForClearDeskSessionRotation(
  token: string,
  currentSessionId: string,
  options: ClearDeskSessionWaitOptions = {}
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? CLEAR_BACKCHANNEL_ROTATION_WAIT_MS
  const pollMs = options.pollMs ?? CLEAR_BACKCHANNEL_POLL_MS
  const read = options.read ?? (() => readDeskSession(token))
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const startedAt = now()

  while (true) {
    const record = read()
    if (
      record?.source === 'clear' &&
      record.sid !== currentSessionId &&
      record.sid !== options.baselineSessionId
    ) return record.sid
    const remainingMs = timeoutMs - (now() - startedAt)
    if (remainingMs <= 0) throw new Error(`clear back-channel rotation timed out after ${timeoutMs} ms`)
    await sleep(Math.min(pollMs, remainingMs))
  }
}

/**
 * The id to adopt at save time. Until the tile has adopted a real id since
 * its spawn, any first write is its own (a slow MCP /register included): a
 * claude child needs the tile's claude already running. Afterwards only a
 * rotation the tile reported itself (/clear, compaction) is adopted, since a
 * register or startup write may come from a child that inherited the token.
 */
export function liveRotationId(
  record: DeskSessionRecord | null,
  currentId: string,
  adoptedSinceSpawn: boolean
): string | null {
  if (!record || record.sid === currentId) return null
  if (!adoptedSinceSpawn) return record.sid
  return record.source === 'clear' || record.source === 'compact' ? record.sid : null
}

/**
 * Delete a token's back-channel file before a (re)spawn so the next read cannot
 * pick up a stale id from a previous run. Best-effort, silent on miss.
 */
export function clearDeskSessionId(token: string, peersDir: string = PEERS_DIR): void {
  if (!sanitizeToken(token)) return
  try {
    rmSync(deskSessionPath(token, peersDir), { force: true })
  } catch {
    // best-effort: a stale file just means discovery falls back to transcripts
  }
}
