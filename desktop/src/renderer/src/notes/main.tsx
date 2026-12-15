import { createRoot } from 'react-dom/client'
import '../styles.css'
import type { NotesWindowApi } from '../../../shared/notes-window'
import { NotesWindow } from './NotesWindow'

const api = (window as unknown as { api: NotesWindowApi }).api

window.addEventListener('error', (event) => {
  api.reportError(`uncaught error: ${event.message} (${event.filename}:${event.lineno})`)
})
window.addEventListener('unhandledrejection', (event) => {
  const reason: unknown = event.reason
  api.reportError(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`)
})

// The main process drives prefers-color-scheme through nativeTheme.themeSource, so the Deck theme reaches this window without IPC.
const dark = window.matchMedia('(prefers-color-scheme: dark)')
const applyTheme = (): void => {
  document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light'
}
applyTheme()
dark.addEventListener('change', applyTheme)

const container = document.getElementById('notes')
if (!container) throw new Error('#notes not found')
createRoot(container).render(<NotesWindow api={api} />)
