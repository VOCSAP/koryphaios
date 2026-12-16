// Durable operator notes: one JSON file per note under <root>/notes/<project>/.
// Every change is a read-modify-write under that note's own file lock, with the
// expected revision compared INSIDE the lock, so two Decks sharing one userData
// directory cannot overwrite each other's edit.
//
// Node builtins plus this layer's own helpers, no electron: it stays unit-testable under bun.

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-write'
import { type LockOpener, withFileLock } from './file-lock'
import { logWarn, reportError } from './log'

export const NOTE_LIMITS = {
  projectKey: 512,
  title: 200,
  steps: 50,
  gesture: 2_000,
  expected: 2_000,
  command: 4_000,
  comment: 4_000,
  comments: 200,
  addressee: 200
} as const

export type NoteStatus = 'open' | 'closed'

export interface NoteStep {
  gesture: string
  expected: string
  command: string | null
  done: boolean
}

export interface NoteComment {
  at: number
  text: string
}

export interface Note {
  id: string
  projectKey: string
  title: string
  steps: NoteStep[]
  comments: NoteComment[]
  status: NoteStatus
  rev: number
  /** A hint at who awaits the outcome, never an authority: peer ids and tile ids change every session. */
  addressee: string | null
  /** The roadmap card this note is about, as the first 8 hex of its id: a link only, nothing is written to the card. */
  cardId: string | null
  createdAt: number
  updatedAt: number
  closedAt: number | null
  /** The revision of the last agent write the operator has not been shown; absent once seen, so a note stored without it counts as seen. */
  unseenRev?: number
}

export interface NoteSummary {
  id: string
  title: string
  status: NoteStatus
  rev: number
  steps: number
  stepsDone: number
  cardId: string | null
  addressee: string | null
  updatedAt: number
  unseen: boolean
}

export interface NoteChange {
  projectKey: string
  id: string
  rev: number
}

export interface NotesEnv {
  /** The Deck's userData directory, resolved by the caller. */
  root: string
  /** Called after every successful write, outside the lock; a throwing listener never fails the write. */
  onChange?: (change: NoteChange) => void
  open?: LockOpener
  now?: () => number
  newId?: () => string
}

export type NoteRefusal =
  | { ok: false; reason: 'invalid'; message: string }
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'unreadable' }
  | { ok: false; reason: 'closed' }
  | { ok: false; reason: 'stale'; rev: number }

export type NoteResult<T> = { ok: true; value: T } | NoteRefusal

const SCOPE = 'notes-store'
const NOTE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NOTE_FILE_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/

const invalid = (message: string): NoteRefusal => ({ ok: false, reason: 'invalid', message })

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** The keys of `value` are all allowed and every required one is present. */
function hasKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value)
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k))
}

/** Tab, LF and CR pass; every other control character, C1 included (U+009B is a CSI), could reach a terminal through a copied command. */
function hasForbiddenControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null
  return hasForbiddenControl(value) ? null : value
}

