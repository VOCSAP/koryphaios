import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DESKTOP = join(import.meta.dir, "..", "desktop");
const ELECTRON_PACKAGE = join(DESKTOP, "node_modules", "electron");
const ELECTRON_READY = existsSync(join(ELECTRON_PACKAGE, "path.txt"));
const LINUX = process.platform === "linux";
const PROBE_DEADLINE_MS = 120_000;
const slash = (path: string): string => path.replace(/\\/g, "/");

const ENTRY = `
import { React, act, createRoot } from ${JSON.stringify(slash(join(DESKTOP, "tests-support", "react-test-harness.ts")))}
import { useDeck } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "store.ts")))}
import { MobileAgents } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "components", "MobileAgents.tsx")))}
import { HomeView } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "components", "HomeView.tsx")))}
import { KeyBar } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "components", "KeyBar.tsx")))}
import { getTerminal } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "terminal-registry.ts")))}

const w = window as any
w.__term = (id: string) => getTerminal(id)
const session = (id: string) => ({ id, name: id, cwd: 'C:/', status: 'running', windowsPty: null })
w.__state = () => ({ selectedId: useDeck.getState().selectedId, maximizedId: useDeck.getState().maximizedId })
w.__setMobile = (mobile: boolean): void => {
  useDeck.setState({ mobile })
  document.getElementById('app')!.className = mobile ? 'app app-mobile' : 'app'
}
w.__setFontSize = (fontSize: number): void => {
  act(() => useDeck.setState({ config: { ...useDeck.getState().config!, fontSize } }))
}
w.__mount = (mobile: boolean): void => {
  useDeck.setState({
    config: { ...(useDeck.getState().config ?? {}), fontSize: 13, theme: 'dark' },
    sessions: [session('s1'), session('s2')],
    selectedId: 's1'
  } as any)
  w.__setMobile(mobile)
  const root = createRoot(document.getElementById('slot')!)
  root.render(React.createElement(MobileAgents))
  w.__unmount = () => root.unmount()
}
// The home view as App lays it out on the phone: the supervisor terminal, then
// its key bar.
w.__mountHome = (): void => {
  useDeck.setState({
    config: { ...(useDeck.getState().config ?? {}), fontSize: 13, theme: 'dark' },
    sessions: [{ ...session('sup'), supervisor: true }],
    selectedId: null
  } as any)
  w.__setMobile(true)
  const root = createRoot(document.getElementById('slot')!)
  root.render(
    React.createElement(React.Fragment, null,
      React.createElement('div', { className: 'mview mview-home' }, React.createElement(HomeView, { active: true })),
      React.createElement('div', { className: 'mview-homekeys' }, React.createElement(KeyBar, { sessionId: 'sup' })))
  )
  w.__unmountHome = () => root.unmount()
}
`;

// The Deck's own CSS keeps every ancestor of the terminal overflow:hidden, so
// nothing could chain a fling to the page and the boundary check would pass
// with or without the containment. The body is made scrollable on purpose.
const PAGE = `<!doctype html>
<html class="is-mobile">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="${pathToFileURL(join(DESKTOP, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}">
<link rel="stylesheet" href="${pathToFileURL(join(DESKTOP, "src", "renderer", "src", "styles.css")).href}">
<style>body { overflow-y: auto !important; }</style>
<script>
  const noop = () => {}
  window.api = new Proxy({}, {
    get: (_t, k) => {
      // Every mounted tile subscribes; each filters on its own session id.
      if (k === 'onPtyData') return (cb) => { (window.__ptySubs ||= []).push(cb); return noop }
      if (k === 'reportError') return (s, m) => { (window.__errors ||= []).push(s + ': ' + m) }
      return () => noop
    }
  })
  window.__pty = (e) => (window.__ptySubs || []).forEach((cb) => cb(e))
  window.addEventListener('error', (e) => { (window.__errors ||= []).push('uncaught: ' + e.message) })
</script>
</head>
<body>
<div id="app" class="app app-mobile"><div class="mview" id="slot"></div></div>
<div style="height: 2000px"></div>
<script>
  window.__xtermFocus = 0
  document.addEventListener('focusin', (e) => { if (e.target.classList.contains('xterm-helper-textarea')) window.__xtermFocus++ })
</script>
<script src="out/entry.js"></script>
</body>
</html>`;

