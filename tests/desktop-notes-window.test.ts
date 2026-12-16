import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NOTES_WINDOW_CHANNELS, NOTES_WINDOW_ERROR_MAX_BYTES } from '../desktop/src/shared/notes-window.ts'
import type { NotesWindowPresentation, NotesWindowState } from '../desktop/src/shared/notes-window.ts'
import { onDeckError } from '../desktop/src/main/log.ts'
import { notesWindowBridge } from '../desktop/src/preload/notes-bridge.ts'
import {
  assertOpened,
  createNotesNativeAdapter,
  createNotesWindowController,
  noteIdOf,
  notesPresentation,
  notesWindowAssets,
  type NotesWindowBrowserWindow,
  type NotesWindowIpcEvent,
  type NotesWindowIpcHandler,
  type NotesWindowNativeConstructionOptions,
  type NotesWindowSession
} from '../desktop/src/main/notes-window.ts'
import { allowedProjects, createDeckNotes, createNotesWindowService, projectLabels, type NotesWindowService } from '../desktop/src/main/notes-window-service.ts'
import { closeNote, createNote, setStepDone, updateNote, type Note, type NoteResult, type NotesEnv } from '../desktop/src/main/notes-store.ts'
import { computeDeckProjectKey } from '../desktop/src/main/roadmap-service.ts'

const KEY = 'github.com/acme/app'
const OTHER = 'github.com/acme/other'
const STEP = { gesture: 'Run the installer', expected: 'It prints "done"', command: 'installer --check' }
const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

const dirs: string[] = []
const reports: Array<{ scope: string; text: string }> = []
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kory-notes-window-'))
  dirs.push(dir)
  return dir
}

