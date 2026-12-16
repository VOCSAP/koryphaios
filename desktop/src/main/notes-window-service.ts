// What the Notes window may do with the operator's notes. It addresses a note by
// id alone and looks the id up in the projects the Deck allows, so nothing the
// renderer sends names a project or a path (hostile input 3). The text of a note
// is data written by an agent: it is only ever returned or copied, never run.
//
// Node builtins plus this layer's own helpers, no electron: it stays unit-testable under bun.

import { createHash } from 'node:crypto'
import { basename } from 'node:path'

import { NOTES_LIST_MAX } from '../shared/notes-window'
import type {
  NotesBadge,
  NotesCardRow,
  NotesWindowFocus,
  NotesWindowListed,
  NotesWindowNote,
  NotesWindowRead,
  NotesWindowRefusal,
  NotesWindowWrite
} from '../shared/notes-window'
import { appStateDirOf } from './migrate-data-dir'
import { createNotesActions } from './notes-actions'
import {
  addComment,
  listNotes,
  markNoteSeen,
  readNote,
  setStepDone,
  type Note,
  type NoteRefusal,
  type NotesEnv
} from './notes-store'
import { computeDeckProjectKey } from './roadmap-service'

export interface NotesWindowProject {
  key: string
  /** A directory of the project, only to name it for the operator: the key alone decides which notes belong to it. */
  dir: string
}

export interface NotesWindowServiceDeps {
  env: NotesEnv
  /** The projects the window may show, the active one first; asked again at every call, so a tile that closes stops widening it. */
  projects(): NotesWindowProject[]
  /** The same set for the rail badge, which is asked often enough to want remembered keys; `projects` when absent. */
  badgeProjects?(): NotesWindowProject[]
  listMax?: number
}

const LABEL_MAX = 60
const LABEL_SUFFIX_LENGTH = 6
const CARD_ID = /^[0-9a-f]{8}$/
const CARD_NOTES_MAX = 20

const byOpenThenNewest = (a: { status: string; updatedAt: number; id: string }, b: { status: string; updatedAt: number; id: string }): number =>
  Number(a.status !== 'open') - Number(b.status !== 'open') || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1)

function folderName(dir: string): string {
  return basename(dir)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')
    .slice(0, LABEL_MAX)
}

/** The operator's name for each project: its folder name, with a short suffix from its key when two projects share one. */
export function projectLabels(projects: ReadonlyArray<NotesWindowProject>): Map<string, string> {
  const names = new Map<string, string>()
  for (const { key, dir } of projects) {
    if (!names.has(key)) names.set(key, folderName(dir) || key)
  }
  const counts = new Map<string, number>()
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
  const labels = new Map<string, string>()
  for (const [key, name] of names) {
    const suffix = createHash('sha256').update(key).digest('hex').slice(0, LABEL_SUFFIX_LENGTH)
    labels.set(key, (counts.get(name) ?? 0) > 1 ? `${name} (${suffix})` : name)
  }
  return labels
}

export interface NotesWindowService {
  list(): NotesWindowListed[]
  read(id: string): NotesWindowRead
  setStepDone(intent: { id: string; rev: number; index: number; done: boolean }): NotesWindowWrite
  addComment(intent: { id: string; rev: number; text: string }): NotesWindowWrite
  /** The command of one step, or null when the note, the step or its command is absent. */
  commandOf(intent: { id: string; index: number }): string | null
  /** The 8-hex card id of the note, or null. */
  cardIdOf(intent: { id: string }): string | null
  /** The note and the label of its project among the allowed ones, or null when none holds it. */
  focusOf(id: string): NotesWindowFocus | null
  /** The notes citing a card, over every allowed project; throws when the argument is not 8 lowercase hex digits. */
  listForCard(cardId: string): NotesCardRow[]
  /** Counted over every allowed project, past the cut of `list`. */
  badge(): NotesBadge
  /** The operator has been shown revision `rev` of this note. */
  markSeen(id: string, rev: number): void
}

function refusalOf(refusal: NoteRefusal): NotesWindowRefusal {
  if (refusal.reason === 'invalid') return { ok: false, reason: 'invalid', message: refusal.message }
  if (refusal.reason === 'stale') return { ok: false, reason: 'stale', rev: refusal.rev }
  return { ok: false, reason: refusal.reason }
}

function noteOf(note: Note, project: string): NotesWindowNote {
  return {
    id: note.id,
    title: note.title,
    status: note.status,
    rev: note.rev,
    steps: note.steps.map((s) => ({ gesture: s.gesture, expected: s.expected, command: s.command, done: s.done })),
    comments: note.comments.map((c) => ({ at: c.at, text: c.text })),
    project,
    cardId: note.cardId,
    addressee: note.addressee,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    closedAt: note.closedAt
  }
}