const PROBE = `
const { app, BrowserWindow } = require('electron')
const { appendFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const [root, resultFile] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const out = { ok: false }
let current = 'start'
const step = (name) => { current = name; appendFileSync(resultFile + '.steps', Date.now() + ' ' + name + '\\n') }
const bounded = (what, promise, ms = 8000) => {
  let timer
  const stall = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('stalled ' + ms + ' ms at step "' + current + '" in ' + what)), ms) })
  return Promise.race([promise, stall]).finally(() => clearTimeout(timer))
}

// On Windows a window covered by another one counts as hidden: no frames, and
// Input.dispatchTouchEvent then never resolves.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

app.whenReady().then(async () => {
  try {
    // A hidden window gets no compositor frames, so a fling never animates:
    // the window is shown, transparent, inactive and click-through instead.
    const win = new BrowserWindow({ width: 390, height: 844, x: 0, y: 0, useContentSize: true, show: false, webPreferences: { backgroundThrottling: false, contextIsolation: false } })
    win.setOpacity(0)
    win.setSkipTaskbar(true)
    win.setIgnoreMouseEvents(true)
    win.showInactive()
    step('load')
    await bounded('loadFile', win.loadFile(join(root, 'page.html')))
    const dbg = win.webContents.debugger
    dbg.attach('1.3')
    const send = (method, params) => bounded(method, dbg.sendCommand(method, params))
    const ev = async (expression) => {
      const r = await bounded('Runtime.evaluate ' + expression.slice(0, 60), dbg.sendCommand('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
      return r.result.value
    }
    const touchPoints = (type, points) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : points })
    const touch = (type, x, y) => touchPoints(type, [{ x, y }])
    const fling = async (x, y0, y1) => {
      await touch('touchStart', x, y0)
      for (let i = 1; i <= 8; i++) { await sleep(12); await touch('touchMove', x, y0 + ((y1 - y0) * i) / 8) }
      await touch('touchEnd')
    }
    const hostListeners = async () => {
      const { result } = await send('Runtime.evaluate', { expression: 'window.__host' })
      const { listeners } = await send('DOMDebugger.getEventListeners', { objectId: result.objectId })
      return listeners.filter((l) => l.type.startsWith('touch')).map((l) => l.type + (l.useCapture ? ':capture' : ''))
    }
    const listenersUntil = async (done) => {
      const deadline = Date.now() + 3000
      let seen = await hostListeners()
      while (!done(seen) && Date.now() < deadline) { await sleep(25); seen = await hostListeners() }
      return seen
    }
    // True once the expression holds, false after 2 s; the assertion names it.
    const evUntil = async (expression) => {
      const deadline = Date.now() + 2000
      while (!(await ev(expression))) {
        if (Date.now() > deadline) return false
        await sleep(25)
      }
      return true
    }
    const active = 'document.activeElement && (document.activeElement.className || document.activeElement.tagName)'
    const composeFocused = "document.activeElement && document.activeElement.classList.contains('keybar-input')"
    const vp = "document.querySelector('.tile-body .xterm-viewport')"
    const pageScrollers = "[...document.querySelectorAll('*')].concat([document.scrollingElement]).filter((e) => e && e.scrollTop > 0 && !e.classList.contains('xterm-viewport')).map((e) => (e.className || e.tagName) + ':' + e.scrollTop)"

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
    const blur = 'document.activeElement && document.activeElement.blur(); window.__xtermFocus = 0; 0'

    // Taps come before any drag or swipe in each scene: Chromium drops a tap
    // that follows another gesture too closely. The home view goes first; it
    // has no pager, so its supervisor terminal relies on the focus redirect alone.
    step('home')
    await ev('window.__mountHome(); 0')
    await evUntil("document.querySelector('.home-view .xterm-viewport') !== null")
    await sleep(300)
    const home = await ev("(() => { const r = document.querySelector('.home-view .tile-body').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()")
    await ev(blur)
    await touch('touchStart', home.x, home.y)
    await touch('touchEnd')
    out.home = { tapReached: await evUntil(composeFocused) }
    await ev(blur)
    await ev("window.__term('sup').focus(); 0")
    out.home.termFocusReached = await evUntil(composeFocused)
    await ev('window.__unmountHome(); 0')

    step('mount')
    await ev('window.__mount(true)')
    await sleep(300)
    await ev("window.__host = document.querySelector('.tile-body'); window.__pty({ id: 's1', data: Array.from({ length: 3000 }, (_, i) => 'line ' + i).join('\\\\r\\\\n') }); new Promise((r) => setTimeout(r, 300))")
    out.page = await ev('(() => { const s = document.scrollingElement; const r = { scrollHeight: s.scrollHeight, clientHeight: s.clientHeight }; s.scrollTop = 50; r.written = s.scrollTop; s.scrollTop = 0; r.reset = s.scrollTop; return r })()')
    const g = await ev('(() => { const v = ' + vp + '; const r = v.getBoundingClientRect(); return { top: r.top, height: r.height, scrollTop: v.scrollTop, bottom: v.scrollHeight - v.clientHeight } })()')
    out.geometry = g
    const x = 195, high = g.top + 60, low = g.top + g.height - 60

    step('boundary')
    await fling(x, low, high)
    await sleep(600)
    out.boundary = { scrolled: await ev(pageScrollers), viewport: await ev(vp + '.scrollTop') }

    step('inertia')
    const start = await ev(vp + '.scrollTop')
    await fling(x, high, low)
    const samples = []
    for (let i = 0; i < 8; i++) { samples.push(await ev(vp + '.scrollTop')); await sleep(60) }
    out.inertia = { start, samples, focusAfter: await ev('document.activeElement && (document.activeElement.className || document.activeElement.tagName)') }

    await sleep(1500)
    step('tap')
    const y = g.top + g.height / 2
    await ev(blur)
    const before = await ev(active)
    await touch('touchStart', x, y)
    await touch('touchEnd')
    const tapped = await evUntil(composeFocused)
    // Settles before reading a count that must stay at zero.
    await sleep(150)
    out.tap = { before, reached: tapped, xtermFocus: await ev('window.__xtermFocus') }

    step('shaky tap')
    await ev(blur)
    await touch('touchStart', x, y)
    await touch('touchMove', x + 12, y)
    await touch('touchEnd')
    out.shakyTap = { reached: await evUntil(composeFocused) }

    step('tile button')
    const button = await ev("(() => { const b = [...document.querySelectorAll('.tile-btn-expand')].find((e) => e.getBoundingClientRect().width > 0); const r = b.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, onButton: hit === b || b.contains(hit) } })()")
    await touch('touchStart', button.x, button.y)
    await touch('touchEnd')
    await evUntil("window.__state().maximizedId !== null")
    out.buttonTap = { onButton: button.onButton, maximizedId: (await ev('window.__state()')).maximizedId }

    step('drag')
    await ev(blur)
    await touch('touchStart', x, y)
    for (let i = 1; i <= 4; i++) { await sleep(12); await touch('touchMove', x - 10 * i, y) }
    await touch('touchEnd')
    // Settles before reading a focus that must not have moved.
    await sleep(150)
    out.drag = { focus: await ev(active) }

    step('pinch')
    const pinchBefore = (await ev('window.__state()')).selectedId
    await touchPoints('touchStart', [{ x: 130, y }, { x: 260, y }])
    for (let i = 1; i <= 4; i++) {
      await sleep(12)
      await touchPoints('touchMove', [{ x: 130 - (110 * i) / 4, y }, { x: 260 + (110 * i) / 4, y }])
    }
    await touchPoints('touchEnd', [])
    await sleep(150)
    out.pinch = { before: pinchBefore, after: (await ev('window.__state()')).selectedId }

    step('swipe')
    await ev("document.querySelector('.keybar-input').value = 'draft for s1'; 0")
    const selectedBefore = (await ev('window.__state()')).selectedId
    await touch('touchStart', 340, y)
    for (let i = 1; i <= 8; i++) { await sleep(12); await touch('touchMove', 340 - (280 * i) / 8, y) }
    await touch('touchEnd')
    await evUntil("window.__state().selectedId !== 's1'")
    out.swipe = { before: selectedBefore, after: (await ev('window.__state()')).selectedId, draft: await ev("document.querySelector('.keybar-input').value") }

    // insertSnippet ends with term.focus(): a programmatic focus must land in the field too.
    step('term focus')
    await ev(blur)
    await ev("window.__term('s2').focus(); 0")
    out.termFocus = { reached: await evUntil(composeFocused) }

    const inputmode = "window.__host.querySelector('textarea').getAttribute('inputmode')"
    const viewportTouchAction = "getComputedStyle(document.querySelector('.tile-body .xterm-viewport')).touchAction"
    step('listeners mobile')
    out.listeners = { mobile: await hostListeners() }
    out.inputmode = { mobile: await ev(inputmode) }
    out.touchAction = { mobile: await ev(viewportTouchAction) }
    step('toggle desktop')
    await ev('window.__setMobile(false)')
    out.listeners.desktop = await listenersUntil((seen) => !seen.includes('touchmove:capture'))
    out.inputmode.desktop = await ev(inputmode)
    out.touchAction.desktop = await ev(viewportTouchAction)
    out.desktopScreenPointerEvents = await ev("getComputedStyle(document.querySelector('.tile-body .xterm-screen')).pointerEvents")
    step('toggle mobile')
    await ev('window.__setMobile(true)')
    out.listeners.mobileAgain = await listenersUntil((seen) => seen.includes('touchmove:capture'))
    out.inputmode.mobileAgain = await ev(inputmode)
    out.touchAction.mobileAgain = await ev(viewportTouchAction)
    step('unmount')
    // The font change commits synchronously and schedules a refit for the next
    // frame; the tile is gone by then. Two frames later that refit has run.
    await ev('window.__setFontSize(14); window.__unmount()')
    await ev('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))')
    out.listeners.unmounted = await hostListeners()
    out.reports = await ev('window.__errors || []')
    step('done')
    out.ok = true
  } catch (error) {
    out.error = String((error && error.stack) || error)
  }
  writeFileSync(resultFile, JSON.stringify(out))
  app.exit(0)
})
`;