function validRev(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function validStamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseAddressee(value: unknown): string | null | undefined {
  if (value === null) return null
  return cleanText(value, NOTE_LIMITS.addressee) ?? undefined
}

const CARD_SHORT_PATTERN = /^[0-9a-f]{8}$/
const CARD_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** null clears; a card id is its 8 lowercase hex, a full lowercase uuid is cut to them; anything else is undefined. */
function parseCardId(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  if (CARD_SHORT_PATTERN.test(value)) return value
  return CARD_UUID_PATTERN.test(value) ? value.slice(0, 8) : undefined
}

type StepInput = { gesture: string; expected: string; command: string | null }

function parseSteps(value: unknown): StepInput[] | string {
  if (!Array.isArray(value) || value.length === 0 || value.length > NOTE_LIMITS.steps) {
    return `steps must hold 1 to ${NOTE_LIMITS.steps} entries`
  }
  const steps: StepInput[] = []
  for (const raw of value) {
    if (!isRecord(raw) || !hasKeys(raw, ['gesture', 'expected'], ['command'])) {
      return 'a step carries exactly gesture, expected and optionally command'
    }
    const gesture = cleanText(raw.gesture, NOTE_LIMITS.gesture)
    const expected = cleanText(raw.expected, NOTE_LIMITS.expected)
    const command = raw.command === undefined ? null : cleanText(raw.command, NOTE_LIMITS.command)
    if (gesture === null || expected === null || (raw.command !== undefined && command === null)) {
      return 'a step text is empty, too long or holds a control character'
    }
    steps.push({ gesture, expected, command })
  }
  return steps
}

function parseCreate(
  input: unknown
): { title: string; steps: StepInput[]; addressee: string | null; cardId: string | null } | NoteRefusal {
  if (!isRecord(input) || !hasKeys(input, ['title', 'steps'], ['addressee', 'card'])) {
    return invalid('a note carries title, steps and optionally addressee and card')
  }
  const title = cleanText(input.title, NOTE_LIMITS.title)
  if (title === null) return invalid('title is empty, too long or holds a control character')
  const steps = parseSteps(input.steps)
  if (typeof steps === 'string') return invalid(steps)
  const addressee = input.addressee === undefined ? null : parseAddressee(input.addressee)
  if (addressee === undefined) return invalid('addressee is empty, too long or holds a control character')
  const cardId = input.card === undefined ? null : parseCardId(input.card)
  if (cardId === undefined) return invalid('card is not a roadmap card id')
  return { title, steps, addressee, cardId }
}

type Patch = { title?: string; steps?: StepInput[]; addressee?: string | null; cardId?: string | null }

function parsePatch(input: unknown): Patch | NoteRefusal {
  if (!isRecord(input) || !hasKeys(input, [], ['title', 'steps', 'addressee', 'card']) || Object.keys(input).length === 0) {
    return invalid('a patch carries at least one of title, steps, addressee and card')
  }
  const patch: Patch = {}
  if ('title' in input) {
    const title = cleanText(input.title, NOTE_LIMITS.title)
    if (title === null) return invalid('title is empty, too long or holds a control character')
    patch.title = title
  }
  if ('steps' in input) {
    const steps = parseSteps(input.steps)
    if (typeof steps === 'string') return invalid(steps)
    patch.steps = steps
  }
  if ('addressee' in input) {
    const addressee = parseAddressee(input.addressee)
    if (addressee === undefined) return invalid('addressee is empty, too long or holds a control character')
    patch.addressee = addressee
  }
  if ('card' in input) {
    const cardId = parseCardId(input.card)
    if (cardId === undefined) return invalid('card is not a roadmap card id')
    patch.cardId = cardId
  }
  return patch
}

function parseStoredNote(raw: unknown): Note | null {
  if (
    !isRecord(raw) ||
    !hasKeys(
      raw,
      ['id', 'projectKey', 'title', 'steps', 'comments', 'status', 'rev', 'addressee', 'createdAt', 'updatedAt', 'closedAt'],
      ['cardId', 'unseenRev']
    )
  ) {
    return null
  }
  const { id, projectKey, title, status, rev, addressee, createdAt, updatedAt, closedAt, unseenRev } = raw
  const cardId = raw.cardId === undefined ? null : raw.cardId
  if (cardId !== null && (typeof cardId !== 'string' || !CARD_SHORT_PATTERN.test(cardId))) return null
  if (typeof id !== 'string' || !NOTE_ID_PATTERN.test(id)) return null
  if (cleanText(projectKey, NOTE_LIMITS.projectKey) === null || cleanText(title, NOTE_LIMITS.title) === null) return null
  if (status !== 'open' && status !== 'closed') return null
  if (!validRev(rev) || !validStamp(createdAt) || !validStamp(updatedAt)) return null
  if (unseenRev !== undefined && (!validRev(unseenRev) || unseenRev > rev)) return null
  if (closedAt !== null && !validStamp(closedAt)) return null
  if (addressee !== null && parseAddressee(addressee) === undefined) return null
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > NOTE_LIMITS.steps) return null
  const steps: NoteStep[] = []
  for (const entry of raw.steps) {
    if (!isRecord(entry) || !hasKeys(entry, ['gesture', 'expected', 'command', 'done']) || typeof entry.done !== 'boolean') return null
    const gesture = cleanText(entry.gesture, NOTE_LIMITS.gesture)
    const expected = cleanText(entry.expected, NOTE_LIMITS.expected)
    const command = entry.command === null ? null : cleanText(entry.command, NOTE_LIMITS.command)
    if (gesture === null || expected === null || (entry.command !== null && command === null)) return null
    steps.push({ gesture, expected, command, done: entry.done })
  }
  if (!Array.isArray(raw.comments) || raw.comments.length > NOTE_LIMITS.comments) return null
  const comments: NoteComment[] = []
  for (const entry of raw.comments) {
    if (!isRecord(entry) || !hasKeys(entry, ['at', 'text']) || !validStamp(entry.at)) return null
    const text = cleanText(entry.text, NOTE_LIMITS.comment)
    if (text === null) return null
    comments.push({ at: entry.at, text })
  }
  return {
    id,
    projectKey: projectKey as string,
    title: title as string,
    steps,
    comments,
    status,
    rev,
    addressee: addressee as string | null,
    cardId,
    createdAt,
    updatedAt,
    closedAt: closedAt as number | null,
    ...(unseenRev === undefined ? {} : { unseenRev })
  }
}

