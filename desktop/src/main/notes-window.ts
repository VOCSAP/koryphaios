// The Notes window: one non-modal, parentless window the operator can move and
// keep beside the Deck. Its renderer talks to this controller through a
// dedicated preload; every handler checks the sender is the live window's own
// main frame, and the renderer only ever names a note by id. The note text is
// data written by an agent: the window shows it, and the clipboard receives only
// what main reads from the stored note.
//
// Everything native reaches this module through injected adapters, so it runs under bun.

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { NOTES_WINDOW_CHANNELS, NOTES_WINDOW_ERROR_MAX_BYTES } from '../shared/notes-window'
import type {
  NotesWindowChange,
  NotesWindowFocus,
  NotesWindowPresentation,
  NotesWindowRefusal,
  NotesWindowState
} from '../shared/notes-window'
import { logWarn, reportError as deckReportError } from './log'
import type { NotesWindowService } from './notes-window-service'

export interface NotesWindowWebContents {
  mainFrame: unknown
  send(channel: string, payload: unknown): void
  setWindowOpenHandler(handler: () => { action: 'deny' }): void
  on(event: string, listener: (...args: unknown[]) => void): void
}

export interface NotesWindowIpcEvent {
  sender: NotesWindowWebContents
  senderFrame: unknown
}

export type NotesWindowIpcHandler = (event: NotesWindowIpcEvent, ...args: unknown[]) => unknown

export interface NotesWindowIpcMain {
  handle(channel: string, handler: NotesWindowIpcHandler): void
  removeHandler(channel: string): void
}

export interface NotesWindowNativeConstructionOptions {
  width: number
  height: number
  minWidth: number
  minHeight: number
  show: false
  title: string
  webPreferences: {
    preload: string
    partition: string
    sandbox: true
    contextIsolation: true
    nodeIntegration: false
    webviewTag: false
  }
}

export interface NotesWindowBrowserWindow {
  webContents: NotesWindowWebContents
  on(event: string, listener: (...args: unknown[]) => void): void
  show(): void
  focus(): void
  restore(): void
  isMinimized(): boolean
  isFocused(): boolean
  destroy(): void
  isDestroyed(): boolean
  loadFile(file: string): Promise<unknown>
  setMenu(menu: null): void
}

export interface NotesWindowSession {
  setPermissionRequestHandler(handler: (webContents: unknown, permission: string, callback: (allowed: boolean) => void, details: unknown) => void): void
  setPermissionCheckHandler(handler: (webContents: unknown, permission: string, requestingOrigin: string, details: unknown) => boolean): void
  on(event: 'will-download', listener: (event: unknown) => void): void
  clearStorageData(): Promise<void>
  clearCache(): Promise<void>
}

export interface NotesWindowNativeAdapter {
  /** A new window, or null when it could not be set up (already reported). `onClosed` runs once the window is gone. */
  create(onClosed: () => void): NotesWindowBrowserWindow | null
}

export interface NotesWindowNativeAdapterOptions<W extends NotesWindowBrowserWindow = NotesWindowBrowserWindow> {
  preload: string
  html: string
  createWindow(options: NotesWindowNativeConstructionOptions): W
  sessionFromPartition(partition: string): NotesWindowSession
  reportError?(scope: string, message: string, error?: unknown): void
  logDetail?(scope: string, message: string, error?: unknown): void
}

export function notesWindowAssets(mainDir: string): { preload: string; html: string } {
  return {
    preload: join(mainDir, '../preload/notes.js'),
    html: join(mainDir, '../renderer/notes.html')
  }
}

function preventDefault(event: unknown): void {
  if (typeof event === 'object' && event !== null && 'preventDefault' in event && typeof event.preventDefault === 'function') {
    event.preventDefault()
  }
}

