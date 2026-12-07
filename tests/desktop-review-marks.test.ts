import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { mockStore, storeMockStubs } from './_store-mock'
import {
  REVIEW_MARK_COLORS,
  regionMarkBox,
  reviewMarkColor,
  visibleRegionMarks
} from '../desktop/src/shared/review-marks.ts'
import * as realTypes from '../desktop/src/shared/types.ts'
import * as realPickPrompt from '../desktop/src/shared/pick-prompt.ts'
import * as realPickSecurity from '../desktop/src/shared/pick-security.ts'
import * as realPickShot from '../desktop/src/shared/pick-shot.ts'
import * as realPickCard from '../desktop/src/shared/pick-card.ts'
import * as realDrawStrokes from '../desktop/src/shared/draw-strokes.ts'
import * as realReviewMarks from '../desktop/src/shared/review-marks.ts'
import * as realDrawModifier from '../desktop/src/shared/draw-modifier.ts'
import * as realRecording from '../desktop/src/shared/recording.ts'
import type {
  PickAnnotation,
  PickRegion,
  ServeChannelStartResult,
  ServeChannelState
} from '../desktop/src/shared/types.ts'
// Erased at compile time: nothing of react may load before GlobalRegistrator.register().
import type { Root } from '../desktop/tests-support/react-test-harness'

const { act, React, createRoot, create } = await import('../desktop/tests-support/react-test-harness')

const PAGE = 'https://example.com/a'
const IDLE: ServeChannelState = { status: 'idle', dir: null }

// BrowserView reaches these through the tsconfig-only `@shared/*` alias, which bun does not resolve from the repo root.
mock.module('@shared/types', () => realTypes)
mock.module('@shared/pick-prompt', () => realPickPrompt)
mock.module('@shared/pick-security', () => realPickSecurity)
mock.module('@shared/pick-shot', () => realPickShot)
mock.module('@shared/pick-card', () => realPickCard)
mock.module('@shared/draw-strokes', () => realDrawStrokes)
mock.module('@shared/review-marks', () => realReviewMarks)
mock.module('@shared/draw-modifier', () => realDrawModifier)
mock.module('@shared/recording', () => realRecording)

const fakeUseDeck = create<Record<string, unknown>>(() => ({
  dict: {},
  config: { browserUrl: PAGE },
  sessions: [],
  browserPairedId: null,
  recordingSince: null,
  setBrowserPaired: () => {},
  setView: () => {},
  setSelected: () => {},
  showToast: () => {},
  setRecordingSince: () => {}
}))
mockStore({ useDeck: fakeUseDeck as never, ...storeMockStubs })

const { BrowserView } = await import('../desktop/src/renderer/src/components/BrowserView')

function region(overrides: Partial<PickRegion> = {}): PickRegion {
  return { x: 100, y: 200, width: 50, height: 40, tool: 'freehand', pageUrl: PAGE, ...overrides }
}

function regionAnnotation(id: string, r: PickRegion): PickAnnotation {
  return { id, comment: '', intent: 'change', priority: 'suggestion', region: r }
}

function pickAnnotation(id: string): PickAnnotation {
  return {
    id,
    comment: '',
    intent: 'change',
    priority: 'suggestion',
    pick: { tagName: 'div', selectors: [], classes: [], width: 1, height: 1, pageUrl: PAGE } as never
  }
}

test('eight consecutive indices give eight distinct colours and index 8 cycles to index 0', () => {
  const colors = Array.from({ length: 8 }, (_, i) => reviewMarkColor(i))
  expect(new Set(colors).size).toBe(8)
  expect(reviewMarkColor(8)).toBe(reviewMarkColor(0))
  expect(REVIEW_MARK_COLORS).toHaveLength(8)
})

test('regionMarkBox shifts by pin scroll minus current scroll', () => {
  const box = regionMarkBox(region({ scrollX: 10, scrollY: 300 }), { x: 4, y: 100 })
  expect(box).toEqual({ x: 106, y: 400, width: 50, height: 40 })
})

test('regionMarkBox gives a region without scroll fields zero pin offset', () => {
  const box = regionMarkBox(region(), { x: 0, y: 30 })
  expect(box.x).toBe(100)
  expect(box.y).toBe(170)
})

