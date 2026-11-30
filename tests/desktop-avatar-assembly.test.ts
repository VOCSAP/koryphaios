import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readAvatarAppearance,
  writeAvatarAppearance,
  type AvatarAppearance
} from '../desktop/src/main/avatar-appearance.ts'
import { assembleAvatar, followAvatarScreens } from '../desktop/src/main/avatar-assembly.ts'
import type { AvatarBrowserWindow, AvatarViewIpcHandler } from '../desktop/src/main/avatar-window.ts'
import type { AvatarGeometry } from '../desktop/src/main/avatar-window-state.ts'
import { AVATAR_VIEW_CHANNELS, type AvatarViewState } from '../desktop/src/shared/avatar-view.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kory-avatar-assembly-'))
  dirs.push(dir)
  return dir
}

const MAIN = { id: '1', workArea: { x: 0, y: 0, width: 1000, height: 800 } }
const LEFT = { id: '2', workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }
const GEOMETRY: AvatarGeometry = { displays: [MAIN] }

class MiniWindow implements AvatarBrowserWindow {
  destroyed = false
  readonly sent: AvatarViewState[] = []
  readonly positions: [number, number][] = []
  readonly calls: string[] = []
  private readonly listeners = new Map<string, (...args: unknown[]) => void>()
  readonly webContents = {
    mainFrame: {},
    send: (_channel: string, payload: AvatarViewState): void => {
      this.sent.push(payload)
    },
    setWindowOpenHandler: (): void => {},
    on: (event: string, listener: (...args: unknown[]) => void): void => {
      this.listeners.set(`web:${event}`, listener)
    }
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, listener)
  }

  emit(event: string): boolean {
    let prevented = false
    this.listeners.get(event)?.({ preventDefault: () => { prevented = true } })
    return prevented
  }

  crash(): void {
    this.listeners.get('web:render-process-gone')?.()
  }

  destroy(): void {
    this.destroyed = true
    this.emit('closed')
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  hide(): void {
    this.calls.push('hide')
  }

  loadFile(): Promise<unknown> {
    return Promise.resolve()
  }

  setAlwaysOnTop(): void {}
  setIgnoreMouseEvents(): void {}

  setPosition(x: number, y: number): void {
    this.positions.push([x, y])
  }

  private size: [number, number] = [0, 0]

  setSize(width: number, height: number): void {
    this.size = [width, height]
  }

  setContentSize(width: number, height: number): void {
    this.size = [width, height]
  }

  getSize(): number[] {
    return [...this.size]
  }

  onShow: (() => void) | null = null

  showInactive(): void {
    this.calls.push('show')
    this.onShow?.()
  }

  moveTop(): void {}
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function setup(
  options: { geometry?: AvatarGeometry; seed?: AvatarAppearance; locale?: 'en' | 'fr'; localUnread?: () => number | undefined; now?: number } = {}
) {
  let clock = options.now ?? 1_000
  const announced: ReturnType<ReturnType<typeof assembleAvatar>['notificationPresentation']>[] = []
  const shown: ReturnType<ReturnType<typeof assembleAvatar>['notificationPresentation']>[] = []
  const dir = tempDir()
  const file = join(dir, 'avatar-appearance.json')
  const target = { file }
  if (options.seed) writeAvatarAppearance(file, options.seed, { reportError: () => {} })
  const reports: string[] = []
  const gestures: string[] = []
  const reportError = (_scope: string, message: string): void => {
    reports.push(message)
  }
  const handlers = new Map<string, AvatarViewIpcHandler>()
  const windows: MiniWindow[] = []
  const timers: { delay: number; callback: () => void; active: boolean }[] = []
  let dark = true
  let reads = 0
  const startupAppearance = (() => {
    reads += 1
    return readAvatarAppearance(file, { reportError })
  })()
  const assembly = assembleAvatar({
    ipc: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: (channel) => { handlers.delete(channel) } },
    available: true,
    preload: 'avatar-preload.js',
    html: 'avatar.html',
    createWindow: () => {
      const window = new MiniWindow()
      window.onShow = () => shown.push(assembly.notificationPresentation())
      windows.push(window)
      return window
    },
    appearance: startupAppearance,
    writeSnapshot: (snapshot) => writeAvatarAppearance(target.file, snapshot, { reportError }),
    geometry: () => options.geometry ?? GEOMETRY,
    theme: () => (dark ? 'dark' : 'light'),
    locale: options.locale ?? 'fr',
    now: () => clock,
    onNotificationAvailabilityChanged: () => announced.push(assembly.notificationPresentation()),
    localUnread: () => options.localUnread?.(),
    reportError,
    gesture: (kind) => { gestures.push(kind) },
    setTimeout: (callback, delay) => {
      const timer = { delay, callback, active: true }
      timers.push(timer)
      return timer
    },
    clearTimeout: (handle) => {
      ;(handle as { active: boolean }).active = false
    }
  })
  const invoke = (channel: string, window: MiniWindow, ...args: unknown[]): Promise<unknown> =>
    Promise.resolve(handlers.get(channel)!({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ...args))
  const fire = (delay: number): void => {
    const timer = [...timers].reverse().find((candidate) => candidate.active && candidate.delay === delay)
    if (!timer) throw new Error(`no ${delay} ms timer`)
    timer.active = false
    timer.callback()
  }
  const open = async (): Promise<MiniWindow> => {
    assembly.controller.dispatch({ kind: 'ShowRequested' })
    await flush()
    return windows[windows.length - 1]!
  }
  const stored = (): AvatarAppearance => JSON.parse(readFileSync(target.file, 'utf8')) as AvatarAppearance
  return {
    assembly,
    file,
    target,
    dir,
    reports,
    gestures,
    handlers,
    windows,
    timers,
    announced,
    shown,
    setNow: (value: number) => { clock = value },
    invoke,
    fire,
    open,
    stored,
    reads: () => reads,
    setDark: (value: boolean) => { dark = value }
  }
}

function seed(patch: Partial<AvatarAppearance> = {}): AvatarAppearance {
  return {
    version: 1,
    visible: true,
    alwaysOnTop: true,
    positionLocked: false,
    size: 'm',
    frame: 'normal',
    idleOpacity: 1,
    motion: 'continuous',
    bubbleExpanded: false,
    sound: true,
    dndUntil: null,
    dndChoice: null,
    positions: {},
    ...patch
  }
}

describe('Avatar assembly', () => {
  test('creates no window and registers the four view channels until an explicit Show', () => {
    const s = setup()
    expect(s.windows).toHaveLength(0)
    expect([...s.handlers.keys()].sort()).toEqual(Object.values(AVATAR_VIEW_CHANNELS).filter((channel) => channel !== AVATAR_VIEW_CHANNELS.state).sort())
    s.assembly.dispose()
    expect(s.handlers.size).toBe(0)
  })

  test('forwards a validated gesture from the current Avatar window', async () => {
    const s = setup()
    const window = await s.open()

    await s.invoke(AVATAR_VIEW_CHANNELS.gesture, window, 'single')
    expect(s.gestures).toEqual(['single'])

    await s.invoke(AVATAR_VIEW_CHANNELS.gesture, window, 'double')
    expect(s.gestures).toEqual(['single'])
  })

  test('a double-click outside attention neither hides the Avatar nor focuses a Deck', async () => {
    const s = setup()
    const window = await s.open()

    await s.invoke(AVATAR_VIEW_CHANNELS.gesture, window, 'double')

    expect(s.assembly.controller.snapshot().appearance.visible).toBe(true)
    expect(existsSync(s.target.file)).toBe(false)
    expect(window.destroyed).toBe(false)
    expect(s.gestures).toEqual([])
  })

  test('a double-click while a Deck waits on the operator is forwarded, without hiding the Avatar', async () => {
    const s = setup()
    const window = await s.open()
    s.assembly.state.receiveSnapshot({
      identity: { deckRunId: 'deck-run-1', broker_url: 'http://127.0.0.1:7899' },
      counters: { working: 0, idle: 0, unknown: 0, waiting: 1, exited: 0, rateLimited: 0, background: 0 },
      unread: 0
    })

    await s.invoke(AVATAR_VIEW_CHANNELS.gesture, window, 'double')

    expect(s.gestures).toEqual(['double'])
    expect(s.assembly.controller.snapshot().appearance.visible).toBe(true)
  })

  test('a double-click is forwarded while a Deck waits even if another Deck shows the panne face', async () => {
    const s = setup()
    const window = await s.open()
    const counters = { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0 }
    s.assembly.state.receiveSnapshot({
      identity: { deckRunId: 'deck-waiting', broker_url: 'http://127.0.0.1:7899' },
      counters: { ...counters, waiting: 1 },
      unread: 0
    })
    s.assembly.state.receiveSnapshot({ identity: { deckRunId: 'deck-down', broker_url: 'http://127.0.0.1:7900' }, counters, unread: 0 })
    s.assembly.state.setBrokerReachable('http://127.0.0.1:7900', false)
    expect(s.assembly.state.summary().face).toBe('panne')

    await s.invoke(AVATAR_VIEW_CHANNELS.gesture, window, 'double')

    expect(s.gestures).toEqual(['double'])
  })

  test('the persisted file is a pure output: tampering with it mid-run is overwritten, never merged back', async () => {
    const s = setup()
    const window = await s.open()
    writeFileSync(s.file, JSON.stringify({ ...seed(), visible: false, positionLocked: true, idleOpacity: 0.2 }))

    s.assembly.controller.dispatch({ kind: 'AppearanceChanged', patch: { motion: 'none' } })

    expect(s.stored()).toMatchObject({ visible: true, positionLocked: false, idleOpacity: 1, motion: 'none' })
    expect(s.assembly.controller.snapshot().appearance).toMatchObject({ visible: true, positionLocked: false, idleOpacity: 1 })
    expect(s.reads()).toBe(1)
    expect(window.destroyed).toBe(false)
  })

  test('a user close writes visible:false and the real IPC handler then refuses the move, with nothing moved or stored', async () => {
    const s = setup()
    const window = await s.open()

    expect(window.emit('close')).toBe(true)

    expect(s.stored().visible).toBe(false)
    await expect(s.invoke(AVATAR_VIEW_CHANNELS.setPosition, window, 30, 40)).rejects.toThrow('Avatar is hidden')
    expect(window.positions.slice(1)).toEqual([])
    expect(s.stored().positions).toEqual({})
  })

  test('an applied P1 is stored after hide while a refused P2 never is', async () => {
    const s = setup()
    const window = await s.open()
    await s.invoke(AVATAR_VIEW_CHANNELS.setPosition, window, 100, 200)
    s.fire(16)
    s.assembly.controller.dispatch({ kind: 'HideRequested' })
    await expect(s.invoke(AVATAR_VIEW_CHANNELS.setPosition, window, 400, 400)).rejects.toThrow('Avatar is hidden')
    s.fire(500)

    expect(s.stored()).toMatchObject({ visible: false, positions: { '1': { workArea: MAIN.workArea, x: 100, y: 200 } } })
    expect(window.positions.slice(1)).toEqual([[100, 200]])
  })

  test('a disk failure keeps the preference and the position debt, then the next change writes both', async () => {
    const s = setup()
    const window = await s.open()
    await s.invoke(AVATAR_VIEW_CHANNELS.setPosition, window, 100, 200)
    s.fire(16)
    const good = s.target.file
    s.target.file = join(good, 'blocked', 'avatar-appearance.json')
    writeFileSync(good, '{}')

    s.assembly.controller.dispatch({ kind: 'HideRequested' })

    expect(s.assembly.controller.snapshot().appearance.visible).toBe(false)
    expect(s.reports.some((message) => message.startsWith('cannot write'))).toBe(true)
    s.target.file = good
    s.assembly.controller.dispatch({ kind: 'LockChanged', value: true })
    expect(s.stored()).toMatchObject({ visible: false, positionLocked: true, positions: { '1': { x: 100, y: 200 } } })
  })

  test('a position on a negative-coordinate screen is restored on the first window and again on the next one', async () => {
    const saved = seed({ positions: { '2': { workArea: LEFT.workArea, x: -1800, y: 100 } } })
    const s = setup({ geometry: { displays: [MAIN, LEFT] }, seed: saved })
    const g1 = await s.open()
    expect(g1.positions).toEqual([[-1800, 100]])

    s.assembly.controller.dispatch({ kind: 'ReloadRequested' })
    await flush()
    const g2 = s.windows[1]!
    expect(g2.positions).toEqual([[-1800, 100]])
    expect(s.stored().positions['2']).toEqual({ workArea: LEFT.workArea, x: -1800, y: 100 })
  })

  test('move, renderer crash, Show: the next window gets the same position', async () => {
    const s = setup()
    const g1 = await s.open()
    await s.invoke(AVATAR_VIEW_CHANNELS.setPosition, g1, 123, 234)
    s.fire(16)
    s.fire(500)
    g1.crash()
    await flush()
    expect(s.windows).toHaveLength(1)
    expect(g1.destroyed).toBe(true)

    const g2 = await s.open()
    expect(g2).not.toBe(g1)
    expect(g2.positions).toEqual([[123, 234]])
    expect(s.stored().positions['1']).toEqual({ workArea: MAIN.workArea, x: 123, y: 234 })
  })

  test('the Tray summary and the window envelope come from one A1 summary per refresh', async () => {
    const s = setup()
    const window = await s.open()
    let summaries = 0
    const summary = s.assembly.state.summary.bind(s.assembly.state)
    s.assembly.state.summary = () => {
      summaries += 1
      return summary()
    }

    const traySummary = s.assembly.traySummary()

    expect(summaries).toBe(1)
    expect(traySummary).toBe(window.sent.at(-1)!.summary)
  })

  test('the Tray summary follows the local unread count the assembly was given, not the unread the Deck announced', async () => {
    let local: number | undefined = 0
    const s = setup({ localUnread: () => local })
    await s.open()
    const deck = { deckRunId: 'deck-1', broker_url: 'http://127.0.0.1:7899' }
    s.assembly.state.receiveSnapshot({
      identity: deck,
      counters: { working: 0, idle: 0, unknown: 0, waiting: 0, exited: 0, rateLimited: 0, background: 0 },
      unread: 4
    })

    expect(s.assembly.traySummary()).toMatchObject({ unread: 0, decks: [{ unread: 0 }] })
    local = 2
    expect(s.assembly.traySummary()).toMatchObject({ unread: 2, face: 'courrier', decks: [{ unread: 2 }] })
    local = undefined
    expect(s.assembly.traySummary().unread, 'a Deck on the legacy counter keeps what it announced').toBe(4)
  })

  test('the locale given to the assembly is the one the projection speaks', async () => {
    const en = setup({ locale: 'en' })
    const fr = setup({ locale: 'fr' })
    await en.open()
    await fr.open()

    const english = en.assembly.traySummary().faceCopy
    const french = fr.assembly.traySummary().faceCopy

    expect(french.title, 'two locales must not project the same copy').not.toBe(english.title)
    expect(english).toEqual({ title: 'No Deck attached', ariaLabel: 'Koryphaios avatar: No Deck attached' })
    expect(french).toEqual({ title: 'Aucun Deck attaché', ariaLabel: 'Avatar Koryphaios : Aucun Deck attaché' })
  })

  test('the theme and the Do Not Disturb choice flow through the machine to the window and the file', async () => {
    const s = setup()
    const window = await s.open()

    s.setDark(false)
    s.assembly.themeChanged()
    s.assembly.chooseDnd('30m')

    expect(window.sent.at(-1)!.presentation).toMatchObject({ theme: 'light', dndActive: true })
    expect(s.assembly.trayDnd()).toEqual({ choice: '30m', until: 1_000 + 30 * 60_000 })
    expect(s.stored()).toMatchObject({ dndChoice: '30m', dndUntil: 1_000 + 30 * 60_000 })
  })

  test('a screen topology change hands the freshly read geometry to the machine', async () => {
    const options: { geometry: AvatarGeometry } = { geometry: GEOMETRY }
    const s = setup(options)
    await s.open()
    const wider: AvatarGeometry = { displays: [MAIN, { id: '2', workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }] }
    options.geometry = wider

    expect(s.assembly.controller.snapshot().geometry, 'the geometry is read again only on a topology event').toEqual(GEOMETRY)
    s.assembly.geometryChanged()
    expect(s.assembly.controller.snapshot().geometry).toEqual(wider)
  })

  test('each of the three display events triggers a geometry refresh, and stopping detaches all three', () => {
    const source = new EventEmitter()
    const seen: string[] = []
    let current = ''
    const stop = followAvatarScreens(source, () => seen.push(current))

    for (const event of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
      current = event
      source.emit(event, {}, {})
    }
    expect(seen).toEqual(['display-added', 'display-removed', 'display-metrics-changed'])

    stop()
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
      expect(source.listenerCount(event), `${event} still has a listener after stop`).toBe(0)
      source.emit(event, {}, {})
    }
    expect(seen).toHaveLength(3)
  })

  test('dispose flushes the applied position, destroys the window and unregisters the handlers', async () => {
    const s = setup()
    const window = await s.open()
    await s.invoke(AVATAR_VIEW_CHANNELS.setPosition, window, 100, 200)
    s.fire(16)

    s.assembly.dispose()

    expect(window.destroyed).toBe(true)
    expect(s.handlers.size).toBe(0)
    expect(s.stored().positions['1']).toEqual({ workArea: MAIN.workArea, x: 100, y: 200 })
  })
})

