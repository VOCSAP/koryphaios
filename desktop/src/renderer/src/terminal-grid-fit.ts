// Pure: xterm and addon-fit are imported as types only, so this stays importable without desktop/node_modules.
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'

// A companion viewer shows the grid the Deck window set and never resizes the PTY: its font shrinks to this floor, and a grid still too large past it is clipped until the operator asks for the whole grid.
const REMOTE_MIN_FONT_SIZE = 6
// The whole grid is read through the pinch zoom; under this size even a magnified glyph stays illegible.
export const WHOLE_GRID_MIN_FONT_SIZE = 2
// Under 6 px a 1 px step changes the size by a sixth or more.
const WHOLE_GRID_STEP = 0.25

const cutsGrid = (term: Terminal, fit: FitAddon): boolean => {
  const host = fit.proposeDimensions()
  return host !== undefined && (host.cols < term.cols || host.rows < term.rows)
}

/** The largest size from `wanted` down to the floor at which the host holds every column and row of the replayed grid. */
export function shrinkToGrid(term: Terminal, fit: FitAddon, wanted: number): void {
  let size = wanted
  term.options.fontSize = size
  while (size > REMOTE_MIN_FONT_SIZE && cutsGrid(term, fit)) {
    size -= 1
    term.options.fontSize = size
  }
}

/**
 * The largest quarter-pixel size, from `wanted` down to WHOLE_GRID_MIN_FONT_SIZE,
 * at which the host holds every column and row. Starts from the size the host
 * proportions predict, then corrects it in both directions against the
 * measured cells. Assumes the host holds fewer cells as the font grows.
 */
export function fitWholeGrid(term: Terminal, fit: FitAddon, wanted: number): void {
  const set = (size: number): void => {
    term.options.fontSize = size
  }
  set(wanted)
  const host = fit.proposeDimensions()
  if (host === undefined || !cutsGrid(term, fit)) return
  const ratio = Math.min(host.cols / term.cols, host.rows / term.rows)
  let size = Math.max(WHOLE_GRID_MIN_FONT_SIZE, Math.floor((wanted * ratio) / WHOLE_GRID_STEP) * WHOLE_GRID_STEP)
  set(size)
  while (size > WHOLE_GRID_MIN_FONT_SIZE && cutsGrid(term, fit)) {
    size -= WHOLE_GRID_STEP
    set(size)
  }
  while (size + WHOLE_GRID_STEP < wanted) {
    set(size + WHOLE_GRID_STEP)
    if (cutsGrid(term, fit)) break
    size += WHOLE_GRID_STEP
  }
  set(size)
}
