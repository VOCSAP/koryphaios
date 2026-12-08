import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ServeChannelState, ServeStartRefusal } from '../desktop/src/shared/types'
import { createSandboxTraceGate, sandboxBlocksStart, serveAskAgentTarget, serveControl, servedUrlToLoad, serveRefusalOutcome } from '../desktop/src/renderer/src/serve-control'

const free = { sandboxEnabled: false, pending: false, stopPending: false }

test('every key the module computes exists in en.json (the i18n guard only sees literal t() keys)', () => {
  const en = JSON.parse(readFileSync(join(import.meta.dir, '..', 'desktop', 'locales', 'en.json'), 'utf-8')) as Record<string, string>
  const statuses: ServeChannelState['status'][] = ['idle', 'starting', 'ready', 'stopping', 'failed']
  const keys = new Set<string>()
  for (const status of statuses) {
    for (const sandboxEnabled of [false, true]) {
      for (const pending of [false, true]) {
        for (const stopPending of [false, true]) {
          const control = serveControl({ status, url: 'http://localhost:3000/', error: 'x' }, { sandboxEnabled, pending, stopPending })
          keys.add(control.titleKey)
          if (control.badge) keys.add(control.badge.labelKey)
        }
      }
    }
  }
  const reasons: ServeStartRefusal[] = ['dir', 'sandbox', 'config', 'refused', 'busy', 'quitting', 'failed']
  for (const reason of reasons) {
    const outcome = serveRefusalOutcome(reason)
    if (outcome.kind === 'toast') keys.add(outcome.key)
  }
  const missing = [...keys].filter((key) => !(key in en))
  expect(missing, 'serve-control keys absent from desktop/locales/en.json').toEqual([])
})

describe('serveControl', () => {
  test('idle offers start with no badge', () => {
    expect(serveControl({ status: 'idle' }, free)).toEqual({ action: 'start', disabled: false, titleKey: 'serve.start', badge: null })
    expect(serveControl(null, free).action).toBe('start')
  })

  test('starting and stopping disable the button and show their badge', () => {
    const starting = serveControl({ status: 'starting' }, free)
    expect(starting.disabled).toBe(true)
    expect(starting.action).toBeNull()
    expect(starting.badge?.kind).toBe('starting')
    const stopping = serveControl({ status: 'stopping' }, free)
    expect(stopping.disabled).toBe(true)
    expect(stopping.action).toBeNull()
    expect(stopping.badge?.kind).toBe('stopping')
  })

  test('ready offers stop and carries the served url', () => {
    const ready = serveControl({ status: 'ready', url: 'http://localhost:3000/' }, free)
    expect(ready.action).toBe('stop')
    expect(ready.disabled).toBe(false)
    expect(ready.badge).toEqual({ kind: 'ready', labelKey: 'serve.badgeReady', text: 'http://localhost:3000/' })
  })

  test('failed offers a retry and shows the error from the state, with no text when the state has none', () => {
    const failed = serveControl({ status: 'failed', error: 'exited with code 1' }, free)
    expect(failed.action).toBe('start')
    expect(failed.titleKey).toBe('serve.retry')
    expect(failed.badge).toEqual({ kind: 'failed', labelKey: 'serve.badgeFailed', text: 'exited with code 1' })
    expect(serveControl({ status: 'failed' }, free).badge).toEqual({ kind: 'failed', labelKey: 'serve.badgeFailed' })
  })

  test('sandbox mode disables starting, keeps a failed badge, and never blocks stopping a running server', () => {
    const sandboxed = { sandboxEnabled: true, pending: false, stopPending: false }
    expect(serveControl({ status: 'idle' }, sandboxed)).toEqual({ action: null, disabled: true, titleKey: 'serve.sandboxDisabled', badge: null })
    expect(serveControl({ status: 'failed', error: 'x' }, sandboxed).badge?.kind).toBe('failed')
    expect(serveControl({ status: 'failed', error: 'x' }, sandboxed).action).toBeNull()
    expect(serveControl({ status: 'ready', url: 'http://127.0.0.1:4000/' }, sandboxed).action).toBe('stop')
  })

  test('a start call awaiting approval disables the button, so a second click cannot stack a call', () => {
    const pending = { sandboxEnabled: false, pending: true, stopPending: false }
    for (const status of ['idle', 'failed'] as const) {
      const control = serveControl({ status }, pending)
      expect(control.disabled).toBe(true)
      expect(control.action).toBeNull()
      expect(control.titleKey).toBe('serve.approving')
    }
  })

  test('a stop call in flight disables the button, so a double click sends one stop', () => {
    const control = serveControl({ status: 'ready', url: 'http://localhost:3000/' }, { ...free, stopPending: true })
    expect(control.disabled).toBe(true)
    expect(control.action).toBeNull()
    expect(control.badge?.kind).toBe('stopping')
  })
})

