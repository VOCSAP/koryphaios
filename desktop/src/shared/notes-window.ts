// Contract between the Notes window and the Deck main process. A note is
// addressed by its id alone: the main process finds the project it belongs to
// among the ones the Deck allows, so no project key, digest or path ever
// crosses from the renderer.

export const NOTES_WINDOW_CHANNELS = {
  getState: 'notes-window:get-state',
  readNote: 'notes-window:read-note',
  setStepDone: 'notes-window:set-step-done',
  addComment: 'notes-window:add-comment',
  copyCommand: 'notes-window:copy-command',
  copyCardId: 'notes-window:copy-card-id',
  reportError: 'notes-window:report-error',
  changed: 'notes-window:changed',
  focus: 'notes-window:focus'
} as const

/** The list the window shows is cut here, open notes first. */
export const NOTES_LIST_MAX = 200

export const NOTES_WINDOW_ERROR_MAX_BYTES = 2_048

export type NotesWindowStatus = 'open' | 'closed'

export interface NotesWindowListed {
  id: string
  title: string
  status: NotesWindowStatus
  rev: number
  steps: number
  stepsDone: number
  updatedAt: number
  /** The project the note belongs to, for display only. */
  project: string
  /** The first 8 hex of the roadmap card the note is about. */
  cardId: string | null
  addressee: string | null
  /** Open and written by an agent since the operator last selected it. */
  unseen: boolean
}

export interface NotesWindowStep {
  gesture: string
  expected: string
  command: string | null
  done: boolean
}

export interface NotesWindowComment {
  at: number
  text: string
}

export interface NotesWindowNote {
  id: string
  title: string
  status: NotesWindowStatus
  rev: number
  steps: NotesWindowStep[]
  comments: NotesWindowComment[]
  project: string
  cardId: string | null
  addressee: string | null
  createdAt: number
  updatedAt: number
  closedAt: number | null
}

/** `stale` carries the current revision: read the note again and replay. `rejected`: the request was malformed or not from this window. */
export type NotesWindowRefusal =
  | { ok: false; reason: 'invalid'; message: string }
  | { ok: false; reason: 'stale'; rev: number }
  | { ok: false; reason: 'not-found' | 'unreadable' | 'closed' | 'rejected' }

export type NotesWindowRead = { ok: true; note: NotesWindowNote } | NotesWindowRefusal
export type NotesWindowWrite = NotesWindowRead

/** Interface text of the window: every dictionary key under `notes.`, values raw, `{param}` left for the view to fill. */
export interface NotesWindowPresentation {
  lang: 'en' | 'fr'
  text: Record<string, string>
}

/** The note the window is asked to show and the label of the project it belongs to, resolved by main. */
export interface NotesWindowFocus {
  id: string
  project: string
}

export interface NotesWindowState {
  presentation: NotesWindowPresentation
  notes: NotesWindowListed[]
  /** Served once, to the first state a window asks for after it was opened on a note. */
  focus: NotesWindowFocus | null
}

export interface NotesWindowChange {
  /** The note that changed, or null when the list or the locale did. */
  id: string | null
}

/** What the Deck rail shows of the notes: how many are open, and whether one of them is unseen. */
export interface NotesBadge {
  open: number
  unseen: boolean
}

/** One note citing a roadmap card, as the card shows it. */
export interface NotesCardRow {
  id: string
  title: string
  status: NotesWindowStatus
  steps: number
  stepsDone: number
}

export interface NotesWindowApi {
  getState(): Promise<NotesWindowState>
  readNote(intent: { id: string }): Promise<NotesWindowRead>
  setStepDone(intent: { id: string; rev: number; index: number; done: boolean }): Promise<NotesWindowWrite>
  addComment(intent: { id: string; rev: number; text: string }): Promise<NotesWindowWrite>
  /** The command of one step goes to the clipboard from the main process. */
  copyCommand(intent: { id: string; index: number }): Promise<{ copied: boolean }>
  copyCardId(intent: { id: string }): Promise<{ copied: boolean }>
  reportError(message: string): void
  /** Returns the unsubscribe function. */
  onChanged(callback: (change: NotesWindowChange) => void): () => void
  /** A raised window is asked to show a note. Returns the unsubscribe function. */
  onFocus(callback: (focus: NotesWindowFocus) => void): () => void
}
