import { contextBridge, ipcRenderer } from 'electron'

import { NOTES_WINDOW_CHANNELS, type NotesWindowApi, type NotesWindowChange } from '../shared/notes-window'

const api: NotesWindowApi = {
  getState: () => ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.getState),
  readNote: (intent) => ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.readNote, intent),
  setStepDone: (intent) => ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.setStepDone, intent),
  addComment: (intent) => ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.addComment, intent),
  copyCommand: (intent) => ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.copyCommand, intent),
  copyCardId: (intent) => ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.copyCardId, intent),
  reportError(message) {
    void ipcRenderer.invoke(NOTES_WINDOW_CHANNELS.reportError, message)
  },
  onChanged(callback) {
    const listener = (_event: unknown, change: Partial<NotesWindowChange> | null): void => {
      callback({ id: typeof change?.id === 'string' ? change.id : null })
    }
    ipcRenderer.on(NOTES_WINDOW_CHANNELS.changed, listener)
    return () => {
      ipcRenderer.removeListener(NOTES_WINDOW_CHANNELS.changed, listener)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
