// The agent door of the operator notes: the body a lead or supervisor tile posts
// to deck-control's /notes (hostile input #4: its strings come from an agent),
// parsed to exact keys and run against the notes store for the project of the
// tile's own cwd. The caller's authority and tile are settled by deck-control
// before this runs; nothing here reads a role, a tile or a project from the body.
//
// Node builtins plus this layer's own helpers, no electron: it stays unit-testable under bun.

import { logWarn, reportError } from './log'
import { appStateDirOf } from './migrate-data-dir'
import {
  closeNote,
  createNote,
  listNotes,
  readNote,
  updateNote,
  type NoteRefusal,
  type NoteResult,
  type NotesEnv
} from './notes-store'
import { computeDeckProjectKey } from './roadmap-service'

export const NOTES_BODY_MAX = 512 * 1024
const NOTE_ID_MAX = 64

export type NotesRequest =
  | { op: 'create'; input: Record<string, unknown> }
  | { op: 'update'; id: string; rev: number; patch: Record<string, unknown> }
  | { op: 'read'; id: string | null }
  | { op: 'close'; id: string; rev: number }

export type NotesOutcome =
  | { outcome: 'done'; value: unknown }
  | { outcome: 'refused'; reason: NoteRefusal['reason']; message?: string; rev?: number }
  | { outcome: 'unavailable'; cause: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hasKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value)
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k))
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= NOTE_ID_MAX
}

/** Only the SHAPE is settled here; the store bounds every text and number it keeps. */
export function parseNotesRequest(body: unknown): NotesRequest | { invalid: string } {
  if (!isRecord(body)) return { invalid: 'the request must be an object' }
  const keysRefusal = { invalid: 'the request carries unexpected or missing fields' }
  switch (body.op) {
    case 'create': {
      if (!hasKeys(body, ['op', 'title', 'steps'], ['addressee'])) return keysRefusal
      const { op: _op, ...input } = body
      return { op: 'create', input }
    }
    case 'update': {
      if (!hasKeys(body, ['op', 'id', 'rev'], ['title', 'steps', 'addressee'])) return keysRefusal
      if (!validId(body.id) || typeof body.rev !== 'number') return { invalid: 'id or rev is malformed' }
      const { op: _op, id: _id, rev: _rev, ...patch } = body
      return { op: 'update', id: body.id, rev: body.rev, patch }
    }
    case 'read': {
      if (!hasKeys(body, ['op'], ['id'])) return keysRefusal
      if (body.id !== undefined && !validId(body.id)) return { invalid: 'id is malformed' }
      return { op: 'read', id: body.id ?? null }
    }
    case 'close': {
      if (!hasKeys(body, ['op', 'id', 'rev'])) return keysRefusal
      if (!validId(body.id) || typeof body.rev !== 'number') return { invalid: 'id or rev is malformed' }
      return { op: 'close', id: body.id, rev: body.rev }
    }
    default:
      return { invalid: 'op must be create, update, read or close' }
  }
}

function outcomeOf(result: NoteResult<unknown>): NotesOutcome {
  if (result.ok) return { outcome: 'done', value: result.value }
  return {
    outcome: 'refused',
    reason: result.reason,
    ...(result.reason === 'invalid' ? { message: result.message } : {}),
    ...(result.reason === 'stale' ? { rev: result.rev } : {})
  }
}

export interface NotesActionDeps {
  env: NotesEnv
  /** The project key of a tile's working directory, as the roadmap computes it. */
  projectKeyOf(cwd: string): string
}

export function createNotesActions(deps: NotesActionDeps): { run(cwd: string, body: unknown): NotesOutcome } {
  function run(cwd: string, body: unknown): NotesOutcome {
    const request = parseNotesRequest(body)
    if ('invalid' in request) return { outcome: 'refused', reason: 'invalid', message: request.invalid }
    try {
      const projectKey = deps.projectKeyOf(cwd)
      switch (request.op) {
        case 'create':
          return outcomeOf(createNote(deps.env, projectKey, request.input))
        case 'update':
          return outcomeOf(updateNote(deps.env, projectKey, request.id, request.rev, request.patch))
        case 'read':
          return outcomeOf(
            request.id === null ? listNotes(deps.env, projectKey) : readNote(deps.env, projectKey, request.id)
          )
        case 'close':
          return outcomeOf(closeNote(deps.env, projectKey, request.id, request.rev))
      }
    } catch (e) {
      // The detail can carry the userData path, which the phone-readable journal must not.
      logWarn('notes-actions', 'a note request failed', e)
      reportError('notes-actions', 'a note request failed, detail in the Deck log file')
      return { outcome: 'unavailable', cause: 'internal error' }
    }
  }
  return { run }
}

/** The Deck's notes: kept in the app state of userData, shared by every window, bucketed by the project of the tile's cwd. */
export function notesActionsForDeck(userDataDir: string): { run(cwd: string, body: unknown): NotesOutcome } {
  return createNotesActions({ env: { root: appStateDirOf(userDataDir) }, projectKeyOf: computeDeckProjectKey })
}