function checkProjectKey(projectKey: unknown): NoteRefusal | null {
  if (cleanText(projectKey, NOTE_LIMITS.projectKey) === null || projectKey !== (projectKey as string).toLowerCase()) {
    return invalid('project_key is not a resolved lowercase key')
  }
  return null
}

function checkId(id: unknown): NoteRefusal | null {
  return typeof id === 'string' && NOTE_ID_PATTERN.test(id) ? null : invalid('id is not a note id')
}

function checkRev(rev: unknown): NoteRefusal | null {
  return validRev(rev) ? null : invalid('rev is not a revision')
}

/** project_key holds slashes and colons, so the directory is its digest. */
function projectDir(env: NotesEnv, projectKey: string): string {
  return join(env.root, 'notes', createHash('sha256').update(projectKey).digest('hex').slice(0, 32))
}

function noteFile(env: NotesEnv, projectKey: string, id: string): string {
  return join(projectDir(env, projectKey), `${id}.json`)
}

type Loaded = { kind: 'ok'; note: Note } | { kind: 'absent' } | { kind: 'corrupt' }

function load(file: string, projectKey: string, id: string): Loaded {
  if (!existsSync(file)) return { kind: 'absent' }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    // A parse message quotes the note, which holds the operator's text: only the kind of failure is traced.
    const kind = (e as NodeJS.ErrnoException).code ?? (e as Error).name
    reportError('notes-store', 'a stored note is unreadable', new Error(kind))
    return { kind: 'corrupt' }
  }
  const note = parseStoredNote(parsed)
  if (note === null || note.projectKey !== projectKey || note.id !== id) {
    reportError('notes-store', 'a stored note is malformed or sits in another project')
    return { kind: 'corrupt' }
  }
  return { kind: 'ok', note }
}

const now = (env: NotesEnv): number => (env.now ?? Date.now)()

