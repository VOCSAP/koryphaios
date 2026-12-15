import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    // node-pty is a native module; it must stay external so it is required at
    // runtime instead of bundled.
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    },
    build: {
      rollupOptions: {
        input: {
          entry: resolve(__dirname, 'src/main/entry.ts'),
          index: resolve(__dirname, 'src/main/index.ts'),
          'avatar-entry': resolve(__dirname, 'src/main/avatar-entry.ts')
        }
      }
    }
  },
  preload: {
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          avatar: resolve(__dirname, 'src/preload/avatar.ts'),
          approval: resolve(__dirname, 'src/preload/approval.ts'),
          notes: resolve(__dirname, 'src/preload/notes.ts'),
          'avatar-bubble': resolve(__dirname, 'src/preload/avatar-bubble.ts'),
          // Guest preload injected into the embedded-browser <webview> (PLAN D1).
          'browser-inspect': resolve(__dirname, 'src/preload/browser-inspect.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@roadmap-append': resolve(__dirname, '../shared/roadmap-append.ts')
      }
    },
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          avatar: resolve(__dirname, 'src/renderer/avatar.html'),
          approval: resolve(__dirname, 'src/renderer/approval.html'),
          notes: resolve(__dirname, 'src/renderer/notes.html'),
          'avatar-bubble': resolve(__dirname, 'src/renderer/avatar-bubble.html')
        }
      }
    }
  }
})
