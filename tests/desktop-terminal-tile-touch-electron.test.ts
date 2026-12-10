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
const slash = (path: string): string => path.replace(/\\/g, "/");

const ENTRY = `
import { React, act, createRoot } from ${JSON.stringify(slash(join(DESKTOP, "tests-support", "react-test-harness.ts")))}
import { useDeck } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "store.ts")))}
import { TerminalTile } from ${JSON.stringify(slash(join(DESKTOP, "src", "renderer", "src", "components", "TerminalTile.tsx")))}

const w = window as any
w.__setMobile = (mobile: boolean): void => {
  useDeck.setState({ mobile })
  document.getElementById('app')!.className = mobile ? 'app app-mobile' : 'app'
}
w.__setFontSize = (fontSize: number): void => {
  act(() => useDeck.setState({ config: { ...useDeck.getState().config!, fontSize } }))
}
w.__mount = (mobile: boolean): void => {
  useDeck.setState({ config: { ...(useDeck.getState().config ?? {}), fontSize: 13, theme: 'dark' } } as any)
  w.__setMobile(mobile)
  const root = createRoot(document.getElementById('slot')!)
  root.render(React.createElement(TerminalTile, { session: { id: 's1', name: 's1', cwd: 'C:/', status: 'running', windowsPty: null } as any, hidden: false }))
  w.__unmount = () => root.unmount()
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
      if (k === 'onPtyData') return (cb) => { window.__pty = cb; return noop }
      if (k === 'reportError') return (s, m) => { (window.__errors ||= []).push(s + ': ' + m) }
      return () => noop
    }
  })
  window.addEventListener('error', (e) => { (window.__errors ||= []).push('uncaught: ' + e.message) })
</script>
</head>
<body>
<div id="app" class="app app-mobile"><div class="mview"><div class="mpager"><div class="mpager-tile" id="slot"></div></div></div></div>
<div style="height: 2000px"></div>
<script>
  // Stands in for the agents pager's swipe handler, which listens on .mpager-tile.
  window.__swipe = { starts: 0, ends: 0, dx: null }
  const pager = document.getElementById('slot')
  pager.addEventListener('touchstart', (e) => { window.__swipe.starts++; window.__swipe.x0 = e.touches[0].clientX })
  pager.addEventListener('touchend', (e) => { window.__swipe.ends++; window.__swipe.dx = e.changedTouches[0].clientX - window.__swipe.x0 })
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
    const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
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
    const vp = "document.querySelector('.tile-body .xterm-viewport')"
    const pageScrollers = "[...document.querySelectorAll('*')].concat([document.scrollingElement]).filter((e) => e && e.scrollTop > 0 && !e.classList.contains('xterm-viewport')).map((e) => (e.className || e.tagName) + ':' + e.scrollTop)"

    step('mount')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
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
    out.inertia = { start, samples }

    await sleep(1500)
    step('tap')
    await ev('document.activeElement && document.activeElement.blur()')
    const before = await ev('document.activeElement && document.activeElement.tagName')
    await touch('touchStart', x, g.top + g.height / 2)
    await touch('touchEnd')
    await sleep(200)
    out.tap = { before, after: await ev('document.activeElement && document.activeElement.className') }

    step('swipe')
    await ev('window.__swipe = { starts: 0, ends: 0, dx: null }; 0')
    const y = g.top + g.height / 2
    await touch('touchStart', 340, y)
    for (let i = 1; i <= 8; i++) { await sleep(12); await touch('touchMove', 340 - (280 * i) / 8, y) }
    await touch('touchEnd')
    await sleep(100)
    out.swipe = await ev('window.__swipe')

    step('listeners mobile')
    out.listeners = { mobile: await hostListeners() }
    step('toggle desktop')
    await ev('window.__setMobile(false)')
    out.listeners.desktop = await listenersUntil((seen) => !seen.includes('touchmove:capture'))
    out.desktopScreenPointerEvents = await ev("getComputedStyle(document.querySelector('.tile-body .xterm-screen')).pointerEvents")
    step('toggle mobile')
    await ev('window.__setMobile(true)')
    out.listeners.mobileAgain = await listenersUntil((seen) => seen.includes('touchmove:capture'))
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
  inertia: { start: number; samples: number[] };
  tap: { before: string; after: string };
  swipe: { starts: number; ends: number; dx: number | null };
  listeners: { mobile: string[]; desktop: string[]; mobileAgain: string[]; unmounted: string[] };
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
    const deadline = Date.now() + 60_000;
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
  }, 90_000);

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

  test("a tap on the terminal focuses its input", () => {
    const { tap } = probe();
    expect(tap.before).toBe("BODY");
    expect(tap.after).toContain("xterm-helper-textarea");
  });

  test("a horizontal swipe over the terminal still reaches the agents pager", () => {
    const { swipe } = probe();
    expect(swipe.starts, "touchstart never reached the pager").toBe(1);
    expect(swipe.ends, "touchend never reached the pager").toBe(1);
    expect(swipe.dx).toBeLessThan(-80);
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