export function createNotesNativeAdapter<W extends NotesWindowBrowserWindow>(options: NotesWindowNativeAdapterOptions<W>): NotesWindowNativeAdapter {
  const reportError = options.reportError ?? deckReportError
  const logDetail = options.logDetail ?? logWarn
  return {
    create(onClosed) {
      let window: W
      let notesSession: NotesWindowSession
      try {
        const partition = `notes-window:${randomUUID()}`
        notesSession = options.sessionFromPartition(partition)
        notesSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
        notesSession.setPermissionCheckHandler(() => false)
        notesSession.on('will-download', (event) => preventDefault(event))
        window = options.createWindow({
          width: 1000,
          height: 700,
          minWidth: 640,
          minHeight: 420,
          show: false,
          title: 'Koryphaios',
          webPreferences: {
            preload: options.preload,
            partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false
          }
        })
      } catch (error) {
        logDetail('notes-window', 'Notes window setup failed', error)
        reportError('notes-window', 'Notes window setup failed, detail in the Deck log file')
        return null
      }
      // The window would otherwise carry the application menu, whose entries and
      // accelerators act on the Deck. macOS has one app-wide menu and ignores this.
      window.setMenu(null)
      const contents = window.webContents
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      window.on('ready-to-show', () => {
        window.show()
        window.focus()
      })
      window.on('closed', () => {
        void Promise.all([notesSession.clearStorageData(), notesSession.clearCache()]).catch((error) => {
          logDetail('notes-window', 'Notes window session cleanup failed', error)
          reportError('notes-window', 'Notes window session cleanup failed, detail in the Deck log file')
        })
        onClosed()
      })
      contents.on('will-navigate', (event) => {
        preventDefault(event)
        reportError('notes-window', 'Notes window navigation was refused')
      })
      contents.on('will-frame-navigate', (event) => {
        preventDefault(event)
        reportError('notes-window', 'Notes window frame navigation was refused')
      })
      contents.on('render-process-gone', () => {
        reportError('notes-window', 'Notes window renderer crashed')
        if (!window.isDestroyed()) window.destroy()
      })
      contents.on('preload-error', (_event, _path, error) => {
        logDetail('notes-window', 'Notes window preload failed', error)
        reportError('notes-window', 'Notes window preload failed, detail in the Deck log file')
        if (!window.isDestroyed()) window.destroy()
      })
      void window.loadFile(options.html).catch((error) => {
        logDetail('notes-window', 'Notes window failed to load', error)
        reportError('notes-window', 'Notes window failed to load, detail in the Deck log file')
        if (!window.isDestroyed()) window.destroy()
      })
      return window
    }
  }
}

/** Every dictionary key under `notes.`, values raw: the view fills the `{param}` slots. */
export function notesPresentation(dict: Record<string, string>, lang: NotesWindowPresentation['lang']): NotesWindowPresentation {
  const text: Record<string, string> = {}
  for (const [key, value] of Object.entries(dict)) {
    if (key.startsWith('notes.') && typeof value === 'string') text[key] = value
  }
  return { lang, text }
}

/** Cuts at a code point boundary, so a truncated report never ends in half a UTF-8 sequence. */
function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    end += char.length
  }
  return text.slice(0, end)
}