export function createNotesWindowService(deps: NotesWindowServiceDeps): NotesWindowService {
  const { env } = deps

  type Located = { key: string; note: Note; labels: Map<string, string> }

  function locate(id: string): Located | NotesWindowRefusal {
    const projects = deps.projects()
    let unreadable = false
    for (const key of new Set(projects.map((p) => p.key))) {
      const found = readNote(env, key, id)
      if (found.ok) return { key, note: found.value, labels: projectLabels(projects) }
      if (found.reason === 'invalid') return refusalOf(found)
      if (found.reason === 'unreadable') unreadable = true
    }
    return { ok: false, reason: unreadable ? 'unreadable' : 'not-found' }
  }

  const labelOf = (located: Located, key: string): string => located.labels.get(key) ?? key

  const written = (located: Located | NotesWindowRefusal, write: (key: string) => ReturnType<typeof addComment>): NotesWindowWrite => {
    if ('ok' in located) return located
    const result = write(located.key)
    return result.ok ? { ok: true, note: noteOf(result.value, labelOf(located, located.key)) } : refusalOf(result)
  }

  return {
    list() {
      const listed: NotesWindowListed[] = []
      const projects = deps.projects()
      const labels = projectLabels(projects)
      for (const key of new Set(projects.map((p) => p.key))) {
        const summaries = listNotes(env, key)
        if (!summaries.ok) continue
        for (const s of summaries.value) {
          listed.push({
            id: s.id,
            title: s.title,
            status: s.status,
            rev: s.rev,
            steps: s.steps,
            stepsDone: s.stepsDone,
            updatedAt: s.updatedAt,
            project: labels.get(key) ?? key,
            cardId: s.cardId,
            addressee: s.addressee,
            unseen: s.unseen && s.status === 'open'
          })
        }
      }
      listed.sort(byOpenThenNewest)
      return listed.slice(0, deps.listMax ?? NOTES_LIST_MAX)
    },

    read(id) {
      const located = locate(id)
      return 'ok' in located ? located : { ok: true, note: noteOf(located.note, labelOf(located, located.key)) }
    },

    setStepDone({ id, rev, index, done }) {
      return written(locate(id), (key) => setStepDone(env, key, id, rev, index, done))
    },

    addComment({ id, rev, text }) {
      return written(locate(id), (key) => addComment(env, key, id, rev, text))
    },

    commandOf({ id, index }) {
      const located = locate(id)
      if ('ok' in located) return null
      return located.note.steps[index]?.command ?? null
    },

    cardIdOf({ id }) {
      const located = locate(id)
      return 'ok' in located ? null : located.note.cardId
    },

    focusOf(id) {
      const located = locate(id)
      return 'ok' in located ? null : { id: located.note.id, project: labelOf(located, located.key) }
    },

    listForCard(cardId) {
      if (typeof cardId !== 'string' || !CARD_ID.test(cardId)) throw new Error('notes: a card id is 8 lowercase hex digits')
      const rows: Array<NotesCardRow & { updatedAt: number }> = []
      for (const key of new Set(deps.projects().map((p) => p.key))) {
        const summaries = listNotes(env, key)
        if (!summaries.ok) continue
        for (const s of summaries.value) {
          if (s.cardId === cardId) {
            rows.push({ id: s.id, title: s.title, status: s.status, steps: s.steps, stepsDone: s.stepsDone, updatedAt: s.updatedAt })
          }
        }
      }
      rows.sort(byOpenThenNewest)
      return rows.slice(0, CARD_NOTES_MAX).map(({ updatedAt: _updatedAt, ...row }) => row)
    },

    badge() {
      let open = 0
      let unseen = false
      for (const key of new Set((deps.badgeProjects ?? deps.projects)().map((p) => p.key))) {
        const summaries = listNotes(env, key, { status: 'open' })
        if (!summaries.ok) continue
        open += summaries.value.length
        unseen ||= summaries.value.some((s) => s.unseen)
      }
      return { open, unseen }
    },

    markSeen(id, rev) {
      const located = locate(id)
      if (!('ok' in located)) markNoteSeen(env, located.key, id, rev)
    }
  }
}

/** The Deck's own project first, then those of its live tiles, each key once under the first directory that reaches it; an exited tile does not widen the set. */
export function allowedProjects(
  input: { projectDir: string; tiles: ReadonlyArray<{ cwd: string; status: string }> },
  keyOf: (dir: string) => string
): NotesWindowProject[] {
  const dirs = new Set([input.projectDir, ...input.tiles.filter((t) => t.status !== 'exited').map((t) => t.cwd)])
  dirs.delete('')
  const projects = new Map<string, NotesWindowProject>()
  for (const dir of dirs) {
    const key = keyOf(dir)
    if (!projects.has(key)) projects.set(key, { key, dir })
  }
  return [...projects.values()]
}

/** The Deck's notes: one env, so a write by an agent or by the operator fires the same onChange. Kept in the app state of userData, shared by every window. */
export function createDeckNotes(
  userDataDir: string,
  hooks: { projects(keyOf: (dir: string) => string): NotesWindowProject[]; onChange?: NotesEnv['onChange'] },
  keyOf: (dir: string) => string = computeDeckProjectKey
): { actions: ReturnType<typeof createNotesActions>; service: NotesWindowService } {
  const env: NotesEnv = { root: appStateDirOf(userDataDir), onChange: hooks.onChange }
  // Deriving a key spawns git twice and blocks the main process. Only the badge remembers it: a remote
  // added during the run reaches the window at once and the rail at the next start.
  const keys = new Map<string, string>()
  const rememberedKeyOf = (dir: string): string => {
    let key = keys.get(dir)
    if (key === undefined) keys.set(dir, (key = keyOf(dir)))
    return key
  }
  return {
    actions: createNotesActions({ env, projectKeyOf: keyOf }),
    service: createNotesWindowService({
      env,
      projects: () => hooks.projects(keyOf),
      badgeProjects: () => hooks.projects(rememberedKeyOf)
    })
  }
}
