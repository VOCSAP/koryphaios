// Live xterm instances by session id, registered by TerminalTile on mount.
// Lets the cross-session search bar scan every open buffer and drive the
// scroll/selection of the target terminal without threading refs through React.

import type { Terminal } from '@xterm/xterm'

const terminals = new Map<string, Terminal>()

export function registerTerminal(id: string, term: Terminal): void {
  terminals.set(id, term)
}

/** Unregister only if `term` is still the registered instance (StrictMode remounts). */
export function unregisterTerminal(id: string, term: Terminal): void {
  if (terminals.get(id) === term) terminals.delete(id)
}

export function getTerminal(id: string): Terminal | undefined {
  return terminals.get(id)
}

const wholeGrid = new Set<string>()
const wholeGridListeners = new Map<string, Set<() => void>>()

export function setWholeGrid(id: string, on: boolean): void {
  if (on === wholeGrid.has(id)) return
  if (on) wholeGrid.add(id)
  else wholeGrid.delete(id)
  for (const listener of [...(wholeGridListeners.get(id) ?? [])]) listener()
}

export function isWholeGrid(id: string): boolean {
  return wholeGrid.has(id)
}

/** Called on each change of the session's mode; returns the unsubscribe. */
export function onWholeGridChange(id: string, listener: () => void): () => void {
  const listeners = wholeGridListeners.get(id) ?? new Set<() => void>()
  listeners.add(listener)
  wholeGridListeners.set(id, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && wholeGridListeners.get(id) === listeners) wholeGridListeners.delete(id)
  }
}