function write(file: string, note: Note): void {
  writeFileAtomic(file, `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600, pathsInLogOnly: true })
}

function notifyChange(env: NotesEnv, result: NoteResult<Note>): NoteResult<Note> {
  if (!result.ok || env.onChange === undefined) return result
  try {
    env.onChange({ projectKey: result.value.projectKey, id: result.value.id, rev: result.value.rev })
  } catch (e) {
    // The detail can carry the note text, which the phone-readable journal must not.
    logWarn('notes-store', 'a change listener failed', e)
    reportError('notes-store', 'a change listener failed, detail in the Deck log file')
  }
  return result
}

export function createNote(env: NotesEnv, projectKey: string, input: unknown): NoteResult<Note> {
  const refused = checkProjectKey(projectKey)
  if (refused) return refused
  const parsed = parseCreate(input)
  if ('ok' in parsed) return parsed
  const id = (env.newId ?? randomUUID)()
  const badId = checkId(id)
  if (badId) return badId
  const file = noteFile(env, projectKey, id)
  mkdirSync(dirname(file), { recursive: true })
  const created = withFileLock<NoteResult<Note>>(
    file,
    SCOPE,
    () => {
      if (existsSync(file)) throw new Error('a note with this id already exists')
      const at = now(env)
      const note: Note = {
        id,
        projectKey,
        title: parsed.title,
        steps: parsed.steps.map((s) => ({ ...s, done: false })),
        comments: [],
        status: 'open',
        rev: 1,
        addressee: parsed.addressee,
        cardId: parsed.cardId,
        createdAt: at,
        updatedAt: at,
        closedAt: null,
        unseenRev: 1
      }
      write(file, note)
      return { ok: true, value: note }
    },
    { open: env.open, pathsInLogOnly: true }
  )
  return notifyChange(env, created)
}

export function readNote(env: NotesEnv, projectKey: string, id: string): NoteResult<Note> {
  const refused = checkProjectKey(projectKey) ?? checkId(id)
  if (refused) return refused
  const loaded = load(noteFile(env, projectKey, id), projectKey, id)
  if (loaded.kind === 'ok') return { ok: true, value: loaded.note }
  return { ok: false, reason: loaded.kind === 'absent' ? 'not-found' : 'unreadable' }
}

function parseFilter(filter: unknown): { status?: NoteStatus } | NoteRefusal {
  if (!isRecord(filter) || !hasKeys(filter, [], ['status'])) return invalid('a filter is {} or {status}')
  if (!('status' in filter)) return {}
  if (filter.status !== 'open' && filter.status !== 'closed') return invalid('status is open or closed')
  return { status: filter.status }
}

export function listNotes(env: NotesEnv, projectKey: string, filter: unknown = {}): NoteResult<NoteSummary[]> {
  const refused = checkProjectKey(projectKey)
  if (refused) return refused
  const parsed = parseFilter(filter)
  if ('ok' in parsed) return parsed
  const dir = projectDir(env, projectKey)
  if (!existsSync(dir)) return { ok: true, value: [] }
  const summaries: NoteSummary[] = []
  for (const name of readdirSync(dir)) {
    const id = NOTE_FILE_PATTERN.exec(name)?.[1]
    if (id === undefined) continue
    const loaded = load(join(dir, name), projectKey, id)
    if (loaded.kind !== 'ok' || (parsed.status !== undefined && loaded.note.status !== parsed.status)) continue
    const { note } = loaded
    summaries.push({
      id,
      title: note.title,
      status: note.status,
      rev: note.rev,
      steps: note.steps.length,
      stepsDone: note.steps.filter((s) => s.done).length,
      cardId: note.cardId,
      addressee: note.addressee,
      updatedAt: note.updatedAt,
      unseen: note.unseenRev !== undefined
    })
  }
  summaries.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
  return { ok: true, value: summaries }
}

/** `change` returns the next note, or a refusal that leaves the file and its revision untouched. */
function mutate(
  env: NotesEnv,
  projectKey: string,
  id: string,
  expectedRev: number,
  change: (note: Note) => Note | NoteRefusal
): NoteResult<Note> {
  const refused = checkProjectKey(projectKey) ?? checkId(id) ?? checkRev(expectedRev)
  if (refused) return refused
  const file = noteFile(env, projectKey, id)
  if (!existsSync(dirname(file))) return { ok: false, reason: 'not-found' }
  const changed = withFileLock<NoteResult<Note>>(
    file,
    SCOPE,
    () => {
      const loaded = load(file, projectKey, id)
      if (loaded.kind === 'absent') return { ok: false, reason: 'not-found' }
      if (loaded.kind === 'corrupt') return { ok: false, reason: 'unreadable' }
      if (loaded.note.rev !== expectedRev) return { ok: false, reason: 'stale', rev: loaded.note.rev }
      if (loaded.note.status === 'closed') return { ok: false, reason: 'closed' }
      if (!Number.isSafeInteger(loaded.note.rev + 1)) return invalid('this note cannot take another revision')
      const next = change(loaded.note)
      if ('ok' in next) return next
      const stored: Note = { ...next, rev: loaded.note.rev + 1, updatedAt: now(env) }
      write(file, stored)
      return { ok: true, value: stored }
    },
    { open: env.open, pathsInLogOnly: true }
  )
  return notifyChange(env, changed)
}

/** A step keeps the operator's tick only while its gesture is unchanged: a rewritten gesture has not been done. */
function carryDone(previous: NoteStep[], steps: StepInput[]): NoteStep[] {
  return steps.map((step, index) => {
    const prior = previous[index]
    return { ...step, done: prior !== undefined && prior.gesture === step.gesture && prior.done }
  })
}

export function updateNote(env: NotesEnv, projectKey: string, id: string, expectedRev: number, patch: unknown): NoteResult<Note> {
  const parsed = parsePatch(patch)
  if ('ok' in parsed) return parsed
  return mutate(env, projectKey, id, expectedRev, (note) => ({
    ...note,
    title: parsed.title ?? note.title,
    steps: parsed.steps ? carryDone(note.steps, parsed.steps) : note.steps,
    addressee: parsed.addressee === undefined ? note.addressee : parsed.addressee,
    cardId: parsed.cardId === undefined ? note.cardId : parsed.cardId,
    unseenRev: note.rev + 1
  }))
}

/** Clears the unseen mark once the operator has been shown revision `rev`. Neither rev nor updatedAt moves, so the revision an agent holds stays valid. */
export function markNoteSeen(env: NotesEnv, projectKey: string, id: string, rev: number): NoteResult<Note> {
  const refused = checkProjectKey(projectKey) ?? checkId(id) ?? checkRev(rev)
  if (refused) return refused
  const file = noteFile(env, projectKey, id)
  if (!existsSync(dirname(file))) return { ok: false, reason: 'not-found' }
  let cleared = false
  const marked = withFileLock<NoteResult<Note>>(
    file,
    SCOPE,
    () => {
      const loaded = load(file, projectKey, id)
      if (loaded.kind !== 'ok') return { ok: false, reason: loaded.kind === 'absent' ? 'not-found' : 'unreadable' }
      const { unseenRev, ...seen } = loaded.note
      if (unseenRev === undefined || rev < unseenRev) return { ok: true, value: loaded.note }
      write(file, seen)
      cleared = true
      return { ok: true, value: seen }
    },
    { open: env.open, pathsInLogOnly: true }
  )
  return cleared ? notifyChange(env, marked) : marked
}

export function closeNote(env: NotesEnv, projectKey: string, id: string, expectedRev: number): NoteResult<Note> {
  return mutate(env, projectKey, id, expectedRev, (note) => ({ ...note, status: 'closed', closedAt: now(env) }))
}

export function setStepDone(
  env: NotesEnv,
  projectKey: string,
  id: string,
  expectedRev: number,
  index: unknown,
  done: unknown
): NoteResult<Note> {
  return mutate(env, projectKey, id, expectedRev, (note) => {
    if (typeof done !== 'boolean') return invalid('done must be a boolean')
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= note.steps.length) {
      return invalid('index is not a step of this note')
    }
    return { ...note, steps: note.steps.map((s, i) => (i === index ? { ...s, done } : s)) }
  })
}

export function addComment(env: NotesEnv, projectKey: string, id: string, expectedRev: number, text: unknown): NoteResult<Note> {
  return mutate(env, projectKey, id, expectedRev, (note) => {
    const clean = cleanText(text, NOTE_LIMITS.comment)
    if (clean === null) return invalid('a comment is empty, too long or holds a control character')
    if (note.comments.length >= NOTE_LIMITS.comments) return invalid('this note holds the most comments it can')
    return { ...note, comments: [...note.comments, { at: now(env), text: clean }] }
  })
}
