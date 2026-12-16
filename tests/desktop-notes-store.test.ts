import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FileLockError, type LockOpener } from '../desktop/src/main/file-lock.ts'
import { initDeckLog, onDeckError } from '../desktop/src/main/log.ts'
import {
  addComment,
  closeNote,
  createNote,
  listNotes,
  markNoteSeen,
  NOTE_LIMITS,
  type Note,
  type NoteResult,
  type NotesEnv,
  readNote,
  setStepDone,
  updateNote
} from '../desktop/src/main/notes-store.ts'

const KEY = 'github.com/acme/app'
const OTHER_KEY = 'github.com/acme/other'
const STEP = { gesture: 'Run the installer', expected: 'It prints "done"' }
const ESC = String.fromCharCode(27)

const dirs: string[] = []
const reports: Array<{ scope: string; text: string }> = []

// reportError echoes to the console while no log file is open: kept out of the run output so a trace
// that names an error kind is not mistaken for a failure of the run.
const consoleError = console.error

beforeEach(() => {
  reports.length = 0
  console.error = () => {}
  onDeckError((scope, text) => reports.push({ scope, text }))
})
afterEach(() => {
  console.error = consoleError
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
afterAll(() => onDeckError(() => {}))

const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

function makeEnv(extra: Partial<NotesEnv> = {}): NotesEnv {
  const root = mkdtempSync(join(tmpdir(), 'kory-notes-'))
  dirs.push(root)
  let clock = 1_000
  let seq = 0
  return { root, now: () => clock++, newId: () => uuid(++seq), ...extra }
}

function value<T>(result: NoteResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.reason}`)
  return result.value
}

const input = (over: Record<string, unknown> = {}) => ({ title: 'Device campaign', steps: [STEP], ...over })

function make(env: NotesEnv, key = KEY, over: Record<string, unknown> = {}): Note {
  return value(createNote(env, key, input(over)))
}

function filesOf(root: string, id: string): string[] {
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((p) => p.endsWith(`${id}.json`))
    .map((p) => join(root, p))
}

function diskNote(root: string, id: string): Note {
  return JSON.parse(readFileSync(filesOf(root, id)[0]!, 'utf8')) as Note
}

const noteFileOf = (lockPath: string): string => lockPath.replace(/\.lock\.sqlite$/, '')

describe('storage key', () => {
  test('two notes of one project are stored and read apart', () => {
    const env = makeEnv()
    const a = make(env, KEY, { title: 'first' })
    const b = make(env, KEY, { title: 'second' })
    expect(a.id).not.toBe(b.id)
    expect(value(readNote(env, KEY, a.id)).title).toBe('first')
    expect(value(readNote(env, KEY, b.id)).title).toBe('second')
    expect(value(listNotes(env, KEY)).map((n) => n.id).sort()).toEqual([a.id, b.id].sort())
  })

  test('two projects never see each other, even holding the same note id', () => {
    const env = makeEnv({ newId: () => uuid(7) })
    const mine = make(env, KEY, { title: 'mine' })
    const theirs = make(env, OTHER_KEY, { title: 'theirs' })
    expect(mine.id).toBe(theirs.id)
    expect(value(readNote(env, KEY, mine.id)).title).toBe('mine')
    expect(value(readNote(env, OTHER_KEY, mine.id)).title).toBe('theirs')
    expect(value(listNotes(env, KEY)).length).toBe(1)
  })

  test('a note id of another project is not found, and its list stays empty', () => {
    const env = makeEnv()
    const note = make(env)
    expect(readNote(env, OTHER_KEY, note.id)).toEqual({ ok: false, reason: 'not-found' })
    expect(value(listNotes(env, OTHER_KEY))).toEqual([])
  })

  test('a file of another project sitting under the same note id is refused as unreadable', () => {
    const env = makeEnv({ newId: () => uuid(7) })
    const mine = make(env, KEY, { title: 'mine' })
    make(env, OTHER_KEY, { title: 'theirs' })
    const files = filesOf(env.root, mine.id)
    const mineFile = files.find((f) => (JSON.parse(readFileSync(f, 'utf8')) as Note).projectKey === KEY)!
    const theirsFile = files.find((f) => f !== mineFile)!
    writeFileSync(theirsFile, readFileSync(mineFile))
    expect(readNote(env, OTHER_KEY, mine.id)).toEqual({ ok: false, reason: 'unreadable' })
    expect(value(listNotes(env, OTHER_KEY))).toEqual([])
    expect(value(readNote(env, KEY, mine.id)).title).toBe('mine')
    expect(reports.some((r) => r.scope === 'notes-store')).toBe(true)
  })

  test('a file of another note of the same project sitting in this note id slot is refused as unreadable', () => {
    const env = makeEnv()
    const first = make(env, KEY, { title: 'first' })
    const second = make(env, KEY, { title: 'second' })
    writeFileSync(filesOf(env.root, second.id)[0]!, readFileSync(filesOf(env.root, first.id)[0]!))
    expect(readNote(env, KEY, second.id)).toEqual({ ok: false, reason: 'unreadable' })
    expect(value(listNotes(env, KEY)).map((n) => n.id)).toEqual([first.id])
    expect(value(readNote(env, KEY, first.id)).title).toBe('first')
  })

  test('a note id that is a lowercase UUID is the only one reaching a path', () => {
    const env = makeEnv()
    const note = make(env)
    const outside = join(env.root, 'secret.json')
    writeFileSync(outside, JSON.stringify({ ...note, id: '../../secret' }))
    const hostile = ['../../secret', '..\\..\\secret', uuid(10).toUpperCase(), `${note.id}/..`, '', 'x']
    for (const id of hostile) {
      const label = JSON.stringify(id)
      expect(readNote(env, KEY, id), `read ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(updateNote(env, KEY, id, 1, { title: 'x' }), `update ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(closeNote(env, KEY, id, 1), `close ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(setStepDone(env, KEY, id, 1, 0, true), `step ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(addComment(env, KEY, id, 1, 'x'), `comment ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(readFileSync(outside, 'utf8')).toContain('../../secret')
  })

  test('an injected id that is not a UUID refuses the creation and writes nothing', () => {
    const env = makeEnv({ newId: () => '../x' })
    expect(createNote(env, KEY, input())).toMatchObject({ ok: false, reason: 'invalid' })
    expect(readdirSync(env.root)).toEqual([])
  })

  test('creating over an existing id throws instead of replacing the note', () => {
    const env = makeEnv({ newId: () => uuid(3) })
    const first = make(env, KEY, { title: 'kept' })
    expect(() => createNote(env, KEY, input({ title: 'replacement' }))).toThrow('already exists')
    expect(value(readNote(env, KEY, first.id)).title).toBe('kept')
  })

  test('a project key that is not a resolved lowercase key is refused on every entry point', () => {
    const env = makeEnv()
    const note = make(env)
    const tooLong = 'a'.repeat(NOTE_LIMITS.projectKey + 1)
    for (const key of ['', 'Github.com/Acme/App', tooLong, `a${ESC}b`, 42 as unknown as string]) {
      expect(createNote(env, key, input()), `create ${String(key).slice(0, 20)}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(readNote(env, key, note.id)).toMatchObject({ ok: false, reason: 'invalid' })
      expect(listNotes(env, key)).toMatchObject({ ok: false, reason: 'invalid' })
      expect(updateNote(env, key, note.id, 1, { title: 'x' })).toMatchObject({ ok: false, reason: 'invalid' })
    }
  })
})

describe('hostile input', () => {
  const longer = (n: number) => 'x'.repeat(n)
  const refusedCases: Array<[string, unknown]> = [
    ['null', null],
    ['an array', []],
    ['a string', 'note'],
    ['an unknown top-level key', input({ status: 'closed' })],
    ['a prototype key', JSON.parse(`{"title":"t","steps":[{"gesture":"g","expected":"e"}],"__proto__":{"x":1}}`)],
    ['no title', { steps: [STEP] }],
    ['an empty title', input({ title: '' })],
    ['a title over the bound', input({ title: longer(NOTE_LIMITS.title + 1) })],
    ['a numeric title', input({ title: 5 })],
    ['no steps', input({ steps: [] })],
    ['steps that are not a list', input({ steps: STEP })],
    ['one step over the bound', input({ steps: Array.from({ length: NOTE_LIMITS.steps + 1 }, () => STEP) })],
    ['a step that is pre-ticked', input({ steps: [{ ...STEP, done: true }] })],
    ['a step with an unknown key', input({ steps: [{ ...STEP, image: 'a.png' }] })],
    ['a step without expected', input({ steps: [{ gesture: 'g' }] })],
    ['a gesture over the bound', input({ steps: [{ ...STEP, gesture: longer(NOTE_LIMITS.gesture + 1) }] })],
    ['an expected over the bound', input({ steps: [{ ...STEP, expected: longer(NOTE_LIMITS.expected + 1) }] })],
    ['a command over the bound', input({ steps: [{ ...STEP, command: longer(NOTE_LIMITS.command + 1) }] })],
    ['an empty command', input({ steps: [{ ...STEP, command: '' }] })],
    ['a command holding an escape character', input({ steps: [{ ...STEP, command: `ls${ESC}[2J` }] })],
    ['a title holding a NUL', input({ title: `a${String.fromCharCode(0)}b` })],
    ['an addressee over the bound', input({ addressee: longer(NOTE_LIMITS.addressee + 1) })],
    ['an addressee that is a number', input({ addressee: 12 })]
  ]
  for (const [name, body] of refusedCases) {
    test(`a creation with ${name} is refused and writes nothing`, () => {
      const env = makeEnv()
      expect(createNote(env, KEY, body)).toMatchObject({ ok: false, reason: 'invalid' })
      expect(readdirSync(env.root)).toEqual([])
    })
  }

  test('the bounds themselves are accepted, and tab, newline and carriage return pass in a command', () => {
    const env = makeEnv()
    const note = value(
      createNote(env, KEY, {
        title: 'x'.repeat(NOTE_LIMITS.title),
        steps: Array.from({ length: NOTE_LIMITS.steps }, () => ({
          gesture: 'g'.repeat(NOTE_LIMITS.gesture),
          expected: 'e'.repeat(NOTE_LIMITS.expected),
          command: `a\tb\r\nc${'z'.repeat(NOTE_LIMITS.command - 6)}`
        })),
        addressee: 'a'.repeat(NOTE_LIMITS.addressee)
      })
    )
    expect(value(readNote(env, KEY, note.id)).steps.length).toBe(NOTE_LIMITS.steps)
  })

  test('a revision that is not a positive safe integer is refused before the file is touched', () => {
    const env = makeEnv()
    const note = make(env)
    const bad: unknown[] = [Number.NaN, 1.5, 0, -1, '1', null, Infinity, 2 ** 53, undefined]
    for (const rev of bad) {
      const label = String(rev)
      expect(updateNote(env, KEY, note.id, rev as number, { title: 'x' }), `update ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(closeNote(env, KEY, note.id, rev as number), `close ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(setStepDone(env, KEY, note.id, rev as number, 0, true), `step ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(addComment(env, KEY, note.id, rev as number, 'x'), `comment ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(diskNote(env.root, note.id).rev).toBe(1)
  })

  test('a patch with no known key, an unknown key or a bad value is refused and leaves the revision', () => {
    const env = makeEnv()
    const note = make(env)
    const patches: unknown[] = [{}, null, [], { rev: 5 }, { status: 'closed' }, { steps: [{ ...STEP, done: true }] }, { title: '' }, { addressee: 3 }]
    for (const patch of patches) {
      expect(updateNote(env, KEY, note.id, 1, patch), JSON.stringify(patch)).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(diskNote(env.root, note.id).rev).toBe(1)
  })

  test('a step index or a done flag that does not fit is refused and leaves the revision', () => {
    const env = makeEnv()
    const note = make(env)
    for (const index of [-1, 1, 1.5, Number.NaN, '0', null]) {
      expect(setStepDone(env, KEY, note.id, 1, index, true), `index ${String(index)}`).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(setStepDone(env, KEY, note.id, 1, 0, 'yes')).toMatchObject({ ok: false, reason: 'invalid' })
    expect(diskNote(env.root, note.id).rev).toBe(1)
  })

  test('a comment that is empty, too long or holds a control character is refused', () => {
    const env = makeEnv()
    const note = make(env)
    for (const text of ['', 'x'.repeat(NOTE_LIMITS.comment + 1), `a${ESC}b`, 7]) {
      expect(addComment(env, KEY, note.id, 1, text)).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(diskNote(env.root, note.id).rev).toBe(1)
  })

  test('a note already holding the most comments refuses one more', () => {
    const env = makeEnv()
    const note = make(env)
    const file = filesOf(env.root, note.id)[0]!
    const full = { ...note, comments: Array.from({ length: NOTE_LIMITS.comments }, (_, i) => ({ at: i, text: 'c' })) }
    writeFileSync(file, JSON.stringify(full))
    expect(addComment(env, KEY, note.id, 1, 'one more')).toMatchObject({ ok: false, reason: 'invalid' })
  })
})

describe('revision and lock', () => {
  test('a stale revision is refused with the current one and the stored note is unchanged', () => {
    const env = makeEnv()
    const note = make(env)
    const second = value(updateNote(env, KEY, note.id, 1, { title: 'second' }))
    expect(second.rev).toBe(2)
    expect(updateNote(env, KEY, note.id, 1, { title: 'third' })).toEqual({ ok: false, reason: 'stale', rev: 2 })
    expect(setStepDone(env, KEY, note.id, 1, 0, true)).toEqual({ ok: false, reason: 'stale', rev: 2 })
    expect(diskNote(env.root, note.id).title).toBe('second')
  })

  test('the revision is compared after the lock is taken, against what another writer just stored', () => {
    let armed = false
    const open: LockOpener = (path) => ({
      exec(sql: string) {
        if (!armed || sql !== 'BEGIN IMMEDIATE') return
        armed = false
        const file = noteFileOf(path)
        const stored = JSON.parse(readFileSync(file, 'utf8')) as Note
        writeFileSync(file, JSON.stringify({ ...stored, rev: stored.rev + 1, title: 'written by another Deck' }))
      },
      close() {}
    })
    const env = makeEnv({ open })
    const note = make(env)
    armed = true
    expect(updateNote(env, KEY, note.id, 1, { title: 'mine' })).toEqual({ ok: false, reason: 'stale', rev: 2 })
    expect(diskNote(env.root, note.id).title).toBe('written by another Deck')
  })

  const operations: Array<[string, (env: NotesEnv, note: Note) => NoteResult<Note>]> = [
    ['create', (env) => createNote(env, KEY, input())],
    ['update', (env, n) => updateNote(env, KEY, n.id, n.rev, { title: 'edited' })],
    ['close', (env, n) => closeNote(env, KEY, n.id, n.rev)],
    ['step', (env, n) => setStepDone(env, KEY, n.id, n.rev, 0, true)],
    ['comment', (env, n) => addComment(env, KEY, n.id, n.rev, 'seen')]
  ]
  for (const [name, run] of operations) {
    test(`${name} holds the lock while the new revision reaches the disk`, () => {
      const events: string[] = []
      const open: LockOpener = (path) => ({
        exec(sql: string) {
          if (sql === 'BEGIN IMMEDIATE') events.push('locked')
          if (sql === 'ROLLBACK') events.push(`released with rev ${(JSON.parse(readFileSync(noteFileOf(path), 'utf8')) as Note).rev}`)
        },
        close() {}
      })
      const env = makeEnv({ open })
      const seed = name === 'create' ? null : make(env)
      events.length = 0
      const result = value(run(env, seed ?? ({} as Note)))
      expect(events, `${name} must write between taking and releasing the lock`).toEqual(['locked', `released with rev ${result.rev}`])
    })
  }

  test('a lock held past its timeout surfaces as FileLockError and the note is untouched', () => {
    let busy = false
    const open: LockOpener = () => ({
      exec(sql: string) {
        if (busy && sql === 'BEGIN IMMEDIATE') throw Object.assign(new Error('database is locked'), { errcode: 5 })
      },
      close() {}
    })
    const env = makeEnv({ open })
    const note = make(env)
    busy = true
    expect(() => updateNote(env, KEY, note.id, 1, { title: 'x' })).toThrow(FileLockError)
    expect(diskNote(env.root, note.id).title).toBe('Device campaign')
  })

  test('a write replaces the file instead of truncating it, and leaves no temp file', () => {
    const env = makeEnv()
    const note = make(env)
    const file = filesOf(env.root, note.id)[0]!
    const before = statSync(file, { bigint: true }).ino
    value(updateNote(env, KEY, note.id, 1, { title: 'edited' }))
    expect(statSync(file, { bigint: true }).ino).not.toBe(before)
    expect(readdirSync(dirname(file)).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })
})

describe('stored data is hostile too', () => {
  test('a garbage file is unreadable, traced in the notes-store scope, and skipped by the list', () => {
    const env = makeEnv()
    const bad = make(env, KEY, { title: 'bad' })
    const good = make(env, KEY, { title: 'good' })
    writeFileSync(filesOf(env.root, bad.id)[0]!, '{not json')
    reports.length = 0
    expect(readNote(env, KEY, bad.id)).toEqual({ ok: false, reason: 'unreadable' })
    expect(updateNote(env, KEY, bad.id, 1, { title: 'x' })).toEqual({ ok: false, reason: 'unreadable' })
    expect(value(listNotes(env, KEY)).map((n) => n.id)).toEqual([good.id])
    expect(reports.length).toBeGreaterThan(0)
    expect(reports.every((r) => r.scope === 'notes-store')).toBe(true)
  })

  test('a stored note with an unknown key, a wrong status, revision 0, no step or a step without its tick is unreadable', () => {
    const env = makeEnv()
    const note = make(env)
    const file = filesOf(env.root, note.id)[0]!
    const stored = diskNote(env.root, note.id) as unknown as Record<string, unknown>
    const broken: Array<Record<string, unknown>> = [
      { ...stored, image: 'a.png' },
      { ...stored, status: 'archived' },
      { ...stored, rev: 0 },
      { ...stored, steps: [] },
      { ...stored, steps: [{ gesture: 'g', expected: 'e', command: null }] }
    ]
    for (const body of broken) {
      writeFileSync(file, JSON.stringify(body))
      expect(readNote(env, KEY, note.id), JSON.stringify(body).slice(0, 60)).toEqual({ ok: false, reason: 'unreadable' })
    }
  })

  test('an update of a missing note is not-found, without creating its directory', () => {
    const env = makeEnv()
    expect(updateNote(env, KEY, uuid(9), 1, { title: 'x' })).toEqual({ ok: false, reason: 'not-found' })
    expect(readdirSync(env.root)).toEqual([])
  })
})

describe('the link to a roadmap card', () => {
  const CARD = '2197cc28'
  const FULL = '2197cc28-9611-4a6d-be98-f8cf5914b362'

  test('a note keeps no card by default, the 8 hex of a card id, or the first 8 of a full lowercase uuid', () => {
    const env = makeEnv()
    expect(make(env).cardId).toBeNull()
    expect(make(env, KEY, { card: CARD }).cardId).toBe(CARD)
    expect(make(env, KEY, { card: FULL }).cardId).toBe(CARD)
    expect(make(env, KEY, { card: null }).cardId).toBeNull()
  })

  test('a card that is not a card id is refused on creation and writes nothing', () => {
    const env = makeEnv()
    for (const card of ['2197CC28', '2197cc2', '2197cc289', '2197cc28-9611', FULL.toUpperCase(), '', 'zzzzzzzz', 42, ['2197cc28']]) {
      expect(createNote(env, KEY, input({ card })), JSON.stringify(card)).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(readdirSync(env.root)).toEqual([])
  })

  test('an update sets, keeps or clears the card, and refuses a bad one without touching the revision', () => {
    const env = makeEnv()
    const note = make(env)
    const set = value(updateNote(env, KEY, note.id, 1, { card: FULL }))
    expect(set.cardId).toBe(CARD)
    const kept = value(updateNote(env, KEY, note.id, 2, { title: 'renamed' }))
    expect(kept.cardId).toBe(CARD)
    expect(updateNote(env, KEY, note.id, 3, { card: 'nope' })).toMatchObject({ ok: false, reason: 'invalid' })
    expect(diskNote(env.root, note.id).rev).toBe(3)
    expect(value(updateNote(env, KEY, note.id, 3, { card: null })).cardId).toBeNull()
  })

  test('the list carries the card and the addressee of each note', () => {
    const env = makeEnv()
    const linked = make(env, KEY, { card: CARD, addressee: 'peer-3' })
    make(env)
    const rows = value(listNotes(env, KEY)).map((s) => [s.id, s.cardId, s.addressee])
    expect(rows).toContainEqual([linked.id, CARD, 'peer-3'])
    expect(rows.filter(([, card, who]) => card === null && who === null)).toHaveLength(1)
  })

  test('a note stored before the link existed still reads, with no card, and takes it later', () => {
    const env = makeEnv()
    const note = make(env)
    const file = filesOf(env.root, note.id)[0]!
    const { cardId: _dropped, ...before } = diskNote(env.root, note.id)
    writeFileSync(file, JSON.stringify(before))
    expect(value(readNote(env, KEY, note.id)).cardId).toBeNull()
    expect(value(updateNote(env, KEY, note.id, 1, { card: CARD })).cardId).toBe(CARD)
    expect(diskNote(env.root, note.id).cardId).toBe(CARD)
  })

  test('a stored card that is not 8 lowercase hex makes the note unreadable', () => {
    const env = makeEnv()
    const note = make(env)
    const file = filesOf(env.root, note.id)[0]!
    for (const cardId of ['2197CC28', FULL, 42, '']) {
      writeFileSync(file, JSON.stringify({ ...diskNote(env.root, note.id), cardId }))
      expect(readNote(env, KEY, note.id), JSON.stringify(cardId)).toEqual({ ok: false, reason: 'unreadable' })
    }
  })
})

describe('the change hook', () => {
  type Change = { projectKey: string; id: string; rev: number }
  function hooked(): { env: NotesEnv; changes: Change[] } {
    const changes: Change[] = []
    return { env: makeEnv({ onChange: (c) => changes.push(c) }), changes }
  }

  test('fires once per successful write, with the revision just stored', () => {
    const { env, changes } = hooked()
    const note = make(env)
    value(updateNote(env, KEY, note.id, 1, { title: 'renamed' }))
    value(setStepDone(env, KEY, note.id, 2, 0, true))
    value(addComment(env, KEY, note.id, 3, 'seen'))
    value(closeNote(env, KEY, note.id, 4))
    expect(changes).toEqual([1, 2, 3, 4, 5].map((rev) => ({ projectKey: KEY, id: note.id, rev })))
  })

  test('stays silent on a read, a list and every refusal', () => {
    const { env, changes } = hooked()
    const note = make(env)
    changes.length = 0
    readNote(env, KEY, note.id)
    listNotes(env, KEY)
    updateNote(env, KEY, note.id, 9, { title: 'stale' })
    updateNote(env, KEY, note.id, 1, { card: 'nope' })
    updateNote(env, KEY, uuid(99), 1, { title: 'missing' })
    setStepDone(env, KEY, note.id, 1, 7, true)
    createNote(env, KEY, { title: 'no steps' })
    value(closeNote(env, KEY, note.id, 1))
    changes.length = 0
    updateNote(env, KEY, note.id, 2, { title: 'closed' })
    addComment(env, KEY, note.id, 2, 'late')
    expect(changes).toEqual([])
    expect(reports, 'a refusal is not a listener failure either').toEqual([])
  })

  test('runs after the file holds the new revision, so a listener reads what it was told about', () => {
    const seen: Array<number | undefined> = []
    const env = makeEnv({
      onChange: (c) => {
        const read = readNote(env, c.projectKey, c.id)
        seen.push(read.ok ? read.value.rev : undefined)
      }
    })
    const note = make(env)
    value(updateNote(env, KEY, note.id, 1, { title: 'renamed' }))
    expect(seen).toEqual([1, 2])
  })

  test('a listener that throws never fails the write, and its error text stays out of the journal', () => {
    const env = makeEnv({
      onChange: () => {
        throw new Error('LISTENER_CANARY note text')
      }
    })
    const note = make(env)
    expect(value(updateNote(env, KEY, note.id, 1, { title: 'still written' })).title).toBe('still written')
    expect(diskNote(env.root, note.id).rev).toBe(2)
    expect(reports.map((r) => r.scope)).toEqual(['notes-store', 'notes-store'])
    expect(JSON.stringify(reports)).not.toContain('LISTENER_CANARY')
  })
})

describe('what the agent and the operator can change', () => {
  test('a new note is open at revision 1 with unticked steps and no comment', () => {
    const env = makeEnv()
    const note = make(env, KEY, { addressee: 'peer-12' })
    expect(note).toMatchObject({
      projectKey: KEY,
      title: 'Device campaign',
      status: 'open',
      rev: 1,
      addressee: 'peer-12',
      comments: [],
      closedAt: null,
      steps: [{ ...STEP, command: null, done: false }]
    })
    expect(note.createdAt).toBe(note.updatedAt)
  })

  test('an update keeps what it does not name, bumps the revision and sets the addressee hint', () => {
    const env = makeEnv()
    const note = make(env)
    const next = value(updateNote(env, KEY, note.id, 1, { addressee: 'peer-40' }))
    expect(next).toMatchObject({ title: 'Device campaign', rev: 2, addressee: 'peer-40', steps: note.steps })
    expect(next.updatedAt).toBeGreaterThan(note.updatedAt)
    expect(value(updateNote(env, KEY, note.id, 2, { addressee: null })).addressee).toBeNull()
  })

  test('rewriting the steps keeps the tick of a step whose gesture is unchanged and clears the others', () => {
    const env = makeEnv()
    const note = make(env, KEY, { steps: [STEP, { gesture: 'Open the app', expected: 'A window' }] })
    let rev = value(setStepDone(env, KEY, note.id, 1, 0, true)).rev
    rev = value(setStepDone(env, KEY, note.id, rev, 1, true)).rev
    const next = value(
      updateNote(env, KEY, note.id, rev, {
        steps: [STEP, { gesture: 'Open the app twice', expected: 'Two windows', command: 'app --new' }]
      })
    )
    expect(next.steps.map((s) => s.done)).toEqual([true, false])
    expect(next.steps[1]!.command).toBe('app --new')
  })

  test('the operator ticks a step and adds comments, each bumping the revision', () => {
    const env = makeEnv()
    const note = make(env)
    const ticked = value(setStepDone(env, KEY, note.id, 1, 0, true))
    expect(ticked.steps[0]!.done).toBe(true)
    const commented = value(addComment(env, KEY, note.id, ticked.rev, 'step 1 prints a warning'))
    expect(commented.comments).toEqual([{ at: expect.any(Number), text: 'step 1 prints a warning' }])
    expect(commented.rev).toBe(3)
    expect(value(setStepDone(env, KEY, note.id, 3, 0, false)).steps[0]!.done).toBe(false)
  })

  test('a closed note stays readable and refuses every change', () => {
    const env = makeEnv()
    const note = make(env)
    const closed = value(closeNote(env, KEY, note.id, 1))
    expect(closed).toMatchObject({ status: 'closed', rev: 2 })
    expect(closed.closedAt).not.toBeNull()
    expect(value(readNote(env, KEY, note.id)).status).toBe('closed')
    expect(updateNote(env, KEY, note.id, 2, { title: 'x' })).toEqual({ ok: false, reason: 'closed' })
    expect(closeNote(env, KEY, note.id, 2)).toEqual({ ok: false, reason: 'closed' })
    expect(setStepDone(env, KEY, note.id, 2, 0, true)).toEqual({ ok: false, reason: 'closed' })
    expect(addComment(env, KEY, note.id, 2, 'late')).toEqual({ ok: false, reason: 'closed' })
    expect(diskNote(env.root, note.id).rev).toBe(2)
  })

  test('the list gives counts, newest first, filters by status and ignores files that are not notes', () => {
    const env = makeEnv()
    const older = make(env, KEY, { title: 'older', steps: [STEP, STEP] })
    const newer = make(env, KEY, { title: 'newer' })
    value(setStepDone(env, KEY, older.id, 1, 0, true))
    value(closeNote(env, KEY, newer.id, 1))
    const dir = dirname(filesOf(env.root, older.id)[0]!)
    writeFileSync(join(dir, 'README.txt'), 'not a note')
    mkdirSync(join(dir, `${uuid(99)}.json`))
    const all = value(listNotes(env, KEY))
    expect(all.map((n) => [n.title, n.status, n.steps, n.stepsDone])).toEqual([
      ['newer', 'closed', 1, 0],
      ['older', 'open', 2, 1]
    ])
    expect(value(listNotes(env, KEY, { status: 'open' })).map((n) => n.title)).toEqual(['older'])
    expect(value(listNotes(env, KEY, { status: 'closed' })).map((n) => n.title)).toEqual(['newer'])
  })
})

describe('what the operator has not seen', () => {
  const summary = (env: NotesEnv) => value(listNotes(env, KEY)).map((n) => n.unseen)

  test('a new note and an agent update are unseen, on disk, until the revision shown reaches them', () => {
    const changes: number[] = []
    const env = makeEnv({ onChange: (c) => changes.push(c.rev) })
    const note = make(env)
    expect(diskNote(env.root, note.id).unseenRev).toBe(1)
    expect(summary(env)).toEqual([true])

    const seen = value(markNoteSeen(env, KEY, note.id, 1))
    expect([seen.rev, seen.updatedAt], 'the revision an agent holds stays valid').toEqual([note.rev, note.updatedAt])
    expect('unseenRev' in diskNote(env.root, note.id)).toBe(false)
    expect(summary(env)).toEqual([false])
    expect(changes).toEqual([1, 1])
    value(markNoteSeen(env, KEY, note.id, 1))
    expect(changes, 'nothing left to clear, nothing written').toEqual([1, 1])

    value(updateNote(env, KEY, note.id, 1, { title: 'changed' }))
    expect(diskNote(env.root, note.id).unseenRev).toBe(2)
    value(markNoteSeen(env, KEY, note.id, 1))
    expect(summary(env), 'the operator was shown the revision before the update').toEqual([true])
    value(markNoteSeen(env, KEY, note.id, 2))
    expect(summary(env)).toEqual([false])
  })

  test('the writes of the operator neither raise nor drop the mark', () => {
    const env = makeEnv()
    const note = make(env)
    value(setStepDone(env, KEY, note.id, 1, 0, true))
    value(addComment(env, KEY, note.id, 2, 'noted'))
    expect(diskNote(env.root, note.id).unseenRev).toBe(1)
    value(markNoteSeen(env, KEY, note.id, 3))
    value(setStepDone(env, KEY, note.id, 3, 0, false))
    value(addComment(env, KEY, note.id, 4, 'again'))
    expect(summary(env)).toEqual([false])
  })

  test('a closed note can still be marked as seen', () => {
    const env = makeEnv()
    const note = make(env)
    value(closeNote(env, KEY, note.id, 1))
    value(markNoteSeen(env, KEY, note.id, 2))
    expect(summary(env)).toEqual([false])
  })

  test('a note stored without the mark is seen, and one stored with a mark that is no revision is unreadable', () => {
    const env = makeEnv()
    const note = make(env)
    const file = filesOf(env.root, note.id)[0]!
    const { unseenRev: _unseenRev, ...older } = diskNote(env.root, note.id)
    writeFileSync(file, JSON.stringify(older))
    expect(summary(env)).toEqual([false])
    writeFileSync(file, JSON.stringify({ ...older, unseenRev: 0 }))
    expect(readNote(env, KEY, note.id)).toEqual({ ok: false, reason: 'unreadable' })
    writeFileSync(file, JSON.stringify({ ...older, unseenRev: older.rev }))
    expect(summary(env), 'what an agent write leaves').toEqual([true])
    writeFileSync(file, JSON.stringify({ ...older, unseenRev: older.rev + 1 }))
    expect(readNote(env, KEY, note.id), 'a mark no read of this revision could clear').toEqual({ ok: false, reason: 'unreadable' })
  })
})

describe('terminal control characters', () => {
  const fromCode = (code: number) => `a${String.fromCharCode(code)}b`

  test('C0 controls, DEL and every C1 control (a CSI included) are refused in any text, whatever the position', () => {
    const env = makeEnv()
    const note = make(env)
    for (const code of [0x00, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x8d, 0x9b, 0x9f]) {
      const text = fromCode(code)
      const label = `U+${code.toString(16).padStart(4, '0')}`
      expect(createNote(env, KEY, input({ steps: [{ ...STEP, command: text }] })), `command ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(createNote(env, KEY, input({ title: text })), `title ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
      expect(addComment(env, KEY, note.id, 1, text), `comment ${label}`).toMatchObject({ ok: false, reason: 'invalid' })
    }
    expect(readdirSync(env.root).length, 'only the one seeded note was ever written').toBe(1)
  })

  test('tab, LF, CR and the characters next to the controls (NBSP, U+00A0) are accepted', () => {
    const env = makeEnv()
    const text = `a\tb\nc\rd${String.fromCharCode(0xa0)}e${String.fromCharCode(0x7e)}`
    const note = value(createNote(env, KEY, input({ steps: [{ ...STEP, command: text }] })))
    expect(note.steps[0]!.command).toBe(text)
  })

  test('a stored note holding a C1 control is unreadable', () => {
    const env = makeEnv()
    const note = make(env)
    const stored = diskNote(env.root, note.id)
    writeFileSync(filesOf(env.root, note.id)[0]!, JSON.stringify({ ...stored, steps: [{ ...stored.steps[0]!, command: fromCode(0x9b) }] }))
    expect(readNote(env, KEY, note.id)).toEqual({ ok: false, reason: 'unreadable' })
  })
})

describe('a revision that cannot be incremented', () => {
  const operations: Array<[string, (env: NotesEnv, note: Note) => NoteResult<Note>]> = [
    ['update', (env, n) => updateNote(env, KEY, n.id, n.rev, { title: 'edited' })],
    ['close', (env, n) => closeNote(env, KEY, n.id, n.rev)],
    ['step', (env, n) => setStepDone(env, KEY, n.id, n.rev, 0, true)],
    ['comment', (env, n) => addComment(env, KEY, n.id, n.rev, 'seen')]
  ]
  for (const [name, run] of operations) {
    test(`${name} on a note at the largest safe revision is refused, writes nothing and leaves the note readable`, () => {
      const env = makeEnv()
      const note = make(env)
      const file = filesOf(env.root, note.id)[0]!
      writeFileSync(file, JSON.stringify({ ...note, rev: Number.MAX_SAFE_INTEGER }))
      const before = readFileSync(file)
      expect(run(env, { ...note, rev: Number.MAX_SAFE_INTEGER })).toMatchObject({ ok: false, reason: 'invalid' })
      expect(readFileSync(file).equals(before), 'the file is byte for byte unchanged').toBe(true)
      expect(value(readNote(env, KEY, note.id)).rev).toBe(Number.MAX_SAFE_INTEGER)
    })
  }

  test('the revision just below the largest safe one still takes an update', () => {
    const env = makeEnv()
    const note = make(env)
    writeFileSync(filesOf(env.root, note.id)[0]!, JSON.stringify({ ...note, rev: Number.MAX_SAFE_INTEGER - 1 }))
    expect(value(updateNote(env, KEY, note.id, Number.MAX_SAFE_INTEGER - 1, { title: 'last' })).rev).toBe(Number.MAX_SAFE_INTEGER)
  })
})

describe('the list filter', () => {
  test('is exactly {} or {status: open|closed}, and refuses any other shape without listing', () => {
    const env = makeEnv()
    const open = make(env, KEY, { title: 'open one' })
    const closed = make(env, KEY, { title: 'closed one' })
    value(closeNote(env, KEY, closed.id, 1))
    expect(value(listNotes(env, KEY)).length).toBe(2)
    expect(value(listNotes(env, KEY, {})).length).toBe(2)
    expect(value(listNotes(env, KEY, { status: 'open' })).map((n) => n.id)).toEqual([open.id])
    expect(value(listNotes(env, KEY, { status: 'closed' })).map((n) => n.id)).toEqual([closed.id])
  })

  test('a filter with an unknown key or an unknown status is refused', () => {
    const env = makeEnv()
    make(env)
    for (const filter of [{ status: 'bogus', extra: true }, { extra: true }, { status: 'bogus' }, { status: 'open', extra: 1 }]) {
      expect(listNotes(env, KEY, filter), JSON.stringify(filter)).toMatchObject({ ok: false, reason: 'invalid' })
    }
  })

  test('a filter that is not a plain object, or whose status is not a string, is refused', () => {
    const env = makeEnv()
    make(env)
    for (const filter of [null, [], 'open', 7, { status: undefined }, { status: null }, { status: ['open'] }, { status: 'OPEN' }]) {
      expect(listNotes(env, KEY, filter), String(JSON.stringify(filter))).toMatchObject({ ok: false, reason: 'invalid' })
    }
  })
})

describe('the journal of a failing note store (a paired phone reads it)', () => {
  function sinks(dir: string): { journal: string[]; logText: () => string } {
    initDeckLog(join(dir, 'logs'))
    const journal: string[] = []
    onDeckError((_scope, text) => journal.push(text))
    return { journal, logText: () => readFileSync(join(dir, 'logs', 'main.log'), 'utf-8') }
  }

  const busyOperations: Array<[string, (env: NotesEnv, note: Note) => unknown]> = [
    ['create', (env) => createNote(env, KEY, input())],
    ['update', (env, n) => updateNote(env, KEY, n.id, 1, { title: 'x' })],
    ['close', (env, n) => closeNote(env, KEY, n.id, 1)],
    ['step', (env, n) => setStepDone(env, KEY, n.id, 1, 0, true)],
    ['comment', (env, n) => addComment(env, KEY, n.id, 1, 'seen')]
  ]
  for (const [name, run] of busyOperations) {
    test(`${name} on a lock that stays busy reports no root, id or project key to the journal and keeps them to the log file`, () => {
      let busy = false
      const open: LockOpener = () => ({
        exec(sql: string) {
          if (busy && sql === 'BEGIN IMMEDIATE') throw Object.assign(new Error('database is locked'), { errcode: 5 })
        },
        close() {}
      })
      const env = makeEnv({ open })
      const note = make(env)
      const { journal, logText } = sinks(env.root)
      busy = true
      let thrown = ''
      try {
        run(env, note)
      } catch (e) {
        thrown = e instanceof FileLockError ? e.message : `unexpected ${String(e)}`
      } finally {
        onDeckError(() => {})
      }
      expect(journal.length).toBeGreaterThan(0)
      for (const text of journal) {
        for (const secret of [env.root, note.id, KEY]) expect(text, `journal: ${text}`).not.toContain(secret)
      }
      expect(thrown, 'the thrown error names no file either').not.toContain(env.root)
      expect(logText(), 'the detail with the path is in the log file').toContain(env.root)
    })
  }

  test('a temp file that cannot be removed after a failed write is reported without its path', () => {
    const env = makeEnv()
    const note = make(env)
    const { journal, logText } = sinks(env.root)
    const rename = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EPERM: rename refused')
    })
    const remove = spyOn(fs, 'rmSync').mockImplementation(() => {
      throw new Error('EBUSY: cleanup refused')
    })
    try {
      expect(() => updateNote(env, KEY, note.id, 1, { title: 'x' })).toThrow()
    } finally {
      rename.mockRestore()
      remove.mockRestore()
      onDeckError(() => {})
    }
    expect(journal).toEqual(['left a temp file behind, detail in the Deck log file'])
    expect(logText()).toContain('left the temp file')
    expect(logText()).toContain(note.id)
  })
})