interface ProbeResult {
  ok: boolean;
  error?: string;
  page: { scrollHeight: number; clientHeight: number; written: number; reset: number };
  geometry: { top: number; height: number; scrollTop: number; bottom: number };
  boundary: { scrolled: string[]; viewport: number };
  inertia: { start: number; samples: number[]; focusAfter: string };
  tap: { before: string; reached: boolean; xtermFocus: number };
  drag: { focus: string };
  shakyTap: { reached: boolean };
  pinch: { before: string; after: string };
  swipe: { before: string; after: string; draft: string };
  termFocus: { reached: boolean };
  home: { tapReached: boolean; termFocusReached: boolean };
  buttonTap: { onButton: boolean; maximizedId: string | null };
  listeners: { mobile: string[]; desktop: string[]; mobileAgain: string[]; unmounted: string[] };
  inputmode: { mobile: string | null; desktop: string | null; mobileAgain: string | null };
  touchAction: { mobile: string; desktop: string; mobileAgain: string };
  desktopScreenPointerEvents: string;
  reports: string[];
}

function electronBinary(): string {
  return join(ELECTRON_PACKAGE, "dist", readFileSync(join(ELECTRON_PACKAGE, "path.txt"), "utf-8").trim());
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    if (process.platform === "win32" && child.pid !== undefined) {
      const killed = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      if (killed.status !== 0) child.kill("SIGKILL");
    } else if (LINUX && child.pid !== undefined) {
      process.kill(-child.pid, "SIGKILL");
    } else {
      child.kill("SIGKILL");
    }
  });
}