function value<T>(result: NoteResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.reason}`)
  return result.value
}

function makeEnv(extra: Partial<NotesEnv> = {}): NotesEnv {
  let clock = 1_000
  let seq = 0
  return { root: tempDir(), now: () => clock++, newId: () => uuid(++seq), ...extra }
}

function make(env: NotesEnv, key = KEY, over: Record<string, unknown> = {}): Note {
  return value(createNote(env, key, { title: 'Device campaign', steps: [STEP], ...over }))
}

const inProjects = (...keys: string[]) => (): Array<{ key: string; dir: string }> =>
  keys.map((key) => ({ key, dir: `/work/${key.split('/').pop()}` }))

describe('the notes service', () => {
  test('lists open notes first, then the newest, and cuts the list', () => {
    const env = makeEnv()
    const older = make(env, KEY, { title: 'older' })
    const closed = make(env, KEY, { title: 'closed' })
    value(closeNote(env, KEY, closed.id, 1))
    const newer = make(env, OTHER, { title: 'newer', card: '2197cc28', addressee: 'peer-4' })
    const service = createNotesWindowService({ env, projects: inProjects(KEY, OTHER) })
    const listed = service.list()
    expect(listed.map((n) => n.title)).toEqual(['newer', 'older', 'closed'])
    expect(listed[0]).toMatchObject({ id: newer.id, project: 'other', cardId: '2197cc28', addressee: 'peer-4', steps: 1, stepsDone: 0, status: 'open' })
    expect(listed[1]!.id).toBe(older.id)
    expect(createNotesWindowService({ env, projects: inProjects(KEY, OTHER), listMax: 2 }).list().map((n) => n.title)).toEqual(['newer', 'older'])
  })

  test('counts the open notes of every allowed project past the cut of the list, unseen only through an open one', () => {
    const env = makeEnv()
    const mine = make(env, KEY, { title: 'mine' })
    const theirs = make(env, OTHER, { title: 'theirs' })
    const closed = make(env, KEY, { title: 'closed' })
    value(closeNote(env, KEY, closed.id, 1))
    const service = createNotesWindowService({ env, projects: inProjects(KEY, OTHER), listMax: 1 })
    expect(service.badge()).toEqual({ open: 2, unseen: true })
    service.markSeen(mine.id, 1)
    expect(service.badge(), 'the other project still holds one').toEqual({ open: 2, unseen: true })
    expect(
      createNotesWindowService({ env, projects: inProjects(KEY, OTHER) }).list().map((n) => [n.title, n.unseen]),
      'a closed note is never marked'
    ).toEqual([['theirs', true], ['mine', false], ['closed', false]])
    service.markSeen(theirs.id, 1)
    expect(service.badge(), 'a closed note never seen does not count').toEqual({ open: 2, unseen: false })
    expect(createNotesWindowService({ env, projects: inProjects(KEY) }).badge()).toEqual({ open: 1, unseen: false })
  })

  test('reads a note by id in the allowed projects only', () => {
    const env = makeEnv()
    const mine = make(env, KEY)
    const theirs = make(env, OTHER)
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    expect(service.read(mine.id)).toMatchObject({ ok: true, note: { id: mine.id, project: 'app', rev: 1 } })
    expect(service.read(theirs.id), 'a project the Deck does not allow').toEqual({ ok: false, reason: 'not-found' })
    expect(service.list().map((n) => n.id)).toEqual([mine.id])
    expect(createNotesWindowService({ env, projects: inProjects(OTHER, KEY) }).read(theirs.id)).toMatchObject({ ok: true, note: { project: 'other' } })
    expect(createNotesWindowService({ env, projects: inProjects(KEY, OTHER) }).read(theirs.id), 'found in the second allowed project').toMatchObject({ ok: true })
    expect(service.read('../../etc/passwd')).toMatchObject({ ok: false, reason: 'invalid' })
  })

  test('the allowed projects are asked at every call', () => {
    const env = makeEnv()
    const note = make(env, OTHER)
    let allowed = [KEY]
    const service = createNotesWindowService({ env, projects: () => inProjects(...allowed)() })
    expect(service.read(note.id)).toEqual({ ok: false, reason: 'not-found' })
    allowed = [KEY, OTHER]
    expect(service.read(note.id)).toMatchObject({ ok: true })
    allowed = [KEY]
    expect(service.read(note.id)).toEqual({ ok: false, reason: 'not-found' })
  })

  test('ticks a step and adds a comment on the expected revision, and returns the store refusal otherwise', () => {
    const env = makeEnv()
    const note = make(env)
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    const ticked = service.setStepDone({ id: note.id, rev: 1, index: 0, done: true })
    expect(ticked).toMatchObject({ ok: true, note: { rev: 2, project: 'app', steps: [{ done: true }] } })
    expect(service.addComment({ id: note.id, rev: 2, text: 'step 1 prints a warning' })).toMatchObject({ ok: true, note: { rev: 3, comments: [{ text: 'step 1 prints a warning' }] } })
    expect(service.setStepDone({ id: note.id, rev: 1, index: 0, done: false })).toEqual({ ok: false, reason: 'stale', rev: 3 })
    expect(service.setStepDone({ id: note.id, rev: 3, index: 5, done: true })).toMatchObject({ ok: false, reason: 'invalid' })
    expect(service.addComment({ id: note.id, rev: 3, text: '' })).toMatchObject({ ok: false, reason: 'invalid' })
    expect(service.addComment({ id: uuid(99), rev: 1, text: 'x' })).toEqual({ ok: false, reason: 'not-found' })
    value(closeNote(env, KEY, note.id, 3))
    expect(service.setStepDone({ id: note.id, rev: 4, index: 0, done: false })).toEqual({ ok: false, reason: 'closed' })
  })

  test('a write is refused for a note of a project the Deck does not allow, and the file is left as it was', () => {
    const env = makeEnv()
    const theirs = make(env, OTHER)
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    expect(service.setStepDone({ id: theirs.id, rev: 1, index: 0, done: true })).toEqual({ ok: false, reason: 'not-found' })
    expect(service.addComment({ id: theirs.id, rev: 1, text: 'x' })).toEqual({ ok: false, reason: 'not-found' })
    expect(createNotesWindowService({ env, projects: inProjects(OTHER) }).read(theirs.id)).toMatchObject({ ok: true, note: { rev: 1 } })
  })

  test('answers the command of a step and the card of a note from the stored note, and nothing otherwise', () => {
    const env = makeEnv()
    const note = make(env, KEY, { card: '2197cc28', steps: [STEP, { gesture: 'Look', expected: 'A window' }] })
    const other = make(env, OTHER, { card: 'abcdef12' })
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    expect(service.commandOf({ id: note.id, index: 0 })).toBe('installer --check')
    expect(service.commandOf({ id: note.id, index: 1 }), 'a step without a command').toBeNull()
    expect(service.commandOf({ id: note.id, index: 2 })).toBeNull()
    expect(service.commandOf({ id: note.id, index: -1 })).toBeNull()
    expect(service.commandOf({ id: other.id, index: 0 })).toBeNull()
    expect(service.cardIdOf({ id: note.id })).toBe('2197cc28')
    expect(service.cardIdOf({ id: other.id })).toBeNull()
    expect(service.cardIdOf({ id: uuid(77) })).toBeNull()
  })

  test('lists the notes of a card over every allowed project, open first then the newest, as card rows', () => {
    const env = makeEnv()
    const older = make(env, KEY, { title: 'older', card: '2197cc28', steps: [STEP, { gesture: 'Look', expected: 'A window' }] })
    value(setStepDone(env, KEY, older.id, 1, 0, true))
    const closed = make(env, KEY, { title: 'closed', card: '2197cc28' })
    value(closeNote(env, KEY, closed.id, 1))
    const newer = make(env, OTHER, { title: 'newer', card: '2197cc28' })
    make(env, KEY, { title: 'another card', card: 'abcdef12' })
    make(env, KEY, { title: 'no card' })
    const service = createNotesWindowService({ env, projects: inProjects(KEY, OTHER) })
    const rows = service.listForCard('2197cc28')
    expect(rows.map((r) => r.title)).toEqual(['newer', 'older', 'closed'])
    expect(rows[1]).toEqual({ id: older.id, title: 'older', status: 'open', steps: 2, stepsDone: 1 })
    expect(rows[0]!.id).toBe(newer.id)
    expect(service.listForCard('00000000')).toEqual([])
    expect(createNotesWindowService({ env, projects: inProjects(KEY) }).listForCard('2197cc28').map((r) => r.title), 'a project the Deck does not allow').toEqual(['older', 'closed'])
  })

  test('cuts the notes of a card at twenty, after the open ones are put first', () => {
    const env = makeEnv()
    const closed = make(env, KEY, { title: 'closed but newest', card: '2197cc28' })
    for (let i = 0; i < 21; i++) make(env, KEY, { title: `open ${i}`, card: '2197cc28' })
    value(closeNote(env, KEY, closed.id, 1))
    const rows = createNotesWindowService({ env, projects: inProjects(KEY) }).listForCard('2197cc28')
    expect(rows).toHaveLength(20)
    expect(rows.every((r) => r.status === 'open')).toBe(true)
  })

  test('refuses a card id that is not 8 lowercase hex digits before reading anything', () => {
    const env = makeEnv()
    make(env, KEY, { card: '2197cc28' })
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    for (const bad of ['', '2197cc2', '2197cc289', '2197CC28', '../../etc', '2197cc28/..', 7, null, undefined, ['2197cc28']]) {
      expect(() => service.listForCard(bad as string), JSON.stringify(bad)).toThrow('8 lowercase hex')
    }
  })

  test('finds the note to focus and names its project as the window does, and nothing outside the allowed projects', () => {
    const env = makeEnv()
    const mine = make(env, KEY)
    const theirs = make(env, OTHER)
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    expect(service.focusOf(mine.id)).toEqual({ id: mine.id, project: 'app' })
    expect(service.focusOf(theirs.id), 'a project the Deck does not allow').toBeNull()
    expect(service.focusOf(uuid(77))).toBeNull()
    expect(service.focusOf('../../etc/passwd')).toBeNull()
    expect(createNotesWindowService({ env, projects: inProjects(KEY, OTHER) }).focusOf(theirs.id)).toEqual({ id: theirs.id, project: 'other' })
  })
})

describe('the projects the window may show', () => {
  const keyOf = (dir: string): string => `github.com/acme/${dir.split('/').pop()}`

  test('the Deck project comes first, then the live tiles, each project once', () => {
    const asked: string[] = []
    const projects = allowedProjects(
      {
        projectDir: '/work/app',
        tiles: [
          { cwd: '/work/other', status: 'running' },
          { cwd: '/work/app', status: 'running' },
          { cwd: '/work/app', status: 'starting' },
          { cwd: '/trees/app', status: 'running' }
        ]
      },
      (dir) => (asked.push(dir), keyOf(dir === '/trees/app' ? '/work/app' : dir))
    )
    expect(projects, 'a worktree of the project does not rename it').toEqual([
      { key: 'github.com/acme/app', dir: '/work/app' },
      { key: 'github.com/acme/other', dir: '/work/other' }
    ])
    expect(asked, 'a directory is resolved once however many tiles sit in it').toEqual(['/work/app', '/work/other', '/trees/app'])
  })

  test('an exited tile and an empty directory add nothing', () => {
    expect(
      allowedProjects(
        { projectDir: '/work/app', tiles: [{ cwd: '/work/gone', status: 'exited' }, { cwd: '', status: 'running' }] },
        keyOf
      )
    ).toEqual([{ key: 'github.com/acme/app', dir: '/work/app' }])
    expect(allowedProjects({ projectDir: '', tiles: [] }, keyOf)).toEqual([])
  })
})

describe('the name the window shows for a project', () => {
  const project = (key: string, dir: string) => ({ key, dir })

  test('is the folder name of the project, never its key', () => {
    const labels = projectLabels([project('github.com/acme/app', '/work/app'), project('local:fa85286325ed71e7', '/work/side/')])
    expect([...labels.values()]).toEqual(['app', 'side'])
  })

  test('two projects with one folder name each get their own suffix from their key, a unique name gets none', () => {
    const labels = projectLabels([
      project('github.com/acme/app', '/a/app'),
      project('github.com/other/app', '/b/app'),
      project('github.com/acme/lib', '/a/lib')
    ])
    const [first, second, third] = [...labels.values()]
    expect(first).toMatch(/^app \([0-9a-f]{6}\)$/)
    expect(second).toMatch(/^app \([0-9a-f]{6}\)$/)
    expect(first).not.toBe(second)
    expect(third).toBe('lib')
    expect(projectLabels([project('github.com/acme/app', '/a/app')]).get('github.com/acme/app'), 'alone, the name carries no suffix').toBe('app')
  })

  test('a project is named by its first directory, and an empty or hostile folder name never leaks a control character or an overlong label', () => {
    const labels = projectLabels([
      project('k1', '/work/app'),
      project('k1', '/trees/other-name'),
      project('k2', '/'),
      project('k3', `/work/${String.fromCharCode(27)}[31mred${String.fromCharCode(10)}x`),
      project('k4', `/work/${'n'.repeat(200)}`)
    ])
    expect(labels.get('k1')).toBe('app')
    expect(labels.get('k2'), 'a drive root has no folder name: the key stands in').toBe('k2')
    expect(labels.get('k3')).toBe('?[31mred?x')
    expect(labels.get('k4')).toBe('n'.repeat(60))
  })

  test('is what the list and a read show, while the key alone finds the note', () => {
    const env = makeEnv()
    const mine = make(env, KEY, { title: 'mine' })
    const namesake = make(env, OTHER, { title: 'namesake' })
    const service = createNotesWindowService({
      env,
      projects: () => [
        { key: KEY, dir: '/a/app' },
        { key: OTHER, dir: '/b/app' }
      ]
    })
    const listed = service.list()
    expect(listed.map((n) => n.project)).toEqual(expect.arrayContaining([expect.stringMatching(/^app \(/)]))
    expect(new Set(listed.map((n) => n.project)).size, 'two projects, two labels').toBe(2)
    for (const note of [mine, namesake]) {
      const read = service.read(note.id)
      expect(read).toMatchObject({ ok: true, note: { id: note.id } })
      expect((read as { note: { project: string } }).note.project).toBe(listed.find((n) => n.id === note.id)!.project)
    }
    expect(listed.every((n) => n.project !== KEY && n.project !== OTHER)).toBe(true)
  })
})

describe('the Deck notes factory', () => {
  test('keeps notes under the config folder of userData and fires one hook for the agent route and the window alike', () => {
    const userData = tempDir()
    const changes: Array<{ id: string; rev: number }> = []
    const { actions, service } = createDeckNotes(userData, {
      projects: inProjects(computeDeckProjectKey(userData)),
      onChange: (c) => changes.push({ id: c.id, rev: c.rev })
    })
    const created = actions.run(userData, { op: 'create', title: 'T', steps: [{ gesture: 'g', expected: 'e' }] })
    expect(created).toMatchObject({ outcome: 'done' })
    expect(readdirSync(userData)).toEqual(['config'])
    expect(readdirSync(join(userData, 'config', 'notes'))).toHaveLength(1)
    const id = (created as { value: { id: string } }).value.id
    service.addComment({ id, rev: 1, text: 'from the window' })
    expect(changes).toEqual([
      { id, rev: 1 },
      { id, rev: 2 }
    ])
  })

  test('derives a project key once per directory for the badge, and afresh for the window', () => {
    const asked: string[] = []
    const dirsOfTiles = ['/work/app', '/work/other']
    const { actions, service } = createDeckNotes(
      tempDir(),
      { projects: (keyOf) => dirsOfTiles.map((dir) => ({ key: keyOf(dir), dir })) },
      (dir) => {
        asked.push(dir)
        return dir === '/work/app' ? KEY : OTHER
      }
    )
    for (const cwd of ['/work/app', '/work/other', '/work/other']) {
      actions.run(cwd, { op: 'create', title: 'T', steps: [{ gesture: 'g', expected: 'e' }] })
    }
    asked.length = 0
    expect(service.badge()).toEqual({ open: 3, unseen: true })
    expect(service.badge().open).toBe(3)
    expect(asked).toEqual(dirsOfTiles)
    service.list()
    service.list()
    expect(asked.slice(2), 'the window asks again every time').toEqual([...dirsOfTiles, ...dirsOfTiles])
  })
})

class FakeContents {
  mainFrame = {}
  sent: Array<{ channel: string; payload: unknown }> = []
  failSend = false
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  openHandler: (() => { action: 'deny' }) | null = null
  send(channel: string, payload: unknown): void {
    if (this.failSend) throw new Error('Object has been destroyed')
    this.sent.push({ channel, payload })
  }
  setWindowOpenHandler(handler: () => { action: 'deny' }): void {
    this.openHandler = handler
  }
  on(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
  }
  emit(event: string, ...args: unknown[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...args)
  }
}

class FakeWindow implements NotesWindowBrowserWindow {
  webContents = new FakeContents()
  calls: string[] = []
  minimized = false
  focused = false
  destroyed = false
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  loaded: string[] = []
  loadFails = false
  menus: null[] = []
  setMenu(menu: null): void {
    this.menus.push(menu)
  }
  on(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
  }
  emit(event: string, ...args: unknown[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...args)
  }
  show(): void {
    this.calls.push('show')
  }
  focus(): void {
    this.calls.push('focus')
  }
  restore(): void {
    this.calls.push('restore')
    this.minimized = false
  }
  isMinimized(): boolean {
    return this.minimized
  }
  isFocused(): boolean {
    return this.focused
  }
  destroy(): void {
    this.calls.push('destroy')
    this.destroyed = true
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  async loadFile(file: string): Promise<void> {
    this.loaded.push(file)
    if (this.loadFails) throw new Error('ERR_FILE_NOT_FOUND C:\\secret\\path')
  }
}

class FakeSession implements NotesWindowSession {
  requestHandler: ((w: unknown, p: string, cb: (allowed: boolean) => void, d: unknown) => void) | null = null
  checkHandler: ((w: unknown, p: string, o: string, d: unknown) => boolean) | null = null
  downloads: Array<(event: unknown) => void> = []
  cleared: string[] = []
  clearFails = false
  setPermissionRequestHandler(handler: NonNullable<FakeSession['requestHandler']>): void {
    this.requestHandler = handler
  }
  setPermissionCheckHandler(handler: NonNullable<FakeSession['checkHandler']>): void {
    this.checkHandler = handler
  }
  on(_event: 'will-download', listener: (event: unknown) => void): void {
    this.downloads.push(listener)
  }
  async clearStorageData(): Promise<void> {
    this.cleared.push('storage')
    if (this.clearFails) throw new Error('EBUSY C:\\secret\\partition')
  }
  async clearCache(): Promise<void> {
    this.cleared.push('cache')
  }
}

class FakeIpc {
  handlers = new Map<string, NotesWindowIpcHandler>()
  removed: string[] = []
  handle(channel: string, handler: NotesWindowIpcHandler): void {
    if (this.handlers.has(channel)) throw new Error(`handler twice on ${channel}`)
    this.handlers.set(channel, handler)
  }
  removeHandler(channel: string): void {
    this.removed.push(channel)
    this.handlers.delete(channel)
  }
  call(channel: string, event: NotesWindowIpcEvent, ...args: unknown[]): unknown {
    const handler = this.handlers.get(channel)
    if (!handler) throw new Error(`no handler on ${channel}`)
    return handler(event, ...args)
  }
}

const PRESENTATION: NotesWindowPresentation = { lang: 'en', text: { 'notes.title': 'Notes' } }

function harness(service: NotesWindowService, extra: { clipboard?: { writeText(text: string): void }; now?: () => number } = {}) {
  const ipc = new FakeIpc()
  const windows: FakeWindow[] = []
  const closers: Array<() => void> = []
  const written: string[] = []
  const traces: string[] = []
  const details: string[] = []
  let failCreate = false
  const controller = createNotesWindowController({
    ipc,
    native: {
      create(onClosed) {
        if (failCreate) return null
        const window = new FakeWindow()
        windows.push(window)
        closers.push(onClosed)
        return window
      }
    },
    service,
    presentation: () => PRESENTATION,
    clipboard: extra.clipboard ?? { writeText: (text) => void written.push(text) },
    reportError: (scope, message) => void traces.push(`${scope}: ${message}`),
    logDetail: (scope, message, error) => void details.push(`${scope}: ${message}${error === undefined ? '' : ` | ${String(error)}`}`),
    now: extra.now
  })
  const eventOf = (window: FakeWindow, over: Partial<NotesWindowIpcEvent> = {}): NotesWindowIpcEvent => ({
    sender: window.webContents,
    senderFrame: window.webContents.mainFrame,
    ...over
  })
  return { ipc, windows, closers, written, traces, details, controller, eventOf, failCreate: (v: boolean) => (failCreate = v) }
}

function stubService(): { service: NotesWindowService; calls: string[] } {
  const calls: string[] = []
  const service: NotesWindowService = {
    list: () => (calls.push('list'), []),
    read: () => (calls.push('read'), { ok: false, reason: 'not-found' }),
    setStepDone: () => (calls.push('setStepDone'), { ok: false, reason: 'not-found' }),
    addComment: () => (calls.push('addComment'), { ok: false, reason: 'not-found' }),
    commandOf: () => (calls.push('commandOf'), 'cmd'),
    cardIdOf: () => (calls.push('cardIdOf'), '2197cc28'),
    focusOf: () => (calls.push('focusOf'), null),
    listForCard: () => (calls.push('listForCard'), []),
    badge: () => (calls.push('badge'), { open: 0, unseen: false }),
    markSeen: () => void calls.push('markSeen')
  }
  return { service, calls }
}

/** The channels main sends to the window: no handler answers them. */
const PUSHED: string[] = [NOTES_WINDOW_CHANNELS.changed, NOTES_WINDOW_CHANNELS.focus]

describe('the window controller', () => {
  test('opens one window, raises it while it lives, restores it from the taskbar and opens another once it is gone', () => {
    const { windows, closers, controller } = harness(stubService().service)
    expect(controller.open()).toBe('opened')
    expect(windows).toHaveLength(1)
    expect(controller.open()).toBe('raised')
    expect(windows).toHaveLength(1)
    expect(windows[0]!.calls).toEqual(['show', 'focus'])
    windows[0]!.minimized = true
    expect(controller.open()).toBe('raised')
    expect(windows[0]!.calls.slice(2)).toEqual(['restore', 'show', 'focus'])
    windows[0]!.destroyed = true
    expect(controller.open(), 'destroyed behind our back').toBe('opened')
    expect(windows).toHaveLength(2)
    closers[1]!()
    expect(controller.open(), 'closed by the operator').toBe('opened')
    expect(windows).toHaveLength(3)
  })

  test('a window that cannot be created is a failure, not an open window', () => {
    const { controller, failCreate, windows } = harness(stubService().service)
    failCreate(true)
    expect(controller.open()).toBe('failed')
    failCreate(false)
    expect(controller.open()).toBe('opened')
    expect(windows).toHaveLength(1)
  })

  test('registers each channel once and removes them with the window on dispose', () => {
    const { ipc, windows, controller } = harness(stubService().service)
    const channels = Object.values(NOTES_WINDOW_CHANNELS).filter((c) => !PUSHED.includes(c))
    expect([...ipc.handlers.keys()].sort()).toEqual([...channels].sort())
    controller.open()
    controller.dispose()
    expect(ipc.removed.sort()).toEqual([...channels].sort())
    expect(windows[0]!.destroyed).toBe(true)
  })

  test('closing keeps the handlers for a main window that comes back, and disposing removes them', () => {
    const { ipc, windows, controller, eventOf } = harness(stubService().service)
    controller.close()
    controller.open()
    const first = windows[0]!
    controller.close()
    expect(first.destroyed).toBe(true)
    expect(ipc.handlers.size).toBe(Object.values(NOTES_WINDOW_CHANNELS).length - PUSHED.length)
    expect(() => ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(first))).toThrow('not the live window')
    expect(controller.open()).toBe('opened')
    expect(windows).toHaveLength(2)
    expect(ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(windows[1]!))).toMatchObject({ presentation: PRESENTATION })
    controller.dispose()
    expect(ipc.handlers.size).toBe(0)
    expect(windows[1]!.destroyed).toBe(true)
  })

  test('answers only the live window, on its own main frame', () => {
    const { service, calls } = stubService()
    const { ipc, windows, controller, eventOf, traces } = harness(service)
    const stranger = new FakeWindow()
    expect(() => ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(stranger)), 'no window open').toThrow('not the live window')
    controller.open()
    const live = windows[0]!
    expect(() => ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(stranger))).toThrow('not the live window')
    expect(() => ipc.call(NOTES_WINDOW_CHANNELS.readNote, eventOf(live, { senderFrame: {} }), { id: uuid(1) }), 'a sub frame').toThrow('not the live window')
    expect(() => ipc.call(NOTES_WINDOW_CHANNELS.copyCommand, eventOf(stranger), { id: uuid(1), index: 0 })).toThrow()
    live.destroyed = true
    expect(() => ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(live)), 'a destroyed window').toThrow()
    expect(calls, 'nothing reached the service').toEqual([])
    expect(traces.every((t) => t === 'notes-window: Notes window sender was rejected')).toBe(true)
  })

  test('every channel refuses a foreign sender and a sub frame before reaching the service, the clipboard or the log', () => {
    const { service, calls } = stubService()
    const { ipc, windows, controller, eventOf, traces, details, written } = harness(service)
    controller.open()
    const live = windows[0]!
    const id = uuid(1)
    const intents: Record<string, unknown[]> = {
      [NOTES_WINDOW_CHANNELS.getState]: [],
      [NOTES_WINDOW_CHANNELS.readNote]: [{ id }],
      [NOTES_WINDOW_CHANNELS.setStepDone]: [{ id, rev: 1, index: 0, done: true }],
      [NOTES_WINDOW_CHANNELS.addComment]: [{ id, rev: 1, text: 'x' }],
      [NOTES_WINDOW_CHANNELS.copyCommand]: [{ id, index: 0 }],
      [NOTES_WINDOW_CHANNELS.copyCardId]: [{ id }],
      [NOTES_WINDOW_CHANNELS.reportError]: ['renderer says hello']
    }
    expect(Object.keys(intents).sort(), 'every registered handler is probed').toEqual([...ipc.handlers.keys()].sort())
    const senders: Array<[string, NotesWindowIpcEvent]> = [
      ['a foreign webContents', eventOf(new FakeWindow())],
      ['a sub frame of the live window', eventOf(live, { senderFrame: {} })]
    ]
    for (const [channel, args] of Object.entries(intents)) {
      for (const [who, event] of senders) {
        expect(() => ipc.call(channel, event, ...args), `${channel} from ${who}`).toThrow('not the live window')
      }
    }
    expect(calls, 'the service').toEqual([])
    expect(written, 'the clipboard').toEqual([])
    expect(details, 'the detail log').toEqual([])
    expect(traces.length).toBeGreaterThan(0)
    expect(traces.every((t) => t === 'notes-window: Notes window sender was rejected')).toBe(true)
    for (const [channel, args] of Object.entries(intents)) {
      expect(() => ipc.call(channel, eventOf(live), ...args), `${channel} from the live window`).not.toThrow()
    }
  })

  test('hands the window its state: the presentation and the list', () => {
    const env = makeEnv()
    make(env, KEY, { title: 'Campaign' })
    const { ipc, windows, controller, eventOf } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
    controller.open()
    const state = ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(windows[0]!)) as NotesWindowState
    expect(state.presentation).toEqual(PRESENTATION)
    expect(state.notes.map((n) => n.title)).toEqual(['Campaign'])
    expect(ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(windows[0]!), 'extra')).toEqual({ ok: false, reason: 'rejected' })
  })

  test('answers a malformed intent as rejected without touching the service', () => {
    const { service, calls } = stubService()
    const { ipc, windows, controller, eventOf } = harness(service)
    controller.open()
    const event = eventOf(windows[0]!)
    const id = uuid(1)
    const bad: Array<[string, unknown[]]> = [
      [NOTES_WINDOW_CHANNELS.readNote, []],
      [NOTES_WINDOW_CHANNELS.readNote, [{ id: 7 }]],
      [NOTES_WINDOW_CHANNELS.readNote, [{ id, project: 'github.com/evil/repo' }]],
      [NOTES_WINDOW_CHANNELS.readNote, [[id]]],
      [NOTES_WINDOW_CHANNELS.readNote, [{ id }, { id }]],
      [NOTES_WINDOW_CHANNELS.setStepDone, [{ id, rev: 1, index: 0 }]],
      [NOTES_WINDOW_CHANNELS.setStepDone, [{ id, rev: '1', index: 0, done: true }]],
      [NOTES_WINDOW_CHANNELS.setStepDone, [{ id, rev: 1, index: 0, done: 1 }]],
      [NOTES_WINDOW_CHANNELS.addComment, [{ id, rev: 1 }]],
      [NOTES_WINDOW_CHANNELS.addComment, [{ id, rev: 1, text: 'x', project: 'p' }]],
      [NOTES_WINDOW_CHANNELS.copyCommand, [{ id, index: 0, text: 'rm -rf /' }]],
      [NOTES_WINDOW_CHANNELS.copyCommand, [{ id, index: '0' }]],
      [NOTES_WINDOW_CHANNELS.copyCardId, [{ id, text: 'x' }]],
      [NOTES_WINDOW_CHANNELS.copyCardId, [null]]
    ]
    const copies: string[] = [NOTES_WINDOW_CHANNELS.copyCommand, NOTES_WINDOW_CHANNELS.copyCardId]
    for (const [channel, args] of bad) {
      expect(ipc.call(channel, event, ...args), `${channel} ${JSON.stringify(args)}`).toEqual(
        copies.includes(channel) ? { copied: false } : { ok: false, reason: 'rejected' }
      )
    }
    expect(calls).toEqual([])
  })

  test('forwards a well formed intent to the service, ids only', () => {
    const env = makeEnv()
    const note = make(env)
    const { ipc, windows, controller, eventOf } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
    controller.open()
    const event = eventOf(windows[0]!)
    expect(ipc.call(NOTES_WINDOW_CHANNELS.readNote, event, { id: note.id })).toMatchObject({ ok: true, note: { id: note.id } })
    expect(ipc.call(NOTES_WINDOW_CHANNELS.setStepDone, event, { id: note.id, rev: 1, index: 0, done: true })).toMatchObject({ ok: true, note: { rev: 2 } })
    expect(ipc.call(NOTES_WINDOW_CHANNELS.addComment, event, { id: note.id, rev: 2, text: 'seen' })).toMatchObject({ ok: true, note: { rev: 3 } })
    expect(ipc.call(NOTES_WINDOW_CHANNELS.setStepDone, event, { id: note.id, rev: 1, index: 0, done: false })).toEqual({ ok: false, reason: 'stale', rev: 3 })
  })

  test('a read into the focused window marks the note seen, a re-read in the background does not', () => {
    const env = makeEnv()
    const note = make(env)
    const service = createNotesWindowService({ env, projects: inProjects(KEY) })
    const { ipc, windows, controller, eventOf } = harness(service)
    controller.open()
    const window = windows[0]!
    const event = eventOf(window)
    const read = (): unknown => ipc.call(NOTES_WINDOW_CHANNELS.readNote, event, { id: note.id })

    window.focused = true
    ipc.call(NOTES_WINDOW_CHANNELS.getState, event)
    expect(service.badge().unseen, 'opening the window shows no note').toBe(true)
    expect(read()).toMatchObject({ ok: true, note: { rev: 1 } })
    expect(service.badge().unseen).toBe(false)

    value(updateNote(env, KEY, note.id, 1, { title: 'changed' }))
    window.focused = false
    expect(read()).toMatchObject({ ok: true, note: { rev: 2 } })
    expect(service.badge().unseen, 'updated while the window was in the background').toBe(true)
    window.focused = true
    read()
    expect(service.badge().unseen).toBe(false)
  })

  test('a mark that fails leaves the read answered, and is reported without its cause', () => {
    const { service } = stubService()
    service.read = () => ({ ok: true, note: { id: uuid(1), rev: 1 } as never })
    service.markSeen = () => {
      throw new Error('EACCES C:\\secret\\note')
    }
    const { ipc, windows, controller, eventOf, traces, details } = harness(service)
    controller.open()
    windows[0]!.focused = true
    expect(ipc.call(NOTES_WINDOW_CHANNELS.readNote, eventOf(windows[0]!), { id: uuid(1) })).toMatchObject({ ok: true })
    expect(traces).toEqual(['notes-window: Notes window could not mark a note as seen, detail in the Deck log file'])
    expect(details.join('\n')).toContain('EACCES')
  })

  test('copies the stored command or card id from main, and never a text the window names', () => {
    const env = makeEnv()
    const note = make(env, KEY, { card: '2197cc28', steps: [STEP, { gesture: 'Look', expected: 'A window' }] })
    const { ipc, windows, controller, eventOf, written, traces } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
    controller.open()
    const event = eventOf(windows[0]!)
    expect(ipc.call(NOTES_WINDOW_CHANNELS.copyCommand, event, { id: note.id, index: 0 })).toEqual({ copied: true })
    expect(ipc.call(NOTES_WINDOW_CHANNELS.copyCardId, event, { id: note.id })).toEqual({ copied: true })
    expect(ipc.call(NOTES_WINDOW_CHANNELS.copyCommand, event, { id: note.id, index: 1 }), 'a step without command').toEqual({ copied: false })
    expect(ipc.call(NOTES_WINDOW_CHANNELS.copyCommand, event, { id: uuid(42), index: 0 }), 'an unknown note').toEqual({ copied: false })
    expect(written).toEqual(['installer --check', '2197cc28'])
    expect(traces).toEqual([])
  })

  test('a clipboard that throws is reported without the text, and nothing is claimed as copied', () => {
    const env = makeEnv()
    const note = make(env)
    const { ipc, windows, controller, eventOf, traces, details } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }), {
      clipboard: {
        writeText: () => {
          throw new Error('clipboard busy')
        }
      }
    })
    controller.open()
    expect(ipc.call(NOTES_WINDOW_CHANNELS.copyCommand, eventOf(windows[0]!), { id: note.id, index: 0 })).toEqual({ copied: false })
    expect(traces).toEqual(['notes-window: Notes window could not copy, detail in the Deck log file'])
    expect(details.join('\n')).toContain('clipboard busy')
    expect(traces.join('\n')).not.toContain('installer')
  })

  test('tells the open window which note changed, and nobody when none is open', () => {
    const { windows, controller, traces } = harness(stubService().service)
    controller.notifyChanged('early')
    controller.open()
    controller.notifyChanged(uuid(5))
    controller.notifyChanged(null)
    expect(windows[0]!.webContents.sent).toEqual([
      { channel: NOTES_WINDOW_CHANNELS.changed, payload: { id: uuid(5) } },
      { channel: NOTES_WINDOW_CHANNELS.changed, payload: { id: null } }
    ])
    windows[0]!.webContents.failSend = true
    controller.notifyChanged(null)
    expect(traces).toEqual(['notes-window: Notes window event could not be delivered, detail in the Deck log file'])
    windows[0]!.destroyed = true
    windows[0]!.webContents.failSend = false
    controller.notifyChanged(null)
    expect(windows[0]!.webContents.sent).toHaveLength(2)
  })

  describe('opening on a note', () => {
    const focusOfState = (ipc: FakeIpc, window: FakeWindow, eventOf: (w: FakeWindow) => NotesWindowIpcEvent) =>
      (ipc.call(NOTES_WINDOW_CHANNELS.getState, eventOf(window)) as NotesWindowState).focus
    const pushes = (window: FakeWindow) => window.webContents.sent.filter((s) => s.channel === NOTES_WINDOW_CHANNELS.focus)

    test('a new window gets the note and its project once, with its first state', () => {
      const env = makeEnv()
      const note = make(env, OTHER)
      const { ipc, windows, controller, eventOf, traces } = harness(createNotesWindowService({ env, projects: inProjects(KEY, OTHER) }))
      expect(controller.open(note.id)).toBe('opened')
      expect(focusOfState(ipc, windows[0]!, eventOf)).toEqual({ id: note.id, project: 'other' })
      expect(focusOfState(ipc, windows[0]!, eventOf), 'served once').toBeNull()
      expect(pushes(windows[0]!)).toEqual([])
      expect(traces).toEqual([])
    })

    test('a window that already served its state is pushed the note, and a later state does not bring it back', () => {
      const env = makeEnv()
      const note = make(env, OTHER)
      const { ipc, windows, controller, eventOf } = harness(createNotesWindowService({ env, projects: inProjects(KEY, OTHER) }))
      controller.open()
      expect(focusOfState(ipc, windows[0]!, eventOf)).toBeNull()
      expect(controller.open(note.id)).toBe('raised')
      expect(pushes(windows[0]!)).toEqual([{ channel: NOTES_WINDOW_CHANNELS.focus, payload: { id: note.id, project: 'other' } }])
      expect(windows[0]!.calls).toEqual(['show', 'focus'])
      expect(focusOfState(ipc, windows[0]!, eventOf), 'the operator may have moved on by the next refresh').toBeNull()
    })

    test('a window still loading keeps the note for its first state instead of being pushed one it may miss', () => {
      const env = makeEnv()
      const note = make(env, KEY)
      const { ipc, windows, controller, eventOf } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
      controller.open()
      expect(controller.open(note.id)).toBe('raised')
      expect(pushes(windows[0]!)).toEqual([])
      expect(focusOfState(ipc, windows[0]!, eventOf)).toEqual({ id: note.id, project: 'app' })
      expect(focusOfState(ipc, windows[0]!, eventOf)).toBeNull()
    })

    test('a window opened again after it closed does not inherit the note of the previous one', () => {
      const env = makeEnv()
      const note = make(env, KEY)
      const { ipc, windows, closers, controller, eventOf } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
      controller.open(note.id)
      closers[0]!()
      expect(controller.open()).toBe('opened')
      expect(focusOfState(ipc, windows[1]!, eventOf)).toBeNull()
    })

    test('a second window that is still loading keeps the note for its own first state, even though the first window served its state', () => {
      const env = makeEnv()
      const note = make(env, KEY)
      const { ipc, windows, closers, controller, eventOf } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
      controller.open()
      expect(focusOfState(ipc, windows[0]!, eventOf)).toBeNull()
      closers[0]!()
      expect(controller.open()).toBe('opened')
      expect(controller.open(note.id)).toBe('raised')
      expect(pushes(windows[1]!)).toEqual([])
      expect(focusOfState(ipc, windows[1]!, eventOf)).toEqual({ id: note.id, project: 'app' })
    })

    test('a window that cannot be created rejects the open call with a message that names nothing, and a window that opens or is raised does not', () => {
      const { controller, failCreate } = harness(stubService().service)
      failCreate(true)
      expect(() => assertOpened(controller.open())).toThrow('Notes window could not be opened')
      failCreate(false)
      expect(() => assertOpened(controller.open())).not.toThrow()
      expect(() => assertOpened(controller.open())).not.toThrow()
    })

    test('a note no allowed project holds opens the window without it and leaves one static trace', () => {
      const env = makeEnv()
      const theirs = make(env, OTHER)
      const { ipc, windows, controller, eventOf, traces } = harness(createNotesWindowService({ env, projects: inProjects(KEY) }))
      for (const id of [theirs.id, uuid(99), '../../etc/passwd']) {
        traces.length = 0
        expect(controller.open(id), id).toMatch(/opened|raised/)
        expect(traces, id).toEqual(['notes-window: Notes window could not find the note to show, it opened without it'])
      }
      expect(focusOfState(ipc, windows[0]!, eventOf)).toBeNull()
      expect(pushes(windows[0]!)).toEqual([])
    })

    test('no id means no lookup and no trace', () => {
      const { service, calls } = stubService()
      const { controller, traces } = harness(service)
      controller.open()
      controller.open(null)
      controller.open(undefined)
      expect(calls).toEqual([])
      expect(traces).toEqual([])
    })

    test('the id of notes:open is a non-empty string, anything else means just open', () => {
      expect(noteIdOf(uuid(1))).toBe(uuid(1))
      for (const bad of ['', undefined, null, 7, {}, [uuid(1)], true]) expect(noteIdOf(bad), JSON.stringify(bad)).toBeNull()
    })
  })

  test('keeps a renderer report to its bound, neutralised, and rate limited', () => {
    let clock = 0
    const { ipc, windows, controller, eventOf, traces, details } = harness(stubService().service, { now: () => clock })
    controller.open()
    const event = eventOf(windows[0]!)
    const hostile = `[fake] ${String.fromCharCode(27)}[31mred${String.fromCharCode(10)}2026 ERROR forged ` + 'é'.repeat(NOTES_WINDOW_ERROR_MAX_BYTES)
    ipc.call(NOTES_WINDOW_CHANNELS.reportError, event, hostile)
    expect(details[0]).toContain('\\x1b[31mred\\x0a2026 ERROR forged')
    expect(Buffer.byteLength(details[0]!.replace('notes-window: renderer: ', ''), 'utf8')).toBeLessThanOrEqual(NOTES_WINDOW_ERROR_MAX_BYTES)
    expect(traces).toEqual(['notes-window: Notes window reported an error, detail in the Deck log file'])
    for (let i = 0; i < 20; i++) ipc.call(NOTES_WINDOW_CHANNELS.reportError, event, `again ${i}`)
    expect(details).toHaveLength(5)
    clock += 10_000
    ipc.call(NOTES_WINDOW_CHANNELS.reportError, event, 'later')
    expect(details).toHaveLength(6)
    expect(ipc.call(NOTES_WINDOW_CHANNELS.reportError, event, 42)).toBeUndefined()
    expect(details).toHaveLength(6)
  })
})

const built = (adapter: { create(onClosed: () => void): unknown }, onClosed: () => void = () => {}): FakeWindow =>
  adapter.create(onClosed) as FakeWindow

describe('the native window', () => {
  function native() {
    const session = new FakeSession()
    const partitions: string[] = []
    const created: Array<{ options: NotesWindowNativeConstructionOptions; window: FakeWindow }> = []
    const traces: string[] = []
    const details: string[] = []
    const adapter = createNotesNativeAdapter({
      ...notesWindowAssets('C:/app/out/main'),
      createWindow: (options) => {
        const window = new FakeWindow()
        created.push({ options, window })
        return window
      },
      sessionFromPartition: (partition) => (partitions.push(partition), session),
      reportError: (scope, message) => void traces.push(`${scope}: ${message}`),
      logDetail: (scope, message, error) => void details.push(`${scope}: ${message}${error === undefined ? '' : ` | ${String(error)}`}`)
    })
    return { adapter, session, partitions, created, traces, details }
  }

  test('is a sandboxed window of its own: no parent, not modal, no node, an ephemeral partition, every permission refused', () => {
    const { adapter, session, partitions, created } = native()
    let closed = 0
    const window = built(adapter, () => closed++)
    expect(window).toBe(created[0]!.window)
    const { options } = created[0]!
    expect(partitions, 'the refusals are installed on the session of the window own partition').toEqual([options.webPreferences.partition])
    expect('parent' in options).toBe(false)
    expect('modal' in options).toBe(false)
    expect(options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false })
    expect(options.webPreferences.partition).toMatch(/^notes-window:[0-9a-f-]{36}$/)
    expect(options.webPreferences.preload.replaceAll('\\', '/')).toBe('C:/app/out/preload/notes.js')
    expect(window.loaded.map((f) => f.replaceAll('\\', '/'))).toEqual(['C:/app/out/renderer/notes.html'])
    let allowed = null as boolean | null
    session.requestHandler!(null, 'clipboard-read', (a) => (allowed = a), null)
    expect(allowed).toBe(false)
    expect(session.checkHandler!(null, 'media', 'file://', null)).toBe(false)
    let prevented = false
    session.downloads[0]!({ preventDefault: () => (prevented = true) })
    expect(prevented).toBe(true)
    expect(window.webContents.openHandler!()).toEqual({ action: 'deny' })
    expect(closed).toBe(0)
  })

  test('drops the application menu, whose entries and accelerators act on the Deck', () => {
    const { adapter } = native()
    expect(built(adapter).menus).toEqual([null])
  })

  test('drops the menu of the open window on demand, and leaves a gone window alone', () => {
    const { controller, windows } = harness(stubService().service)
    controller.dropMenu()
    controller.open()
    controller.dropMenu()
    expect(windows[0]!.menus).toEqual([null])
    windows[0]!.destroyed = true
    controller.dropMenu()
    expect(windows[0]!.menus).toEqual([null])
  })

  test('shows when ready, refuses navigation, and clears its storage once closed', async () => {
    const { adapter, session, traces } = native()
    let closed = 0
    const window = built(adapter, () => closed++)
    window.emit('ready-to-show')
    expect(window.calls).toEqual(['show', 'focus'])
    let prevented = 0
    window.webContents.emit('will-navigate', { preventDefault: () => prevented++ })
    window.webContents.emit('will-frame-navigate', { preventDefault: () => prevented++ })
    expect(prevented).toBe(2)
    expect(traces).toEqual(['notes-window: Notes window navigation was refused', 'notes-window: Notes window frame navigation was refused'])
    window.emit('closed')
    await Promise.resolve()
    expect(closed).toBe(1)
    expect(session.cleared.sort()).toEqual(['cache', 'storage'])
  })

  test('a crash, a preload failure or a load failure destroys the window and reports without a path', async () => {
    const { adapter, traces, details } = native()
    const crashed = built(adapter)
    crashed.webContents.emit('render-process-gone')
    expect(crashed.destroyed).toBe(true)
    const preload = built(adapter)
    preload.webContents.emit('preload-error', {}, 'C:\\secret\\preload.js', new Error('boom'))
    expect(preload.destroyed).toBe(true)
    const failing = new FakeWindow()
    failing.loadFails = true
    const loadAdapter = createNotesNativeAdapter({
      preload: 'p',
      html: 'h',
      createWindow: () => failing,
      sessionFromPartition: () => new FakeSession(),
      reportError: (scope, message) => void traces.push(`${scope}: ${message}`),
      logDetail: (scope, message, error) => void details.push(`${scope}: ${message} | ${String(error)}`)
    })
    loadAdapter.create(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(failing.destroyed).toBe(true)
    expect(traces).toContain('notes-window: Notes window failed to load, detail in the Deck log file')
    expect(traces.join('\n')).not.toContain('secret')
    expect(details.join('\n')).toContain('secret')
  })

  test('a window that cannot be built is reported once and answers null', () => {
    const traces: string[] = []
    const adapter = createNotesNativeAdapter({
      preload: 'p',
      html: 'h',
      createWindow: () => {
        throw new Error('GPU process failed')
      },
      sessionFromPartition: () => new FakeSession(),
      reportError: (scope, message) => void traces.push(`${scope}: ${message}`),
      logDetail: () => {}
    })
    expect(adapter.create(() => {})).toBeNull()
    expect(traces).toEqual(['notes-window: Notes window setup failed, detail in the Deck log file'])
  })

  test('a storage cleanup that fails is reported without the path', async () => {
    const { adapter, session, traces, details } = native()
    session.clearFails = true
    built(adapter).emit('closed')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(traces).toEqual(['notes-window: Notes window session cleanup failed, detail in the Deck log file'])
    expect(details.join('\n')).toContain('EBUSY')
    expect(traces.join('\n')).not.toContain('secret')
  })
})

describe('the preload bridge', () => {
  type Listener = (event: unknown, payload: unknown) => void
  function fakeRenderer() {
    const invoked: Array<{ channel: string; args: unknown[] }> = []
    const listeners = new Map<string, Listener[]>()
    return {
      invoked,
      listeners,
      ipc: {
        invoke: <T>(channel: string, ...args: unknown[]): Promise<T> => (invoked.push({ channel, args }), Promise.resolve(undefined as T)),
        on: (channel: string, listener: Listener) => void listeners.set(channel, [...(listeners.get(channel) ?? []), listener]),
        removeListener: (channel: string, listener: Listener) =>
          void listeners.set(channel, (listeners.get(channel) ?? []).filter((l) => l !== listener))
      },
      send: (channel: string, payload: unknown) => {
        for (const l of listeners.get(channel) ?? []) l({}, payload)
      }
    }
  }

  test('every request goes to its own channel with the intent as given', () => {
    const { ipc, invoked } = fakeRenderer()
    const api = notesWindowBridge(ipc)
    const id = uuid(1)
    void api.getState()
    void api.readNote({ id })
    void api.setStepDone({ id, rev: 1, index: 0, done: true })
    void api.addComment({ id, rev: 2, text: 'seen' })
    void api.copyCommand({ id, index: 0 })
    void api.copyCardId({ id })
    expect(api.reportError('boom')).toBeUndefined()
    expect(invoked).toEqual([
      { channel: NOTES_WINDOW_CHANNELS.getState, args: [] },
      { channel: NOTES_WINDOW_CHANNELS.readNote, args: [{ id }] },
      { channel: NOTES_WINDOW_CHANNELS.setStepDone, args: [{ id, rev: 1, index: 0, done: true }] },
      { channel: NOTES_WINDOW_CHANNELS.addComment, args: [{ id, rev: 2, text: 'seen' }] },
      { channel: NOTES_WINDOW_CHANNELS.copyCommand, args: [{ id, index: 0 }] },
      { channel: NOTES_WINDOW_CHANNELS.copyCardId, args: [{ id }] },
      { channel: NOTES_WINDOW_CHANNELS.reportError, args: ['boom'] }
    ])
  })

  test('a focus subscriber hears the focus channel only, and only a well formed payload', () => {
    const { ipc, send } = fakeRenderer()
    const heard: unknown[] = []
    notesWindowBridge(ipc).onFocus((focus) => heard.push(focus))
    send(NOTES_WINDOW_CHANNELS.changed, { id: uuid(1), project: 'app' })
    expect(heard, 'a change is not a focus').toEqual([])
    send(NOTES_WINDOW_CHANNELS.focus, { id: uuid(1), project: 'app' })
    for (const bad of [null, undefined, 'x', {}, { id: uuid(1) }, { project: 'app' }, { id: 7, project: 'app' }, { id: uuid(1), project: 7 }]) {
      send(NOTES_WINDOW_CHANNELS.focus, bad)
    }
    expect(heard).toEqual([{ id: uuid(1), project: 'app' }])
  })

  test('a change subscriber hears the change channel only, and a payload without a string id becomes null', () => {
    const { ipc, send } = fakeRenderer()
    const heard: unknown[] = []
    notesWindowBridge(ipc).onChanged((change) => heard.push(change))
    send(NOTES_WINDOW_CHANNELS.focus, { id: uuid(1), project: 'app' })
    expect(heard, 'a focus is not a change').toEqual([])
    send(NOTES_WINDOW_CHANNELS.changed, { id: uuid(2) })
    send(NOTES_WINDOW_CHANNELS.changed, null)
    send(NOTES_WINDOW_CHANNELS.changed, { id: 7 })
    expect(heard).toEqual([{ id: uuid(2) }, { id: null }, { id: null }])
  })

  test('unsubscribing removes the one listener it added, on its own channel', () => {
    const { ipc, listeners, send } = fakeRenderer()
    const api = notesWindowBridge(ipc)
    const first: unknown[] = []
    const second: unknown[] = []
    const stopFirst = api.onFocus((focus) => first.push(focus))
    api.onFocus((focus) => second.push(focus))
    api.onChanged(() => {})
    stopFirst()
    send(NOTES_WINDOW_CHANNELS.focus, { id: uuid(1), project: 'app' })
    expect(first).toEqual([])
    expect(second).toHaveLength(1)
    expect(listeners.get(NOTES_WINDOW_CHANNELS.focus)).toHaveLength(1)
    expect(listeners.get(NOTES_WINDOW_CHANNELS.changed), 'the change subscription is untouched').toHaveLength(1)
  })
})

describe('the presentation', () => {
  test('carries every notes. key of the dictionary and nothing else', () => {
    const dict = { 'notes.title': 'Notes', 'notes.progress': '{done} of {total}', 'nav.notes': 'Notes', notes: 'bare', 'roadmap.copyId': 'Copy id' }
    expect(notesPresentation(dict, 'fr')).toEqual({ lang: 'fr', text: { 'notes.title': 'Notes', 'notes.progress': '{done} of {total}' } })
  })
})
