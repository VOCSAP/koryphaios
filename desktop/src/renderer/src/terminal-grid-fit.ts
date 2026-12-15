// Pure: xterm and addon-fit are imported as types only, so this stays importable without desktop/node_modules.
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'

// A companion viewer shows the grid the Deck window set; at this floor, an oversized grid stays clipped unless the host provides zoom or scrolling.
const REMOTE_MIN_FONT_SIZE = 6

/** The largest size from `wanted` down to the floor at which the host holds every column and row of the replayed grid. */
export function shrinkToGrid(term: Terminal, fit: FitAddon, wanted: number): void {
  const cuts = (): boolean => {
    const host = fit.proposeDimensions()
    return host !== undefined && (host.cols < term.cols || host.rows < term.rows)
  }
  let size = wanted
  term.options.fontSize = size
  while (size > REMOTE_MIN_FONT_SIZE && cuts()) {
    size -= 1
    term.options.fontSize = size
  }
}