describe('Avatar notification presentation', () => {
  const live = (s: ReturnType<typeof setup>, delay: number) => s.timers.filter((timer) => timer.active && timer.delay === delay)

  test('a loading or promoting window is not a ready mask, only a settled one is', async () => {
    const s = setup()
    s.assembly.controller.dispatch({ kind: 'ShowRequested' })
    expect(s.assembly.notificationPresentation()).toEqual({ maskReady: false, maskVisible: true, rendererAlive: false, dndActive: false })

    await flush()
    expect(s.assembly.controller.snapshot().lifecycle.kind).toBe('ready')
    expect(s.assembly.notificationPresentation()).toEqual({ maskReady: true, maskVisible: true, rendererAlive: true, dndActive: false })
    expect(s.shown.length, 'the native show ran while the window was promoting').toBeGreaterThan(0)
    expect(s.shown.every((reading) => reading.maskReady === false && reading.rendererAlive === false)).toBe(true)
  })

  test('a renderer crash is announced at once and drops the mask and the renderer, with no timer fired', async () => {
    const s = setup()
    const window = await s.open()
    expect(s.announced.at(-1)).toMatchObject({ maskReady: true, rendererAlive: true })
    const before = s.announced.length

    window.crash()

    expect(s.announced.length).toBeGreaterThan(before)
    expect(s.announced.at(-1)).toMatchObject({ maskReady: false, rendererAlive: false })
    expect(s.assembly.notificationPresentation()).toMatchObject({ maskReady: false, rendererAlive: false })
  })

  test('hiding the mask is announced with maskVisible false while the window stays a ready one', async () => {
    const s = setup()
    await s.open()

    s.assembly.controller.dispatch({ kind: 'HideRequested' })

    expect(s.announced.at(-1)).toMatchObject({ maskVisible: false, maskReady: true, rendererAlive: true })
  })

  test('an unchanged reading is not announced again', async () => {
    const s = setup()
    await s.open()
    const before = s.announced.length

    s.assembly.controller.dispatch({ kind: 'RefreshRequested' })
    s.assembly.controller.dispatch({ kind: 'PointerChanged', inside: true })

    expect(s.announced).toHaveLength(before)
  })

  test('a Do-not-disturb window already running at startup arms one timer, and its end is announced when that timer fires', () => {
    const s = setup({ seed: seed({ dndUntil: 61_000, dndChoice: '30m' }) })
    expect(s.assembly.notificationPresentation().dndActive).toBe(true)
    expect(live(s, 60_000)).toHaveLength(1)

    s.setNow(61_000)
    s.fire(60_000)

    expect(s.assembly.notificationPresentation().dndActive).toBe(false)
    expect(s.announced.at(-1)).toMatchObject({ dndActive: false })
    expect(live(s, 60_000)).toHaveLength(0)
  })

  test('a new Do-not-disturb choice replaces the timer, and the callback of the old deadline neither re-arms nor announces', () => {
    const s = setup()
    s.assembly.chooseDnd('30m')
    const old = live(s, 1_800_000)[0]!
    s.assembly.chooseDnd('1h')
    const current = live(s, 3_600_000)[0]!
    expect(old.active).toBe(false)
    const announced = s.announced.length

    old.callback()

    expect(current.active, 'the timer of the current deadline survives a late callback of the old one').toBe(true)
    expect(live(s, 3_600_000), 'a late callback of the old deadline arms no second timer').toHaveLength(1)
    expect(s.announced).toHaveLength(announced)
    expect(s.assembly.notificationPresentation().dndActive).toBe(true)

    s.setNow(3_601_000)
    s.fire(3_600_000)
    expect(s.assembly.notificationPresentation().dndActive).toBe(false)
  })

  test('a Do-not-disturb deadline beyond the native timer limit is capped and re-armed for the rest, announcing nothing meanwhile', () => {
    const limit = 2_147_483_647
    const s = setup({ seed: seed({ dndUntil: 1_000 + 3_000_000_000, dndChoice: 'tomorrow' }) })
    expect(live(s, limit)).toHaveLength(1)
    const announced = s.announced.length

    s.setNow(1_000 + limit)
    s.fire(limit)

    expect(live(s, 3_000_000_000 - limit)).toHaveLength(1)
    expect(s.assembly.notificationPresentation().dndActive).toBe(true)
    expect(s.announced).toHaveLength(announced)
  })

  test('disposing the assembly cancels the Do-not-disturb timer', () => {
    const s = setup({ seed: seed({ dndUntil: 61_000, dndChoice: '30m' }) })
    expect(live(s, 60_000)).toHaveLength(1)

    s.assembly.dispose()

    expect(live(s, 60_000)).toHaveLength(0)
  })
})
