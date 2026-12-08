import { AsyncLocalStorage } from 'node:async_hooks'

const remote = new AsyncLocalStorage<true>()

/** Runs `fn` so that every continuation of it reads as a call from a paired companion. */
export function runAsRemoteCall<T>(fn: () => T): T {
  return remote.run(true, fn)
}

export function isRemoteCall(): boolean {
  return remote.getStore() === true
}
