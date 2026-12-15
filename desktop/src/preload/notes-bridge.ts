import { NOTES_WINDOW_CHANNELS, type NotesWindowApi, type NotesWindowChange, type NotesWindowFocus } from '../shared/notes-window'

export interface NotesWindowIpc {
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  on(channel: string, listener: (event: unknown, payload: unknown) => void): unknown
  removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): unknown
}

export function notesWindowBridge(ipc: NotesWindowIpc): NotesWindowApi {
  return {
    getState: () => ipc.invoke(NOTES_WINDOW_CHANNELS.getState),
    readNote: (intent) => ipc.invoke(NOTES_WINDOW_CHANNELS.readNote, intent),
    setStepDone: (intent) => ipc.invoke(NOTES_WINDOW_CHANNELS.setStepDone, intent),
    addComment: (intent) => ipc.invoke(NOTES_WINDOW_CHANNELS.addComment, intent),
    copyCommand: (intent) => ipc.invoke(NOTES_WINDOW_CHANNELS.copyCommand, intent),
    copyCardId: (intent) => ipc.invoke(NOTES_WINDOW_CHANNELS.copyCardId, intent),
    reportError(message) {
      void ipc.invoke(NOTES_WINDOW_CHANNELS.reportError, message)
    },
    onChanged(callback) {
      const listener = (_event: unknown, payload: unknown): void => {
        const change = payload as Partial<NotesWindowChange> | null
        callback({ id: typeof change?.id === 'string' ? change.id : null })
      }
      ipc.on(NOTES_WINDOW_CHANNELS.changed, listener)
      return () => {
        ipc.removeListener(NOTES_WINDOW_CHANNELS.changed, listener)
      }
    },
    onFocus(callback) {
      const listener = (_event: unknown, payload: unknown): void => {
        const focus = payload as Partial<NotesWindowFocus> | null
        if (typeof focus?.id === 'string' && typeof focus.project === 'string') callback({ id: focus.id, project: focus.project })
      }
      ipc.on(NOTES_WINDOW_CHANNELS.focus, listener)
      return () => {
        ipc.removeListener(NOTES_WINDOW_CHANNELS.focus, listener)
      }
    }
  }
}