test('visibleRegionMarks drops other pages and element picks but keeps full-list numbering', () => {
  const list = [
    pickAnnotation('p'),
    regionAnnotation('r1', region()),
    regionAnnotation('other', region({ pageUrl: 'https://example.com/b' })),
    regionAnnotation('r2', region({ tool: 'circle' }))
  ]
  const marks = visibleRegionMarks(list, PAGE, { x: 0, y: 0 })
  expect(marks.map((m) => m.id)).toEqual(['r1', 'r2'])
  expect(marks.map((m) => m.n)).toEqual([2, 4])
  expect(marks[0]!.color).toBe(reviewMarkColor(1))
  expect(marks[1]!.color).toBe(reviewMarkColor(3))
  expect(marks[1]!.tool).toBe('circle')
})

const PANEL_LIST: PickAnnotation[] = [
  regionAnnotation('r0', region({ x: 10 })),
  pickAnnotation('p1'),
  regionAnnotation('r2', region({ x: 70, tool: 'circle' })),
  regionAnnotation('r3', region({ x: 130 }))
]

let container: HTMLDivElement
let root: Root
let cards: HTMLElement[]

beforeAll(async () => {
  ;(window as unknown as { api: unknown }).api = {
    getBrowserPreloadPath: async () => 'C:/deck/preload.js',
    loadReview: async () => ({ version: realTypes.REVIEW_STATE_VERSION, pageUrl: PAGE, annotations: PANEL_LIST }),
    saveReview: async () => {},
    clearReview: async () => {},
    reportError: () => {},
    serveStatus: async () => IDLE,
    onServeChanged: () => () => {},
    serveStart: async () => ({ ok: false, reason: 'busy', message: '', state: IDLE }),
    serveStop: async () => IDLE
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(BrowserView, { active: true }))
  })
  await act(async () => {
    await Promise.resolve()
  })
  cards = Array.from(container.querySelectorAll<HTMLElement>('.annotate-row'))
})

afterAll(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  await GlobalRegistrator.unregister()
})

function cardColor(card: HTMLElement): string {
  return card.style.getPropertyValue('--mark-color')
}

test('the review panel renders one card per restored annotation, picks included', () => {
  expect(cards).toHaveLength(PANEL_LIST.length)
})

test('each review card is headed by its 1-based position in the whole review', () => {
  const numbers = cards.map((c) => c.querySelector('.annotate-row-mark')?.textContent)
  expect(numbers, 'card i must show i + 1, the number formatAnnotationsReport gives that annotation').toEqual(
    PANEL_LIST.map((_, i) => String(i + 1))
  )
})

test('each review card carries the palette colour of its own position', () => {
  expect(
    cards.map(cardColor),
    'card i must take REVIEW_MARK_COLORS[i]; a shifted index or one colour for all breaks this'
  ).toEqual(PANEL_LIST.map((_, i) => REVIEW_MARK_COLORS[i] as string))
})

test('two consecutive review cards never share a colour', () => {
  const colors = cards.map(cardColor)
  colors.slice(1).forEach((color, i) => {
    expect(color, `cards ${i + 1} and ${i + 2} must differ`).not.toBe(colors[i])
  })
})

test('a region card has the same number and colour as its stroke mark drawn over the page', () => {
  const marks = Array.from(container.querySelectorAll('svg.review-marks g'))
  const regionsOnPage = PANEL_LIST.filter((a) => a.region?.pageUrl === PAGE).length
  expect(regionsOnPage, 'the fixture must pin at least one region, or the loop below asserts nothing').toBeGreaterThan(0)
  expect(marks, 'one stroke mark per region pinned on the current page; a pick has none').toHaveLength(regionsOnPage)
  for (const mark of marks) {
    const n = mark.querySelector('.review-mark-n')?.textContent ?? ''
    const card = cards[Number(n) - 1]
    expect(card, `a card at position ${n} must exist for the mark numbered ${n}`).toBeDefined()
    expect(mark.querySelector('circle')?.getAttribute('fill'), `mark ${n} and its card must share one colour`).toBe(
      cardColor(card!)
    )
  }
})

const SERVED = 'http://127.0.0.1:4321/'
const READY: ServeChannelState = { status: 'ready', url: SERVED, port: 4321, dir: 'C:/proj' }

