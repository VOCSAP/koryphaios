import { contextBridge, ipcRenderer } from 'electron'

import { notesWindowBridge } from './notes-bridge'

contextBridge.exposeInMainWorld('api', notesWindowBridge(ipcRenderer))