describe('servedUrlToLoad', () => {
  const url = 'http://localhost:3000/'

  test('navigates on the transition into ready', () => {
    expect(servedUrlToLoad({ status: 'starting' }, { status: 'ready', url })).toBe(url)
    expect(servedUrlToLoad(null, { status: 'ready', url })).toBe(url)
  })

  test('a repeated ready of the same run does not navigate again', () => {
    expect(servedUrlToLoad({ status: 'ready', url }, { status: 'ready', url })).toBeNull()
  })

  test('a ready whose url changed navigates to the new one', () => {
    expect(servedUrlToLoad({ status: 'ready', url }, { status: 'ready', url: 'http://localhost:3001/' })).toBe('http://localhost:3001/')
  })

  test('no navigation without a url or outside ready', () => {
    expect(servedUrlToLoad({ status: 'starting' }, { status: 'ready' })).toBeNull()
    expect(servedUrlToLoad({ status: 'ready', url }, { status: 'stopping', url })).toBeNull()
    expect(servedUrlToLoad(null, { status: 'failed', url })).toBeNull()
  })
})

describe('serveRefusalOutcome', () => {
  test('a missing or rejected serve.json opens the declaration panel', () => {
    expect(serveRefusalOutcome('config')).toEqual({ kind: 'panel' })
  })

  test('a failed run is left to the failed badge, not toasted twice', () => {
    expect(serveRefusalOutcome('failed')).toEqual({ kind: 'badge' })
  })

  test('a refused approval and the other refusals are one-off toasts, each with its own key', () => {
    const reasons = ['dir', 'sandbox', 'refused', 'busy', 'quitting'] as const
    const keys = reasons.map((reason) => {
      const outcome = serveRefusalOutcome(reason)
      if (outcome.kind !== 'toast') throw new Error(`${reason} must be a toast, got ${outcome.kind}`)
      return outcome.key
    })
    expect(new Set(keys).size).toBe(reasons.length)
    expect(serveRefusalOutcome('refused')).toEqual({ kind: 'toast', key: 'serve.refusedApproval', variant: 'info' })
    expect(serveRefusalOutcome('sandbox')).toEqual({ kind: 'toast', key: 'serve.refusedSandbox', variant: 'error' })
  })
})

describe('serveAskAgentTarget', () => {
  const tile = (id: string, status: 'starting' | 'running' | 'exited', supervisor = false) => ({ id, status, supervisor })

  test('the docked running tile wins over a running supervisor', () => {
    expect(serveAskAgentTarget(tile('a', 'running'), [tile('a', 'running'), tile('s', 'running', true)])).toEqual({ kind: 'paired', id: 'a' })
  })

  test('without a running docked tile, the running supervisor receives the request', () => {
    expect(serveAskAgentTarget(null, [tile('w', 'running'), tile('s', 'running', true)])).toEqual({ kind: 'supervisor', id: 's' })
    expect(serveAskAgentTarget(tile('a', 'exited'), [tile('a', 'exited'), tile('s', 'running', true)])).toEqual({ kind: 'supervisor', id: 's' })
  })

  test('a supervisor that is not running, or a plain running worker, falls through to the clipboard', () => {
    expect(serveAskAgentTarget(null, [tile('s', 'starting', true), tile('w', 'running')])).toEqual({ kind: 'clipboard' })
  })
})

test('only the sandbox refusal of an otherwise startable server is recorded as sandbox-blocked', () => {
  const blocked = serveControl({ status: 'idle' }, { ...free, sandboxEnabled: true })
  expect(sandboxBlocksStart(blocked)).toBe(true)
  expect(sandboxBlocksStart(serveControl({ status: 'idle' }, free))).toBe(false)
  expect(sandboxBlocksStart(serveControl({ status: 'starting' }, { ...free, sandboxEnabled: true })), 'starting is not a sandbox refusal').toBe(false)
  expect(sandboxBlocksStart(serveControl({ status: 'ready', url: 'http://localhost:3000/' }, { ...free, sandboxEnabled: true })), 'a running server can still be stopped').toBe(false)
})

test('the sandbox trace gate fires once per entry into the blocked state, however often it is asked', () => {
  const due = createSandboxTraceGate()
  expect([due(true), due(true), due(true)]).toEqual([true, false, false])
  expect([due(false), due(false)]).toEqual([false, false])
  expect([due(true), due(true)]).toEqual([true, false])
})