/** C0, DEL and C1 become visible \xNN, so a report cannot break the log line or forge a prefix. */
function neutralizeControls(text: string): string {
  let out = ''
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? `\\x${code.toString(16).padStart(2, '0')}` : char
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The one argument is an object with exactly these keys, each of the given type. */
function intentOf(args: unknown[], shape: Record<string, 'string' | 'number' | 'boolean'>): Record<string, unknown> | null {
  const value = args[0]
  if (args.length !== 1 || !isRecord(value)) return null
  const names = Object.keys(shape)
  if (Object.keys(value).length !== names.length) return null
  return names.every((name) => typeof value[name] === shape[name]) ? value : null
}

const REJECTED: NotesWindowRefusal = { ok: false, reason: 'rejected' }

/** The note a `notes:open` call names: a non-empty string, anything else means "just open". */
export function noteIdOf(arg: unknown): string | null {
  return typeof arg === 'string' && arg !== '' ? arg : null
}

/** A window that could not be created rejects the `notes:open` call, with a message that names no path. */
export function assertOpened(outcome: 'opened' | 'raised' | 'failed'): void {
  if (outcome === 'failed') throw new Error('Notes window could not be opened')
}

export interface NotesWindowControllerOptions {
  ipc: NotesWindowIpcMain
  native: NotesWindowNativeAdapter
  service: NotesWindowService
  /** Interface text of the window, resolved when the window asks for its state. */
  presentation(): NotesWindowPresentation
  clipboard: { writeText(text: string): void }
  reportError?(scope: string, message: string, error?: unknown): void
  logDetail?(scope: string, message: string, error?: unknown): void
  now?(): number
  /** Reports a renderer may send in a burst, and the time one more takes to come back. */
  rendererErrorBurst?: number
  rendererErrorRefillMs?: number
}

export interface NotesWindowController {
  /** Opens the window, or brings the open one to the front, on one note when an id is given. */
  open(noteId?: string | null): 'opened' | 'raised' | 'failed'
  /** Tells the open window a note (or, with null, the list or the locale) changed. */
  notifyChanged(id: string | null): void
  /** Takes the application menu off the open window, for use after each time it is set. */
  dropMenu(): void
  /** Closes the window and keeps the handlers, for a main window that may be reopened. */
  close(): void
  dispose(): void
}

export function createNotesWindowController(options: NotesWindowControllerOptions): NotesWindowController {
  const reportError = options.reportError ?? deckReportError
  const logDetail = options.logDetail ?? logWarn
  const now = options.now ?? Date.now
  const burst = options.rendererErrorBurst ?? 5
  const refillMs = options.rendererErrorRefillMs ?? 10_000
  const { service } = options
  let current: NotesWindowBrowserWindow | null = null
  let pendingFocus: NotesWindowFocus | null = null
  let stateServed = false
  let tokens = burst
  let refilledAt = now()

  const allowReport = (): boolean => {
    const at = now()
    const earned = Math.floor((at - refilledAt) / refillMs)
    if (earned > 0) {
      tokens = Math.min(burst, tokens + earned)
      refilledAt += earned * refillMs
    }
    if (tokens <= 0) return false
    tokens -= 1
    return true
  }

  const requireSender = (event: NotesWindowIpcEvent): void => {
    const window = current
    if (window === null || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      if (allowReport()) reportError('notes-window', 'Notes window sender was rejected')
      throw new Error('Notes window sender is not the live window')
    }
  }

  const handlers: Record<string, NotesWindowIpcHandler> = {
    [NOTES_WINDOW_CHANNELS.getState]: (event, ...args) => {
      requireSender(event)
      if (args.length !== 0) return REJECTED
      const state: NotesWindowState = { presentation: options.presentation(), notes: service.list(), focus: pendingFocus }
      pendingFocus = null
      stateServed = true
      return state
    },
    [NOTES_WINDOW_CHANNELS.readNote]: (event, ...args) => {
      requireSender(event)
      const intent = intentOf(args, { id: 'string' })
      if (intent === null) return REJECTED
      const result = service.read(intent.id as string)
      if (result.ok) markSeen(result.note.id, result.note.rev)
      return result
    },
    [NOTES_WINDOW_CHANNELS.setStepDone]: (event, ...args) => {
      requireSender(event)
      const intent = intentOf(args, { id: 'string', rev: 'number', index: 'number', done: 'boolean' })
      if (intent === null) return REJECTED
      return service.setStepDone({ id: intent.id as string, rev: intent.rev as number, index: intent.index as number, done: intent.done as boolean })
    },
    [NOTES_WINDOW_CHANNELS.addComment]: (event, ...args) => {
      requireSender(event)
      const intent = intentOf(args, { id: 'string', rev: 'number', text: 'string' })
      if (intent === null) return REJECTED
      return service.addComment({ id: intent.id as string, rev: intent.rev as number, text: intent.text as string })
    },
    [NOTES_WINDOW_CHANNELS.copyCommand]: (event, ...args) => {
      requireSender(event)
      const intent = intentOf(args, { id: 'string', index: 'number' })
      return copy(intent === null ? null : service.commandOf({ id: intent.id as string, index: intent.index as number }))
    },
    [NOTES_WINDOW_CHANNELS.copyCardId]: (event, ...args) => {
      requireSender(event)
      const intent = intentOf(args, { id: 'string' })
      return copy(intent === null ? null : service.cardIdOf({ id: intent.id as string }))
    },
    [NOTES_WINDOW_CHANNELS.reportError]: (event, ...args) => {
      requireSender(event)
      if (args.length !== 1 || typeof args[0] !== 'string') return undefined
      if (!allowReport()) return undefined
      logDetail('notes-window', `renderer: ${truncateUtf8(neutralizeControls(args[0]), NOTES_WINDOW_ERROR_MAX_BYTES)}`)
      reportError('notes-window', 'Notes window reported an error, detail in the Deck log file')
      return undefined
    }
  }

  function copy(text: string | null): { copied: boolean } {
    if (text === null) return { copied: false }
    try {
      options.clipboard.writeText(text)
      return { copied: true }
    } catch (error) {
      logDetail('notes-window', 'Notes window could not copy', error)
      reportError('notes-window', 'Notes window could not copy, detail in the Deck log file')
      return { copied: false }
    }
  }

  // The view re-reads its selected note on every change, in the background too: only a read into the
  // focused window shows the note to the operator.
  function markSeen(id: string, rev: number): void {
    if (current === null || !current.isFocused()) return
    try {
      service.markSeen(id, rev)
    } catch (error) {
      logDetail('notes-window', 'Notes window could not mark a note as seen', error)
      reportError('notes-window', 'Notes window could not mark a note as seen, detail in the Deck log file')
    }
  }

  const push = (channel: string, payload: NotesWindowChange | NotesWindowFocus): void => {
    const window = current
    if (window === null || window.isDestroyed()) return
    try {
      window.webContents.send(channel, payload)
    } catch (error) {
      logDetail('notes-window', 'Notes window event could not be delivered', error)
      reportError('notes-window', 'Notes window event could not be delivered, detail in the Deck log file')
    }
  }

  function closeWindow(): void {
    const window = current
    current = null
    if (window !== null && !window.isDestroyed()) window.destroy()
  }

  for (const [channel, handler] of Object.entries(handlers)) options.ipc.handle(channel, handler)

  return {
    open(noteId) {
      let target: NotesWindowFocus | null = null
      if (noteId !== undefined && noteId !== null) {
        target = service.focusOf(noteId)
        if (target === null) reportError('notes-window', 'Notes window could not find the note to show, it opened without it')
      }
      if (current !== null && !current.isDestroyed()) {
        if (current.isMinimized()) current.restore()
        current.show()
        current.focus()
        if (target !== null) {
          if (stateServed) push(NOTES_WINDOW_CHANNELS.focus, target)
          else pendingFocus = target
        }
        return 'raised'
      }
      current = null
      const created = options.native.create(() => {
        if (current === created) current = null
      })
      if (created === null) return 'failed'
      current = created
      pendingFocus = target
      stateServed = false
      return 'opened'
    },

    dropMenu() {
      if (current !== null && !current.isDestroyed()) current.setMenu(null)
    },

    notifyChanged(id) {
      const change: NotesWindowChange = { id }
      push(NOTES_WINDOW_CHANNELS.changed, change)
    },

    close: closeWindow,

    dispose() {
      for (const channel of Object.keys(handlers)) options.ipc.removeHandler(channel)
      closeWindow()
    }
  }
}