interface ServeMount {
  container: HTMLDivElement
  root: Root
  calls: { start: number; stop: number; unsubscribed: number }
  loads: string[]
  toasts: [string, string | undefined][]
  emit(state: ServeChannelState): Promise<void>
  readyWebview(): Promise<void>
  click(): Promise<void>
  unmount(): Promise<void>
}

async function mountServe(opts: {
  status?: ServeChannelState
  preload?: Promise<string>
  start?: () => Promise<ServeChannelStartResult>
  stop?: () => Promise<ServeChannelState>
}): Promise<ServeMount> {
  const calls = { start: 0, stop: 0, unsubscribed: 0 }
  const loads: string[] = []
  const toasts: [string, string | undefined][] = []
  let listener: ((state: ServeChannelState) => void) | null = null
  const preload = opts.preload ?? Promise.resolve('C:/deck/preload.js')
  const status = Promise.resolve(opts.status ?? IDLE)
  await act(async () => {
    fakeUseDeck.setState({ showToast: (key: string, variant?: string) => toasts.push([key, variant]) })
  })
  ;(window as unknown as { api: unknown }).api = {
    getBrowserPreloadPath: () => preload,
    loadReview: async () => ({ version: realTypes.REVIEW_STATE_VERSION, pageUrl: PAGE, annotations: [] }),
    saveReview: async () => {},
    clearReview: async () => {},
    reportError: () => {},
    setConfig: async () => {},
    serveStatus: () => status,
    onServeChanged: (cb: (state: ServeChannelState) => void) => {
      listener = cb
      return () => {
        calls.unsubscribed++
        listener = null
      }
    },
    serveStart: () => {
      calls.start++
      return opts.start ? opts.start() : new Promise(() => {})
    },
    serveStop: () => {
      calls.stop++
      return opts.stop ? opts.stop() : new Promise(() => {})
    }
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const r = createRoot(host)
  await act(async () => {
    r.render(React.createElement(BrowserView, { active: true }))
    await status
    if (!opts.preload) await preload
    await Promise.resolve()
  })
  const serveButton = (): HTMLButtonElement => {
    const button = Array.from(host.querySelectorAll<HTMLButtonElement>('.browser-toolbar button')).find((b) =>
      b.title.startsWith('serve.')
    )
    if (!button) throw new Error('the serve button must be in the browser toolbar')
    return button
  }
  return {
    container: host,
    root: r,
    calls,
    loads,
    toasts,
    emit: async (state) => {
      await act(async () => {
        listener?.(state)
      })
    },
    readyWebview: async () => {
      const wv = host.querySelector('webview') as (HTMLElement & { loadURL?: unknown }) | null
      if (!wv) throw new Error('the webview must exist once the preload path resolved')
      wv.loadURL = async (url: string) => {
        loads.push(url)
      }
      await act(async () => {
        wv.dispatchEvent(new Event('dom-ready'))
      })
    },
    click: async () => {
      await act(async () => {
        serveButton().click()
        await Promise.resolve()
      })
    },
    unmount: async () => {
      await act(async () => {
        r.unmount()
      })
      host.remove()
    }
  }
}

test('hydration adopts a server already running without navigating the page', async () => {
  const m = await mountServe({ status: READY })
  try {
    await m.readyWebview()
    expect(m.loads, 'a renderer reload must not pull the page to the served url').toEqual([])
    expect(m.container.querySelector('.browser-serve-badge.is-ready')).not.toBeNull()
  } finally {
    await m.unmount()
  }
})

test('a serve:changed into ready loads the exact url main reports, once', async () => {
  const m = await mountServe({})
  try {
    await m.readyWebview()
    await m.emit(READY)
    await m.emit(READY)
    expect(m.loads, 'one load, of the url carried by serve:changed').toEqual([SERVED])
    expect(m.container.querySelector<HTMLInputElement>('.browser-url')?.value).toBe(SERVED)
  } finally {
    await m.unmount()
  }
})

test('a ready that arrives before the webview exists is loaded once the webview is dom-ready', async () => {
  let resolvePreload: (path: string) => void = () => {}
  const preload = new Promise<string>((resolve) => {
    resolvePreload = resolve
  })
  const m = await mountServe({ preload })
  try {
    expect(m.container.querySelector('webview'), 'the webview waits for its preload path').toBeNull()
    await m.emit(READY)
    await act(async () => {
      resolvePreload('C:/deck/preload.js')
      await preload
    })
    await m.readyWebview()
    expect(m.loads).toEqual([SERVED])
  } finally {
    await m.unmount()
  }
})

const READY_EXITS: [string, ServeChannelState][] = [
  ['starting', { status: 'starting', dir: 'C:/proj' }],
  ['stopping', { ...READY, status: 'stopping' }],
  ['failed', { status: 'failed', error: 'exited with code 1', dir: 'C:/proj' }],
  ['idle', IDLE],
  ['ready without url', { status: 'ready', dir: 'C:/proj' }]
]

test.each(READY_EXITS)('a ready left for %s before the webview is dom-ready never loads the queued url', async (_label, exit) => {
  let resolvePreload: (path: string) => void = () => {}
  const preload = new Promise<string>((resolve) => {
    resolvePreload = resolve
  })
  const m = await mountServe({ preload })
  try {
    await m.emit(READY)
    await m.emit(exit)
    await act(async () => {
      resolvePreload('C:/deck/preload.js')
      await preload
    })
    await m.readyWebview()
    expect(m.loads, 'a url queued while ready must not survive the server leaving ready').toEqual([])
  } finally {
    await m.unmount()
  }
})

test('the state returned by serveStart is applied even when no serve:changed follows', async () => {
  const m = await mountServe({ start: async () => ({ ok: true, dir: 'C:/proj', state: READY }) })
  try {
    await m.readyWebview()
    await m.click()
    expect(m.loads).toEqual([SERVED])
  } finally {
    await m.unmount()
  }
})

test('a double click while the start call is pending sends one start', async () => {
  const m = await mountServe({})
  try {
    await m.click()
    await m.click()
    expect(m.calls.start).toBe(1)
  } finally {
    await m.unmount()
  }
})

test('a double click while the stop call is pending sends one stop', async () => {
  const m = await mountServe({ status: READY })
  try {
    await m.click()
    await m.click()
    expect(m.calls.stop).toBe(1)
  } finally {
    await m.unmount()
  }
})

test('unmounting the view unsubscribes from serve:changed', async () => {
  const m = await mountServe({})
  await m.unmount()
  expect(m.calls.unsubscribed).toBe(1)
})

test('the declaration panel shows after a config refusal and is cleared by the next attempt, whatever its outcome', async () => {
  const results: ServeChannelStartResult[] = [
    { ok: false, reason: 'config', message: 'serve.json: missing', state: IDLE },
    { ok: false, reason: 'busy', message: 'busy', state: IDLE }
  ]
  const m = await mountServe({ start: async () => results.shift()! })
  try {
    await m.click()
    expect(m.container.querySelector('.browser-serve-panel')?.textContent).toContain('serve.json: missing')
    await m.click()
    expect(m.container.querySelector('.browser-serve-panel'), 'a busy refusal must not leave the stale panel').toBeNull()
    expect(m.toasts).toContainEqual(['serve.refusedBusy', 'error'])
  } finally {
    await m.unmount()
  }
})

test('asking an agent with no docked agent toasts the copy only once the clipboard accepted it', async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  let outcome: 'accept' | 'reject' = 'reject'
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => (outcome === 'accept' ? Promise.resolve() : Promise.reject(new Error('denied'))) }
  })
  const m = await mountServe({ start: async () => ({ ok: false, reason: 'config', message: 'missing', state: IDLE }) })
  const askAgent = async (): Promise<void> => {
    await act(async () => {
      Array.from(m.container.querySelectorAll<HTMLButtonElement>('.browser-serve-panel button'))
        .find((b) => b.textContent === 'serve.askAgent')!
        .click()
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  try {
    await m.click()
    await askAgent()
    expect(m.toasts).toContainEqual(['browser.clipboardFailed', 'error'])
    expect(m.toasts.map(([key]) => key)).not.toContain('serve.askAgentCopied')
    outcome = 'accept'
    await askAgent()
    expect(m.toasts).toContainEqual(['serve.askAgentCopied', 'info'])
  } finally {
    await m.unmount()
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else delete (navigator as unknown as { clipboard?: unknown }).clipboard
  }
})