describe.skipIf(!ELECTRON_READY)("TerminalTile touch scrolling on the mobile shell (needs desktop/node_modules/electron)", () => {
  const root = mkdtempSync(join(tmpdir(), "kory-terminal-touch-"));
  let child: ChildProcess | undefined;
  let result: ProbeResult | undefined;

  beforeAll(async () => {
    writeFileSync(join(root, "entry.tsx"), ENTRY);
    writeFileSync(join(root, "page.html"), PAGE);
    writeFileSync(join(root, "probe.cjs"), PROBE);
    const built = await Bun.build({
      entrypoints: [join(root, "entry.tsx")],
      outdir: join(root, "out"),
      naming: "entry.js",
      target: "browser",
      format: "iife",
      tsconfig: join(DESKTOP, "tsconfig.web.json"),
      // act(), which commits the font change synchronously, exists only in React's development build.
      define: { "process.env.NODE_ENV": '"development"' },
    });
    if (!built.success) throw new Error(built.logs.map(String).join("\n"));

    const resultFile = join(root, "result.json");
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [join(root, "probe.cjs"), root, resultFile, `--user-data-dir=${join(root, "profile")}`];
    const [command, argv] = LINUX ? ["xvfb-run", ["-a", electronBinary(), ...args, "--no-sandbox"]] : [electronBinary(), args];
    const spawned = spawn(command, argv, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env, detached: LINUX });
    child = spawned;
    let stderr = "";
    spawned.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf-8")).slice(-3_000);
    });
    const deadline = Date.now() + PROBE_DEADLINE_MS;
    while (!existsSync(resultFile) && Date.now() < deadline && spawned.exitCode === null && spawned.signalCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const steps = (): string => (existsSync(resultFile + ".steps") ? readFileSync(resultFile + ".steps", "utf-8") : "(no step reached)");
    if (!existsSync(resultFile)) {
      throw new Error(`no probe result (exitCode=${String(spawned.exitCode)}, signal=${String(spawned.signalCode)})\nsteps:\n${steps()}\nstderr:\n${stderr || "(empty)"}`);
    }
    const parsed = JSON.parse(readFileSync(resultFile, "utf-8")) as ProbeResult;
    if (!parsed.ok) throw new Error(`probe failed: ${parsed.error}\nsteps:\n${steps()}\nstderr:\n${stderr}`);
    result = parsed;
  }, PROBE_DEADLINE_MS + 30_000);

  afterAll(async () => {
    try {
      if (child !== undefined) await stop(child);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const probe = (): ProbeResult => {
    if (result === undefined) throw new Error("the touch probe did not run");
    return result;
  };

  test("the page behind the terminal can scroll, so the boundary check can fail", () => {
    const { page } = probe();
    expect(page.scrollHeight).toBeGreaterThan(page.clientHeight);
    expect(page.written).toBe(50);
    expect(page.reset).toBe(0);
  });

  test("a fling past the end of the scrollback does not chain to the page", () => {
    const { boundary, geometry } = probe();
    expect(geometry.bottom, "the scrollback does not overflow the viewport").toBeGreaterThan(0);
    expect(geometry.scrollTop, "the scrollback starts at its bottom").toBe(geometry.bottom);
    expect(boundary.scrolled, "an ancestor of the terminal scrolled").toEqual([]);
    expect(boundary.viewport).toBe(geometry.bottom);
  });

  test("the scrollback keeps moving after the finger lifts", () => {
    const { inertia } = probe();
    const [first, ...later] = inertia.samples;
    expect(first, "the drag itself moved the scrollback").toBeLessThan(inertia.start);
    expect(Math.min(...later), `no inertia after touchEnd: ${inertia.samples.join(",")}`).toBeLessThan(first!);
  });

  test("a tap on the terminal focuses the compose field, never xterm's own textarea", () => {
    const { tap } = probe();
    expect(tap.before).toBe("BODY");
    expect(tap.reached, "the compose field never got the focus within 2 s").toBe(true);
    expect(tap.xtermFocus, "the pager let the tap's mouse events reach xterm").toBe(0);
  });

  test("a vertical drag on the terminal scrolls it without focusing the compose field", () => {
    expect(probe().inertia.focusAfter).not.toContain("keybar-input");
  });

  test("a 40 px horizontal drag is neither a tap nor a swipe", () => {
    expect(probe().drag.focus).not.toContain("keybar-input");
  });

  test("a tap that slides 12 px still ends in the compose field", () => {
    expect(probe().shakyTap.reached, "the compose field never got the focus within 2 s").toBe(true);
  });

  test("a two-finger pinch over the terminal does not move the agents pager", () => {
    expect(probe().pinch).toEqual({ before: "s1", after: "s1" });
  });

  test("a horizontal swipe over the terminal still moves the agents pager", () => {
    const { swipe } = probe();
    expect({ before: swipe.before, after: swipe.after }).toEqual({ before: "s1", after: "s2" });
  });

  test("a draft typed for one agent does not follow the swipe to the next", () => {
    expect(probe().swipe.draft).toBe("");
  });

  test("a programmatic focus on xterm, as insertSnippet does, ends in the compose field", () => {
    expect(probe().termFocus.reached, "the compose field never got the focus within 2 s").toBe(true);
  });

  test("on the home view, a tap or a focus on the supervisor terminal ends in its compose field", () => {
    expect(probe().home).toEqual({ tapReached: true, termFocusReached: true });
  });

  test("a tap on a tile-head button still clicks it", () => {
    const { buttonTap } = probe();
    expect(buttonTap.onButton, "the tap point is not on the maximize button").toBe(true);
    expect(buttonTap.maximizedId, "the maximize button never received its click").toBe("s1");
  });

  test("the mobile terminal viewport allows vertical pan and pinch zoom", () => {
    const { mobile, desktop, mobileAgain } = probe().touchAction;
    for (const touchAction of [mobile, mobileAgain]) {
      const tokens = touchAction.split(/\s+/);
      expect(tokens).toContain("pan-y");
      expect(tokens).toContain("pinch-zoom");
    }
    expect(desktop).toBe("auto");
  });

  test("xterm's textarea keeps the virtual keyboard closed on the mobile shell only", () => {
    expect(probe().inputmode).toEqual({ mobile: "none", desktop: null, mobileAgain: "none" });
  });

  test("the touchmove interceptor follows the mobile flag on a live tile and leaves with it", () => {
    const { listeners, desktopScreenPointerEvents } = probe();
    expect(listeners.mobile).toContain("touchmove:capture");
    expect(listeners.desktop, "still intercepting 3 s after the shell left mobile").toEqual([]);
    expect(desktopScreenPointerEvents, "a desktop click must still reach the terminal links").toBe("auto");
    expect(listeners.mobileAgain, "not intercepting again 3 s after the shell went back to mobile").toContain("touchmove:capture");
    expect(listeners.unmounted).toEqual([]);
  });

  test("no error escapes the tile, a refit still pending when it unmounts included", () => {
    expect(probe().reports).toEqual([]);
  });
});
