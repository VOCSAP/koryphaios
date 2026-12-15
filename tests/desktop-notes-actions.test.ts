import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createNotesMcp, noteBody, notesSurface, NOTES_MCP_TOOLS, renderOutcome } from '../desktop/mcp/notes-mcp.ts'
import { onDeckError } from '../desktop/src/main/log.ts'
import { createNotesActions, parseNotesRequest, type NotesOutcome } from '../desktop/src/main/notes-actions.ts'
import { createDeckNotes } from '../desktop/src/main/notes-window-service.ts'
import type { NotesEnv } from '../desktop/src/main/notes-store.ts'
import { NOTES_TOOLS, encodeMountCeiling } from '../shared/mount-ceiling.ts'

const STEP = { gesture: 'Run the installer', expected: 'It prints "done"' }
const ID = '00000000-0000-4000-8000-000000000001'

const dirs: string[] = []
const reports: Array<{ scope: string; text: string }> = []
const consoleError = console.error
const consoleLines: string[] = []

beforeEach(() => {
  reports.length = 0
  consoleLines.length = 0
  console.error = (...args: unknown[]) => {
    consoleLines.push(args.map(String).join(' '))
  }
  onDeckError((scope, text) => reports.push({ scope, text }))
})
afterEach(() => {
  console.error = consoleError
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
afterAll(() => onDeckError(() => {}))

function makeActions(rootOverride?: string, onChange?: NotesEnv['onChange']) {
  const root = rootOverride ?? mkdtempSync(join(tmpdir(), 'kory-notes-actions-'))
  if (rootOverride === undefined) dirs.push(root)
  const resolved: string[] = []
  let seq = 0
  const actions = createNotesActions({
    env: { root, now: () => 1_000 + seq, newId: () => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, '0')}`, onChange },
    projectKeyOf: (cwd) => {
      resolved.push(cwd)
      return `github.com/acme/${basename(cwd).toLowerCase()}`
    }
  })
  return { root, actions, resolved }
}

function done(outcome: NotesOutcome): unknown {
  if (outcome.outcome !== 'done') throw new Error(`not done: ${JSON.stringify(outcome)}`)
  return outcome.value
}

describe('parseNotesRequest', () => {
  test('accepts each operation with exactly its keys', () => {
    expect(parseNotesRequest({ op: 'create', title: 'T', steps: [STEP] })).toEqual({ op: 'create', input: { title: 'T', steps: [STEP] } })
    expect(parseNotesRequest({ op: 'create', title: 'T', steps: [STEP], addressee: 'peer-1' })).toMatchObject({ op: 'create' })
    expect(parseNotesRequest({ op: 'update', id: ID, rev: 2, title: 'N' })).toEqual({ op: 'update', id: ID, rev: 2, patch: { title: 'N' } })
    expect(parseNotesRequest({ op: 'read' })).toEqual({ op: 'read', id: null })
    expect(parseNotesRequest({ op: 'read', id: ID })).toEqual({ op: 'read', id: ID })
    expect(parseNotesRequest({ op: 'close', id: ID, rev: 3 })).toEqual({ op: 'close', id: ID, rev: 3 })
  })

  const refused: Array<[string, unknown]> = [
    ['null', null],
    ['an array', []],
    ['no op', { title: 'T', steps: [STEP] }],
    ['an unknown op', { op: 'delete', id: ID }],
    ['a create with a project_key', { op: 'create', title: 'T', steps: [STEP], project_key: 'github.com/evil/repo' }],
    ['a create with a role', { op: 'create', title: 'T', steps: [STEP], role: 'lead' }],
    ['a create without steps', { op: 'create', title: 'T' }],
    ['an update with a tile', { op: 'update', id: ID, rev: 1, title: 'N', tile: 'other' }],
    ['an update without rev', { op: 'update', id: ID, title: 'N' }],
    ['an update with a string rev', { op: 'update', id: ID, rev: '1', title: 'N' }],
    ['an update with an empty id', { op: 'update', id: '', rev: 1, title: 'N' }],
    ['an update with an over-long id', { op: 'update', id: 'a'.repeat(65), rev: 1, title: 'N' }],
    ['a read with a cwd', { op: 'read', cwd: '/other' }],
    ['a read with a numeric id', { op: 'read', id: 7 }],
    ['a close with a status', { op: 'close', id: ID, rev: 1, status: 'open' }],
    ['a close without id', { op: 'close', rev: 1 }],
    ['a prototype key', JSON.parse('{"op":"read","__proto__":{"x":1}}')]
  ]
  for (const [name, body] of refused) {
    test(`refuses ${name}`, () => {
      expect(parseNotesRequest(body)).toHaveProperty('invalid')
    })
  }

  test('a card is accepted on create and update only', () => {
    expect(parseNotesRequest({ op: 'create', title: 'T', steps: [STEP], card: '2197cc28' })).toMatchObject({ op: 'create', input: { card: '2197cc28' } })
    expect(parseNotesRequest({ op: 'update', id: ID, rev: 1, card: null })).toEqual({ op: 'update', id: ID, rev: 1, patch: { card: null } })
    expect(parseNotesRequest({ op: 'read', id: ID, card: '2197cc28' })).toHaveProperty('invalid')
    expect(parseNotesRequest({ op: 'close', id: ID, rev: 1, card: '2197cc28' })).toHaveProperty('invalid')
  })

  test('a create body does not carry its own op into the store input', () => {
    const parsed = parseNotesRequest({ op: 'create', title: 'T', steps: [STEP] })
    expect('input' in parsed && 'op' in parsed.input).toBe(false)
  })
})

describe('createNotesActions', () => {
  test('creates, reads, updates and closes a note for the project of the tile cwd', () => {
    const { actions, resolved } = makeActions()
    const created = done(actions.run('/work/app', { op: 'create', title: 'Campaign', steps: [STEP] })) as { id: string; rev: number; projectKey: string }
    expect(created).toMatchObject({ rev: 1, projectKey: 'github.com/acme/app' })
    expect(done(actions.run('/work/app', { op: 'read', id: created.id }))).toMatchObject({ title: 'Campaign' })
    const updated = done(actions.run('/work/app', { op: 'update', id: created.id, rev: 1, title: 'Renamed' })) as { rev: number }
    expect(updated.rev).toBe(2)
    expect(done(actions.run('/work/app', { op: 'close', id: created.id, rev: 2 }))).toMatchObject({ status: 'closed', rev: 3 })
    expect(resolved, 'the project key is computed from the cwd of the tile, once per request').toEqual(Array(4).fill('/work/app'))
  })

  test('links a note to a card, and tells the env listener about every change of the agent route', () => {
    const changes: Array<{ projectKey: string; id: string; rev: number }> = []
    const { actions } = makeActions(undefined, (c) => changes.push(c))
    const created = done(actions.run('/work/app', { op: 'create', title: 'Campaign', steps: [STEP], card: '2197cc28-9611-4a6d-be98-f8cf5914b362' })) as {
      id: string
      cardId: string
    }
    expect(created.cardId).toBe('2197cc28')
    done(actions.run('/work/app', { op: 'read', id: created.id }))
    done(actions.run('/work/app', { op: 'update', id: created.id, rev: 1, card: null }))
    expect(actions.run('/work/app', { op: 'update', id: created.id, rev: 1, title: 'stale' })).toMatchObject({ outcome: 'refused', reason: 'stale' })
    expect(changes).toEqual([
      { projectKey: 'github.com/acme/app', id: created.id, rev: 1 },
      { projectKey: 'github.com/acme/app', id: created.id, rev: 2 }
    ])
  })

  test('a note of one project is invisible from another project, listed or read', () => {
    const { actions } = makeActions()
    const created = done(actions.run('/work/app', { op: 'create', title: 'Mine', steps: [STEP] })) as { id: string }
    expect(done(actions.run('/work/app', { op: 'read' }))).toHaveLength(1)
    expect(done(actions.run('/work/other', { op: 'read' }))).toEqual([])
    expect(actions.run('/work/other', { op: 'read', id: created.id })).toEqual({ outcome: 'refused', reason: 'not-found' })
    expect(actions.run('/work/other', { op: 'close', id: created.id, rev: 1 })).toEqual({ outcome: 'refused', reason: 'not-found' })
  })

  test('a body naming a project, a role or a tile is refused and writes nothing', () => {
    const { root, actions, resolved } = makeActions()
    const outcome = actions.run('/work/app', { op: 'create', title: 'T', steps: [STEP], project_key: 'github.com/evil/repo' })
    expect(outcome).toMatchObject({ outcome: 'refused', reason: 'invalid' })
    expect(readdirSync(root)).toEqual([])
    expect(resolved).toEqual([])
  })

  test('a stale revision answers with the current one, and a store refusal keeps its message', () => {
    const { actions } = makeActions()
    const created = done(actions.run('/work/app', { op: 'create', title: 'T', steps: [STEP] })) as { id: string }
    done(actions.run('/work/app', { op: 'update', id: created.id, rev: 1, title: 'N' }))
    expect(actions.run('/work/app', { op: 'update', id: created.id, rev: 1, title: 'M' })).toEqual({ outcome: 'refused', reason: 'stale', rev: 2 })
    expect(actions.run('/work/app', { op: 'create', title: '', steps: [STEP] })).toMatchObject({ outcome: 'refused', reason: 'invalid', message: expect.any(String) })
  })

  test('a store that cannot write is unavailable, traced without the path in the journal, and the cause stays generic', () => {
    const blocker = mkdtempSync(join(tmpdir(), 'kory-notes-actions-'))
    dirs.push(blocker)
    const file = join(blocker, 'not-a-directory')
    writeFileSync(file, 'x')
    const { actions } = makeActions(file)
    expect(actions.run('/work/app', { op: 'create', title: 'T', steps: [STEP] })).toEqual({ outcome: 'unavailable', cause: 'internal error' })
    expect(reports.filter((r) => r.scope === 'notes-actions')).toEqual([
      { scope: 'notes-actions', text: 'a note request failed, detail in the Deck log file' }
    ])
    expect(
      consoleLines.some((line) => /\[notes-actions\] a note request failed(?!,)/.test(line)),
      'the detail goes to the Deck log file through logWarn'
    ).toBe(true)
  })
})

describe('the kory-notes MCP surface', () => {
  const full = encodeMountCeiling(NOTES_TOOLS)

  test('serves exactly the four tools of a full ceiling, in order', () => {
    expect(notesSurface(full).tools.map((t) => t.name)).toEqual([...NOTES_TOOLS])
    expect(NOTES_MCP_TOOLS.map((t) => t.name)).toEqual([...NOTES_TOOLS])
  })

  test('serves nothing, and says so, for an absent, empty, malformed or unknown ceiling', () => {
    for (const raw of [undefined, '', 'note_read,', 'note_read,note_read', 'note_read, note_close', 'note_delete', 'NOTE_READ']) {
      const surface = notesSurface(raw)
      expect(surface.tools, `ceiling ${JSON.stringify(raw)}`).toEqual([])
      expect(surface.instructions).toContain('No notes tool is served')
    }
    expect(notesSurface('none').tools).toEqual([])
  })

  test('a partial ceiling serves only the tools it names', () => {
    expect(notesSurface('note_read').tools.map((t) => t.name)).toEqual(['note_read'])
  })

  test('an argument can never name the operation it runs', () => {
    expect(noteBody('note_read', { op: 'close', id: ID })).toEqual({ id: ID, op: 'read' })
    expect(noteBody('note_close', { id: ID, rev: 1 })).toEqual({ id: ID, rev: 1, op: 'close' })
    expect(noteBody('note_create', 'oops')).toEqual({ op: 'create' })
    expect(noteBody('note_update', [1])).toEqual({ op: 'update' })
  })

  test('every argument a tool declares is one the route accepts, and nothing else is declared', () => {
    const bodies: Record<string, Record<string, unknown>> = {
      note_create: { title: 'T', steps: [STEP], addressee: 'peer-1', card: '2197cc28' },
      note_update: { id: ID, rev: 1, title: 'T', steps: [STEP], addressee: 'peer-1', card: '2197cc28' },
      note_read: { id: ID },
      note_close: { id: ID, rev: 1 }
    }
    for (const tool of NOTES_MCP_TOOLS) {
      const declared = Object.keys(tool.inputSchema.properties).sort()
      expect(declared, `${tool.name} declares exactly the fields of its route body`).toEqual(Object.keys(bodies[tool.name]!).sort())
      expect(parseNotesRequest(noteBody(tool.name, bodies[tool.name])), tool.name).not.toHaveProperty('invalid')
    }
  })

  test('no notes tool schema is a union at its root, and note_update declares addressee null as the way to clear it', () => {
    for (const tool of NOTES_MCP_TOOLS) {
      for (const union of ['anyOf', 'oneOf', 'allOf']) {
        expect(union in tool.inputSchema, `${tool.name}: the Messages API refuses a root ${union}`).toBe(false)
      }
    }
    const update = NOTES_MCP_TOOLS.find((t) => t.name === 'note_update')!
    expect((update.inputSchema.properties.addressee as { type: unknown }).type).toEqual(['string', 'null'])
    expect((update.inputSchema.properties.card as { type: unknown }).type, 'null clears the card link').toEqual(['string', 'null'])
    expect(update.description).toContain('at least one of title, steps, addressee, card')
    expect(parseNotesRequest(noteBody('note_update', { id: ID, rev: 1, addressee: null })), 'null reaches the store').not.toHaveProperty('invalid')
  })

  test('renders each outcome, an error outcome as an error', () => {
    expect(renderOutcome({ outcome: 'done', value: { id: ID } })).toEqual({ text: `{"id":"${ID}"}`, isError: false })
    expect(renderOutcome({ outcome: 'refused', reason: 'stale', rev: 4 })).toEqual({ text: 'Error: refused, stale (current rev 4)', isError: true })
    expect(renderOutcome({ outcome: 'refused', reason: 'invalid', message: 'title is empty' }).text).toBe('Error: refused, invalid: title is empty')
    expect(renderOutcome({ outcome: 'unavailable', cause: 'internal error' })).toEqual({ text: 'Error: unavailable (internal error)', isError: true })
  })
})

describe('the kory-notes MCP server', () => {
  const posted: Array<Record<string, unknown>> = []
  const server = (surface = notesSurface(encodeMountCeiling(NOTES_TOOLS)), outcome: NotesOutcome = { outcome: 'done', value: [] }, fail = false) => {
    posted.length = 0
    return createNotesMcp(surface, async (body) => {
      posted.push(body)
      if (fail) throw new Error('control error 403')
      return outcome
    })
  }
  const call = (name: string, args: unknown) => ({ jsonrpc: '2.0' as const, id: 7, method: 'tools/call', params: { name, arguments: args } })

  test('initialize names the server and carries the instructions; tools/list lists the served tools', async () => {
    const s = server()
    const init = (await s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })) as {
      result: { serverInfo: { name: string }; instructions: string; protocolVersion: string }
    }
    expect(init.result.serverInfo.name).toBe('kory-notes')
    expect(init.result.protocolVersion).toBe('2025-03-26')
    expect(init.result.instructions).toBe(notesSurface(encodeMountCeiling(NOTES_TOOLS)).instructions)
    const list = (await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as { result: { tools: Array<{ name: string }> } }
    expect(list.result.tools.map((t) => t.name)).toEqual([...NOTES_TOOLS])
  })

  test('a call of a served tool posts its route body and returns the rendered result', async () => {
    const s = server(undefined, { outcome: 'done', value: { id: ID } })
    const reply = (await s.handle(call('note_read', { id: ID }))) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    expect(posted).toEqual([{ id: ID, op: 'read' }])
    expect(reply.result.content[0]!.text).toBe(`{"id":"${ID}"}`)
    expect(reply.result.isError).toBeUndefined()
  })

  test('a call of a tool outside the ceiling is refused without posting anything', async () => {
    const s = server(notesSurface('note_read'))
    const reply = (await s.handle(call('note_close', { id: ID, rev: 1 }))) as { result: { content: Array<{ text: string }>; isError: boolean } }
    expect(reply.result.isError).toBe(true)
    expect(reply.result.content[0]!.text).toContain('tool not available')
    expect(posted).toEqual([])
  })

  test('a refusal or a failed post comes back as an error result', async () => {
    const refused = (await server(undefined, { outcome: 'refused', reason: 'stale', rev: 2 }).handle(call('note_update', { id: ID, rev: 1 }))) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect([refused.result.isError, refused.result.content[0]!.text]).toEqual([true, 'Error: refused, stale (current rev 2)'])
    const failed = (await server(undefined, undefined, true).handle(call('note_read', {}))) as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect([failed.result.isError, failed.result.content[0]!.text]).toEqual([true, 'Error: control error 403'])
  })

  test('an unknown request is answered with an error, a notification with nothing', async () => {
    const s = server()
    expect(await s.handle({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).toMatchObject({ error: { code: -32601 } })
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
  })
})

describe('the notes the Deck serves', () => {
  const CREATE = { op: 'create', title: 'Check the install', steps: [STEP] }
  const tempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }
  const notesRoot = (userData: string): string => join(userData, 'config', 'notes')
  const notesActionsForDeck = (userData: string) => createDeckNotes(userData, { projectKeys: () => [] }).actions

  test('are stored under the config folder of userData, one bucket per project of the tile cwd', () => {
    const userData = tempDir('kory-notes-userdata-')
    const projectA = tempDir('kory-notes-proj-a-')
    const projectB = tempDir('kory-notes-proj-b-')
    const actions = notesActionsForDeck(userData)

    done(actions.run(projectA, CREATE))
    const buckets = readdirSync(notesRoot(userData))
    expect(buckets, 'one bucket under <userData>/config/notes').toHaveLength(1)
    expect(readdirSync(join(notesRoot(userData), buckets[0]!)).filter((f) => f.endsWith('.json')), 'one note file in it').toHaveLength(1)
    expect(readdirSync(userData), 'nothing beside the config folder').toEqual(['config'])

    done(actions.run(projectB, { ...CREATE, title: 'Other project' }))
    expect(readdirSync(notesRoot(userData)), 'a second project opens a second bucket').toHaveLength(2)
    expect((done(actions.run(projectA, { op: 'read' })) as unknown[]).length, 'project A lists only its own note').toBe(1)
    expect((done(actions.run(projectB, { op: 'read' })) as unknown[]).length, 'project B lists only its own note').toBe(1)
  })

  test('follow the cwd of the tile, never a project the body names', () => {
    const userData = tempDir('kory-notes-userdata-')
    const project = tempDir('kory-notes-proj-')
    const elsewhere = tempDir('kory-notes-elsewhere-')
    const actions = notesActionsForDeck(userData)

    const forged = actions.run(project, { ...CREATE, project_key: 'github.com/acme/elsewhere', cwd: elsewhere })
    expect(forged).toMatchObject({ outcome: 'refused', reason: 'invalid' })
    expect(readdirSync(userData), 'a refused body writes nothing').toEqual([])

    done(actions.run(project, CREATE))
    expect((done(actions.run(elsewhere, { op: 'read' })) as unknown[]).length, 'another cwd does not see the note').toBe(0)
  })

  test('are kept per Deck userData: a second userData starts empty', () => {
    const project = tempDir('kory-notes-proj-')
    done(notesActionsForDeck(tempDir('kory-notes-userdata-')).run(project, CREATE))
    expect((done(notesActionsForDeck(tempDir('kory-notes-userdata-')).run(project, { op: 'read' })) as unknown[]).length).toBe(0)
  })
})
