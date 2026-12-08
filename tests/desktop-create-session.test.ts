import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractBracedBody, extractParenBody, findMatchingClose } from "./_braced-body";
import type { CreateSessionInput, SessionRuntime } from "../desktop/src/shared/types";
import {
  createSessionWithWorktree,
  gateSandboxForCwds,
  restartSessionGated,
  confirmedTileIds,
  SESSION_FIELDS,
  setLeadGated,
  setSessionRoleGated,
  stripMainOnlySessionFields,
  type CreateSessionDeps
} from "../desktop/src/main/create-session";
import { ACTIVITY_IDLE_MS } from "../desktop/src/main/detect/activity";
import {
  classifyTile,
  LAUNCH_TURN_WAIT_MS,
  type LaunchGateClock,
  type TileTurnState
} from "../desktop/src/main/launch-turn-gate";
import type { SessionService } from "../desktop/src/main/session-service";
import { LaunchAttemptRegistry, prepareLaunchModPlan, type LaunchModPlan } from "../desktop/src/main/mod-launch-plan";
import { reachedWithin } from "./_bounded-await";

const NO_SANDBOX: CreateSessionDeps = {
  sandboxGate: async () => null,
  warmSandboxTranscripts: async () => {}
};

async function rejection(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected the call to reject, it resolved");
}

const PROJECT = resolve("/proj");
const CLONE = resolve("/sandbox/copy/proj");

function recordingService(sessions: Partial<SessionRuntime>[] = [], log: string[] = []) {
  const created: CreateSessionInput[] = [];
  const service = {
    create(input: CreateSessionInput) {
      log.push(`create:${input.cwd ?? ""}`);
      created.push(input);
      return {} as SessionRuntime;
    },
    list: () => sessions as SessionRuntime[],
    restart(id: string) {
      log.push(`restart:${id}`);
      return Promise.resolve({} as SessionRuntime);
    }
  } as unknown as SessionService;
  return { service, created, log };
}

function copyModeDeps(log: string[]): CreateSessionDeps {
  return {
    sandboxGate: async () => {
      log.push("gate");
      return CLONE;
    },
    warmSandboxTranscripts: async (cwd) => {
      log.push(`warm:${cwd}`);
    }
  };
}

function plan(attemptId: string): LaunchModPlan {
  return { attemptId, mode: "host", modDirs: ["/mods/readable"], diagnostics: [] };
}

test("createSessionWithWorktree forwards the trusted embedded role option", async () => {
  let receivedOpts: { teamLeadDeckBridge?: boolean; hasDeckLeadTools?: boolean } | undefined;
  const service = {
    create(_input: CreateSessionInput, opts?: { teamLeadDeckBridge?: boolean; hasDeckLeadTools?: boolean }) {
      receivedOpts = opts;
      return {} as SessionRuntime;
    }
  } as unknown as SessionService;

  await createSessionWithWorktree(service, "/project", {}, NO_SANDBOX, { hasDeckLeadTools: true });

  expect(receivedOpts).toEqual({ hasDeckLeadTools: true });
});

test("a tile spawn runs the gate, then warms the cwd the session will actually run in, then creates", async () => {
  const log: string[] = [];
  const { service } = recordingService([], log);
  await createSessionWithWorktree(service, PROJECT, { cwd: resolve("/proj-wt/x") }, copyModeDeps(log));
  expect(log).toEqual(["gate", `warm:${CLONE}`, `create:${CLONE}`]);
});

test("a cwd already inside the sandbox copy is kept and warmed as is", async () => {
  const log: string[] = [];
  const { service } = recordingService([], log);
  const inside = resolve("/sandbox/copy/proj/sub");
  await createSessionWithWorktree(service, PROJECT, { cwd: inside }, copyModeDeps(log));
  expect(log).toEqual(["gate", `warm:${inside}`, `create:${inside}`]);
});

test("the supervisor spawns without the sandbox gate or the transcript warm", async () => {
  const log: string[] = [];
  const { service } = recordingService([], log);
  await createSessionWithWorktree(service, PROJECT, { supervisor: true }, copyModeDeps(log));
  expect(log).toEqual(["create:"]);
});

test("an invalid clodexContextTokens is refused before the gate, the warm-up or the create", async () => {
  const log: string[] = [];
  const { service, created } = recordingService([], log);
  const message = await rejection(
    createSessionWithWorktree(service, PROJECT, { bridge: "clodex", clodexContextTokens: 872_001 }, copyModeDeps(log))
  );
  expect(message).toContain("between 200000 and 872000");
  expect(log).toEqual([]);
  expect(created).toEqual([]);
});

test("a failing sandbox gate stops the spawn before anything is created", async () => {
  const { service, created } = recordingService();
  const deps: CreateSessionDeps = {
    sandboxGate: async () => {
      throw new Error("sandbox-auth-required");
    },
    warmSandboxTranscripts: async () => {}
  };
  expect(await rejection(createSessionWithWorktree(service, PROJECT, {}, deps))).toBe("sandbox-auth-required");
  expect(created).toEqual([]);
});

test("cwdOutsideRoot 'refuse' throws naming both dirs instead of relocating the session", async () => {
  const log: string[] = [];
  const { service, created } = recordingService([], log);
  const hostWorktree = resolve("/proj-wt/x");
  const run = createSessionWithWorktree(service, PROJECT, { cwd: hostWorktree }, {
    ...copyModeDeps(log),
    cwdOutsideRoot: "refuse"
  });
  const message = await rejection(run);
  expect(message).toContain(hostWorktree);
  expect(message).toContain(CLONE);
  expect(created).toEqual([]);
});

test("cwdOutsideRoot 'refuse' still accepts a cwd inside the copy and leaves mount mode untouched", async () => {
  const log: string[] = [];
  const { service, created } = recordingService([], log);
  const inside = resolve("/sandbox/copy/proj/sub");
  await createSessionWithWorktree(service, PROJECT, { cwd: inside }, { ...copyModeDeps(log), cwdOutsideRoot: "refuse" });
  const outside = resolve("/elsewhere");
  await createSessionWithWorktree(service, PROJECT, { cwd: outside }, {
    sandboxGate: async () => PROJECT,
    warmSandboxTranscripts: async () => {},
    cwdOutsideRoot: "refuse"
  });
  expect(created.map((c) => c.cwd)).toEqual([inside, outside]);
});

test("createSessionWithWorktree prepares its mod plan before calling service.create", async () => {
  const log: string[] = [];
  let receivedPlan: LaunchModPlan | undefined;
  const service = {
    create(_input: CreateSessionInput, opts?: { modPlan?: LaunchModPlan }) {
      log.push("create");
      receivedPlan = opts?.modPlan;
      return {} as SessionRuntime;
    }
  } as unknown as SessionService;
  const registry = new LaunchAttemptRegistry();

  await createSessionWithWorktree(service, PROJECT, {}, {
    ...NO_SANDBOX,
    modLaunch: {
      attemptKey: "new:tile",
      registry,
      prepare: async (attempt) => {
        log.push(`prepare:${attempt.attemptId}`);
        return plan(attempt.attemptId);
      }
    }
  });

  expect(log).toEqual(["prepare:1", "create"]);
  expect(receivedPlan).toEqual(plan("1"));
});

test("a mod switch flipped while a launch prepares leaves that launch its selection, and the next launch reads the new one", async () => {
  const config = { enabledMods: { alpha: true, beta: true } as Record<string, boolean> };
  const lock = new Map([["alpha", "a".repeat(64)], ["beta", "b".repeat(64)]]);
  let releaseCopies: () => void = () => {};
  const copiesMayFinish = new Promise<void>((resolve) => { releaseCopies = resolve; });
  let markBuilding: () => void = () => {};
  const building = new Promise<void>((resolve) => { markBuilding = resolve; });
  const deps = {
    enabledModsFromLock: (current: typeof config) => Object.entries(current.enabledMods).filter(([, on]) => on === true).map(([name]) => name),
    ensureModWorkingCopy: async ({ plugin }: { plugin: string }) => {
      markBuilding();
      await copiesMayFinish;
      return { ok: true as const, dir: `/host/${plugin}` };
    },
    verifyHostCopy: () => ({ ok: true as const })
  };
  const received: Array<LaunchModPlan | undefined> = [];
  const service = {
    create(_input: CreateSessionInput, opts?: { modPlan?: LaunchModPlan }) {
      received.push(opts?.modPlan);
      return {} as SessionRuntime;
    }
  } as unknown as SessionService;
  const registry = new LaunchAttemptRegistry();
  const launchDeps = (attemptKey: string): CreateSessionDeps => ({
    ...NO_SANDBOX,
    modLaunch: {
      attemptKey,
      registry,
      prepare: (attempt) =>
        prepareLaunchModPlan(deps, { sandboxed: false, config, lock, workRoot: "/work", distDir: "/dist", signal: attempt.signal, attemptId: attempt.attemptId })
    }
  });
  const modDirsOf = (plan: LaunchModPlan | undefined): readonly string[] | undefined => (plan && "modDirs" in plan ? plan.modDirs : undefined);

  const inFlight = createSessionWithWorktree(service, PROJECT, {}, launchDeps("new:first"));
  await reachedWithin(building, "the first launch reaching its first working copy");
  config.enabledMods = { alpha: true, beta: false };
  releaseCopies();
  await inFlight;
  await createSessionWithWorktree(service, PROJECT, {}, launchDeps("new:second"));

  expect(modDirsOf(received[0]), "the launch already preparing keeps the selection it started with").toEqual(["/host/alpha", "/host/beta"]);
  expect(modDirsOf(received[1]), "the next launch reads the switched selection").toEqual(["/host/alpha"]);
});

test("createSessionWithWorktree rejects a plan cancelled while the sandbox gate awaits", async () => {
  const { service, created } = recordingService();
  const registry = new LaunchAttemptRegistry();
  let releaseGate: (value: string | null) => void = () => {};
  const gate = new Promise<string | null>((resolve) => { releaseGate = resolve; });

  const run = createSessionWithWorktree(service, PROJECT, {}, {
    sandboxGate: async () => gate,
    warmSandboxTranscripts: async () => {},
    modLaunch: { registry, prepare: async (attempt) => plan(attempt.attemptId) }
  });
  registry.cancelAll();
  releaseGate(null);

  expect(await rejection(run)).toBe("mod launch superseded");
  expect(created).toEqual([]);
});

test("createSessionWithWorktree rejects a plan cancelled while beforeSpawn awaits", async () => {
  const { service, created } = recordingService();
  const registry = new LaunchAttemptRegistry();
  let releaseBeforeSpawn: () => void = () => {};
  const beforeSpawn = new Promise<void>((resolve) => { releaseBeforeSpawn = resolve; });
  let markBeforeSpawn: () => void = () => {};
  const reachedBeforeSpawn = new Promise<void>((resolve) => { markBeforeSpawn = resolve; });

  const run = createSessionWithWorktree(service, PROJECT, {}, {
    sandboxGate: async () => null,
    warmSandboxTranscripts: async () => {},
    beforeSpawn: async () => {
      markBeforeSpawn();
      await beforeSpawn;
    },
    modLaunch: { registry, prepare: async (attempt) => plan(attempt.attemptId) }
  });
  await reachedBeforeSpawn;
  registry.cancelAll();
  releaseBeforeSpawn();

  expect(await rejection(run)).toBe("mod launch superseded");
  expect(created).toEqual([]);
});

test("createSessionWithWorktree rejects a plan superseded while preparation awaited", async () => {
  const { service, created } = recordingService();
  const registry = {
    begin: () => ({ attemptId: "1", signal: new AbortController().signal }),
    isCurrent: () => false,
    complete: () => {}
  } as unknown as LaunchAttemptRegistry;
  const run = createSessionWithWorktree(service, PROJECT, {}, {
    ...NO_SANDBOX,
    modLaunch: {
      attemptKey: "new:tile",
      registry,
      prepare: async () => plan("1")
    }
  });

  expect(await rejection(run)).toBe("mod launch superseded");
  expect(created).toEqual([]);
});

test("restartSessionGated joins concurrent mod plan preparation for one tile", async () => {
  const log: string[] = [];
  const { service } = recordingService([{ id: "t1", cwd: "/wt/t1" }], log);
  const registry = new LaunchAttemptRegistry();
  let prepares = 0;
  const deps = {
    ...copyModeDeps(log),
    modLaunch: {
      registry,
      prepare: async (attempt: { attemptId: string }) => {
        prepares += 1;
        await Promise.resolve();
        return plan(attempt.attemptId);
      }
    }
  };

  await Promise.all([restartSessionGated(service, "t1", deps), restartSessionGated(service, "t1", deps)]);

  expect(prepares).toBe(1);
});

test("restartSessionGated keeps concurrent restarts joined through restart cleanup", async () => {
  let prepares = 0;
  let releaseRestart: (value: SessionRuntime) => void = () => {};
  const restarted = new Promise<SessionRuntime>((resolve) => { releaseRestart = resolve; });
  let markRestart: () => void = () => {};
  const restartStarted = new Promise<void>((resolve) => { markRestart = resolve; });
  const service = {
    list: () => [{ id: "t1", cwd: "/wt/t1", supervisor: true }] as SessionRuntime[],
    restart: async () => {
      markRestart();
      return restarted;
    }
  } as unknown as SessionService;
  const registry = new LaunchAttemptRegistry();
  const deps = {
    ...NO_SANDBOX,
    modLaunch: {
      registry,
      prepare: async (attempt: { attemptId: string }) => {
        prepares += 1;
        return plan(attempt.attemptId);
      }
    }
  };

  const first = restartSessionGated(service, "t1", deps);
  await restartStarted;
  const second = restartSessionGated(service, "t1", deps);
  expect(prepares).toBe(1);
  releaseRestart({} as SessionRuntime);
  await Promise.all([first, second]);
});

test("gateSandboxForCwds fails before warming anything when the sandbox is not authenticated", async () => {
  const warmed: string[] = [];
  const run = gateSandboxForCwds(["/a", "/b"], {
    sandboxGate: async () => {
      throw new Error("sandbox-auth-required");
    },
    warmSandboxTranscripts: async (cwd) => {
      warmed.push(cwd);
    }
  });
  expect(await rejection(run)).toBe("sandbox-auth-required");
  expect(warmed).toEqual([]);
});

test("restartSessionGated gates and warms the tile's cwd before the respawn", async () => {
  const log: string[] = [];
  const { service } = recordingService([{ id: "t1", cwd: "/wt/t1" }], log);
  await restartSessionGated(service, "t1", copyModeDeps(log));
  expect(log).toEqual(["gate", "warm:/wt/t1", "restart:t1"]);
});

test("restartSessionGated does not respawn when the gate refuses", async () => {
  const log: string[] = [];
  const { service } = recordingService([{ id: "t1", cwd: "/wt/t1" }], log);
  const run = restartSessionGated(service, "t1", {
    sandboxGate: async () => {
      throw new Error("sandbox: container not ready");
    },
    warmSandboxTranscripts: async () => {}
  });
  expect(await rejection(run)).toBe("sandbox: container not ready");
  expect(log).toEqual([]);
});

test("restartSessionGated restarts the supervisor without the sandbox gate", async () => {
  const log: string[] = [];
  const { service } = recordingService([{ id: "sup", cwd: "/proj", supervisor: true }], log);
  await restartSessionGated(service, "sup", copyModeDeps(log));
  expect(log).toEqual(["restart:sup"]);
});

function tilesAsListed(sessions: Partial<SessionRuntime>[]): SessionRuntime[] {
  return sessions.map((s) => ({
    name: s.id,
    status: "running",
    activity: "idle",
    needsAttention: false,
    ...s
  })) as SessionRuntime[];
}

function optionsRecordingService(
  sessions: Partial<SessionRuntime>[],
  log: string[],
  outputAt: Record<string, number | null> = {}
) {
  const restartOptions: unknown[] = [];
  const service = {
    list: () => tilesAsListed(sessions),
    lastOutputAt: (id: string) => outputAt[id] ?? null,
    restart(id: string, _plan?: LaunchModPlan, options?: { guard?: () => void }) {
      try {
        options?.guard?.();
      } catch (error) {
        return Promise.reject(error);
      }
      log.push(`restart:${id}`);
      restartOptions.push(options);
      return Promise.resolve({} as SessionRuntime);
    },
    async setRole(id: string, role: string, relaunch: () => Promise<SessionRuntime>, preflight?: () => Promise<void>) {
      await preflight?.();
      log.push(`setRole:${id}:${role}`);
      return relaunch();
    },
    async setLead(
      id: string,
      hooks: { preflight?: (ids: string[]) => Promise<void>; relaunch: (tile: string) => Promise<SessionRuntime> }
    ) {
      await hooks.preflight?.([id, "previous"]);
      log.push(`setLead:${id}`);
      await hooks.relaunch(id);
      return hooks.relaunch("previous");
    }
  } as unknown as SessionService;
  return { service, restartOptions };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

function fakeLaunchClock(start = 1_000_000) {
  let now = start;
  const timers: Array<{ at: number; fire: () => void }> = [];
  const clock: LaunchGateClock = {
    now: () => now,
    setTimeout: (fire, delay) => {
      timers.push({ at: now + delay, fire });
      return timers.length;
    }
  };
  const advance = async (ms: number): Promise<void> => {
    await settle();
    const target = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > target) break;
      timers.shift();
      now = next.at;
      next.fire();
      await settle();
    }
    now = target;
    await settle();
  };
  return { clock, advance, timers: () => timers.length };
}

function waitingDeps(clock: LaunchGateClock): CreateSessionDeps {
  return { ...NO_SANDBOX, launchWait: { clock } };
}

test("restartSessionGated passes the replacement option on, and passes none when it is given none", async () => {
  const log: string[] = [];
  const { service, restartOptions } = optionsRecordingService([{ id: "t1", cwd: "/wt/t1" }], log);
  const registry = new LaunchAttemptRegistry();
  const withPlan = { ...NO_SANDBOX, modLaunch: { registry, prepare: async (attempt: { attemptId: string }) => plan(attempt.attemptId) } };

  await restartSessionGated(service, "t1", NO_SANDBOX);
  await restartSessionGated(service, "t1", NO_SANDBOX, { replaceLive: true });
  await restartSessionGated(service, "t1", withPlan);
  await restartSessionGated(service, "t1", withPlan, { replaceLive: true });

  expect(restartOptions).toEqual([undefined, { replaceLive: true }, undefined, { replaceLive: true }]);
});

test("setSessionRoleGated relaunches through the sandbox gate with the replacement allowed", async () => {
  const log: string[] = [];
  const { service, restartOptions } = optionsRecordingService([{ id: "t1", cwd: "/wt/t1" }], log);

  await setSessionRoleGated(service, "t1", "reviewer", copyModeDeps(log));

  expect(log).toEqual(["setRole:t1:reviewer", "gate", "warm:/wt/t1", "restart:t1"]);
  expect(restartOptions).toEqual([{ replaceLive: true, guard: expect.any(Function) }]);
});

test("setSessionRoleGated rejects with the gate's refusal and starts nothing", async () => {
  const log: string[] = [];
  const { service } = optionsRecordingService([{ id: "t1", cwd: "/wt/t1" }], log);

  const run = setSessionRoleGated(service, "t1", "reviewer", {
    sandboxGate: async () => {
      throw new Error("sandbox: container not ready");
    },
    warmSandboxTranscripts: async () => {}
  });

  expect(await rejection(run)).toBe("sandbox: container not ready");
  expect(log).toEqual(["setRole:t1:reviewer"]);
});

test("setLeadGated relaunches each tile of the move through the sandbox gate with the replacement allowed", async () => {
  const log: string[] = [];
  const { service, restartOptions } = optionsRecordingService(
    [
      { id: "t1", cwd: "/wt/t1" },
      { id: "previous", cwd: "/wt/previous" }
    ],
    log
  );

  await setLeadGated(service, "t1", copyModeDeps(log));

  expect(log).toEqual(["setLead:t1", "gate", "warm:/wt/t1", "restart:t1", "gate", "warm:/wt/previous", "restart:previous"]);
  expect(restartOptions).toEqual([
    { replaceLive: true, guard: expect.any(Function) },
    { replaceLive: true, guard: expect.any(Function) }
  ]);
});

test("setLeadGated rejects with the gate's refusal and starts nothing", async () => {
  const log: string[] = [];
  const { service } = optionsRecordingService([{ id: "t1", cwd: "/wt/t1" }], log);

  const run = setLeadGated(service, "t1", {
    sandboxGate: async () => {
      throw new Error("sandbox: container not ready");
    },
    warmSandboxTranscripts: async () => {}
  });

  expect(await rejection(run)).toBe("sandbox: container not ready");
  expect(log).toEqual(["setLead:t1"]);
});

const CLOCK_START = 1_000_000;
const LEAD_MOVE_TILES = (t1: Partial<SessionRuntime>, previous: Partial<SessionRuntime>): Partial<SessionRuntime>[] => [
  { id: "t1", ...t1 },
  { id: "previous", ...previous }
];

test("a tile is busy while it works or wrote less than ACTIVITY_IDLE_MS ago, and a tile without a process never blocks a relaunch", () => {
  const idle: TileTurnState = { name: "t", alive: true, activity: "idle", needsAttention: false, outputAgeMs: null };
  const table: Array<[string, Partial<TileTurnState>, string | null]> = [
    ["idle with no output yet", {}, null],
    ["idle and quiet for exactly the idle threshold", { outputAgeMs: ACTIVITY_IDLE_MS }, null],
    ["idle with output just under the threshold", { outputAgeMs: ACTIVITY_IDLE_MS - 1 }, "busy"],
    ["working", { activity: "working" }, "busy"],
    ["working with old output", { activity: "working", outputAgeMs: 60_000 }, "busy"],
    ["activity unreadable", { activity: "unknown" }, "unknown"],
    ["awaiting an answer", { needsAttention: true }, "attention"],
    ["awaiting an answer while working", { needsAttention: true, activity: "working" }, "attention"],
    ["awaiting an answer with unreadable activity", { needsAttention: true, activity: "unknown" }, "attention"],
    ["exited while working", { alive: false, activity: "working" }, null],
    ["exited awaiting an answer", { alive: false, needsAttention: true }, null]
  ];
  for (const [label, patch, expected] of table) expect(classifyTile({ ...idle, ...patch }), label).toBe(expected);
});

test("a role change on an idle tile relaunches at once and schedules no wait", async () => {
  const log: string[] = [];
  const { service } = optionsRecordingService([{ id: "t1" }], log);
  const { clock, timers } = fakeLaunchClock(CLOCK_START);

  const out = await reachedWithin(setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock)), "the role change");

  expect(out.status).toBe("done");
  expect(log).toEqual(["setRole:t1:reviewer", "restart:t1"]);
  expect(timers(), "an idle tile costs no delay").toBe(0);
});

test("a role change on a tile mid-turn relaunches only once the turn is over", async () => {
  const log: string[] = [];
  const sessions: Partial<SessionRuntime>[] = [{ id: "t1", activity: "working" }];
  const { service } = optionsRecordingService(sessions, log);
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock));
  await advance(10_000);
  expect(log, "a turn still running relaunches nothing").toEqual([]);
  sessions[0]!.activity = "idle";
  await advance(500);

  const out = await reachedWithin(run, "the role change");
  expect(out.status).toBe("done");
  expect(log).toEqual(["setRole:t1:reviewer", "restart:t1"]);
});

test("a tile that wrote less than ACTIVITY_IDLE_MS ago is still mid-turn even when its activity reads idle", async () => {
  const log: string[] = [];
  const { service } = optionsRecordingService([{ id: "t1", activity: "idle" }], log, { t1: CLOCK_START - 1000 });
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock));
  await advance(ACTIVITY_IDLE_MS - 1000 - 500);
  expect(log, "the output is still younger than the idle threshold").toEqual([]);
  await advance(500);

  expect((await reachedWithin(run, "the role change")).status).toBe("done");
  expect(log).toEqual(["setRole:t1:reviewer", "restart:t1"]);
});

test("a role change still waiting at the deadline asks for confirmation and writes nothing", async () => {
  const log: string[] = [];
  const { service } = optionsRecordingService([{ id: "t1", name: "Writer", activity: "working" }], log);
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock));
  let settled = false;
  void run.then(() => {
    settled = true;
  });
  await advance(LAUNCH_TURN_WAIT_MS - 1);
  expect(settled, "the wait lasts the whole deadline").toBe(false);
  await advance(1);

  expect(await reachedWithin(run, "the role change")).toEqual({
    status: "needs-confirmation",
    tiles: [{ id: "t1", name: "Writer", reason: "busy" }]
  });
  expect(log, "a refusal writes and relaunches nothing").toEqual([]);
});

test("a tile whose activity is unreadable or that awaits an answer asks for confirmation at once, without waiting", async () => {
  for (const [label, tile, reason] of [
    ["unreadable activity", { activity: "unknown" }, "unknown"],
    ["an approval is open", { activity: "idle", needsAttention: true }, "attention"],
    ["an approval is open on a working tile", { activity: "working", needsAttention: true }, "attention"]
  ] as const) {
    const log: string[] = [];
    const { service } = optionsRecordingService([{ id: "t1", name: "Writer", ...tile }], log);
    const { clock, timers } = fakeLaunchClock(CLOCK_START);

    const out = await reachedWithin(setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock)), label);

    expect(out, label).toEqual({ status: "needs-confirmation", tiles: [{ id: "t1", name: "Writer", reason }] });
    expect(timers(), `${label}: nothing to wait for`).toBe(0);
    expect(log, `${label}: nothing written`).toEqual([]);
  }
});

test("a tile that exits during the wait stops blocking the role change", async () => {
  const log: string[] = [];
  const sessions: Partial<SessionRuntime>[] = [{ id: "t1", activity: "working" }];
  const { service } = optionsRecordingService(sessions, log);
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock));
  await advance(1000);
  sessions[0]!.status = "exited";
  await advance(500);

  expect((await reachedWithin(run, "the role change")).status).toBe("done");
});

test("a confirmed tile is relaunched without waiting, and an unconfirmed busy tile is refused again", async () => {
  const confirmedLog: string[] = [];
  const confirmed = optionsRecordingService([{ id: "t1", activity: "working" }], confirmedLog);
  const clockA = fakeLaunchClock(CLOCK_START);
  const done = await reachedWithin(
    setSessionRoleGated(confirmed.service, "t1", "reviewer", waitingDeps(clockA.clock), ["t1"]),
    "the confirmed role change"
  );
  expect(done.status).toBe("done");
  expect(clockA.timers(), "a confirmed tile is not waited on").toBe(0);

  for (const activity of ["working", "unknown"] as const) {
    const log: string[] = [];
    const { service } = optionsRecordingService([{ id: "t1", name: "Writer", activity }], log);
    const { clock, advance } = fakeLaunchClock(CLOCK_START);
    const run = setSessionRoleGated(service, "t1", "reviewer", waitingDeps(clock), ["another-tile", "t1x"]);
    await advance(LAUNCH_TURN_WAIT_MS);
    const out = await reachedWithin(run, `${activity} tile not in the confirmed list`);
    expect(out.status, activity).toBe("needs-confirmation");
    expect(log, activity).toEqual([]);
  }
});

test("a role change relaunches nothing when its tile turned busy while the sandbox or the mod preparation ran", async () => {
  const prepared = ["sandbox gate", "mod preparation"] as const;
  for (const step of prepared) {
    const log: string[] = [];
    const sessions: Partial<SessionRuntime>[] = [{ id: "t1", name: "Writer", cwd: "/wt/t1" }];
    const { service } = optionsRecordingService(sessions, log);
    const { clock } = fakeLaunchClock(CLOCK_START);
    const becomeBusy = (): void => {
      sessions[0]!.activity = "working";
    };
    const deps: CreateSessionDeps = {
      ...waitingDeps(clock),
      sandboxGate: async () => {
        if (step === "sandbox gate") becomeBusy();
        return null;
      },
      modLaunch: {
        registry: new LaunchAttemptRegistry(),
        prepare: async (attempt: { attemptId: string }) => {
          if (step === "mod preparation") becomeBusy();
          return plan(attempt.attemptId);
        }
      }
    };

    const out = await reachedWithin(setSessionRoleGated(service, "t1", "reviewer", deps), step);

    expect(out, step).toEqual({ status: "needs-confirmation", tiles: [{ id: "t1", name: "Writer", reason: "busy" }] });
    expect(log.filter((call) => call.startsWith("restart:")), `${step}: nothing was killed`).toEqual([]);
  }
});

test("a laurel move relaunches neither tile when the old lead turned busy while the winner's relaunch was prepared", async () => {
  const log: string[] = [];
  const sessions = LEAD_MOVE_TILES({ name: "Winner", cwd: "/wt/t1" }, { name: "Loser", cwd: "/wt/previous" });
  const { service } = optionsRecordingService(sessions, log);
  const { clock } = fakeLaunchClock(CLOCK_START);
  const deps: CreateSessionDeps = {
    ...waitingDeps(clock),
    sandboxGate: async () => {
      sessions[1]!.activity = "working";
      return null;
    }
  };

  const out = await reachedWithin(setLeadGated(service, "t1", deps), "the laurel move");

  expect(out).toEqual({ status: "needs-confirmation", tiles: [{ id: "previous", name: "Loser", reason: "busy" }] });
  expect(log.filter((call) => call.startsWith("restart:")), "the winner is not killed before the loser is known quiet").toEqual([]);
});

test("a laurel move does not relaunch the old lead once it turned busy while the winner was being relaunched", async () => {
  const log: string[] = [];
  const sessions = LEAD_MOVE_TILES({ name: "Winner", cwd: "/wt/t1" }, { name: "Loser", cwd: "/wt/previous" });
  const { service } = optionsRecordingService(sessions, log);
  const { clock } = fakeLaunchClock(CLOCK_START);
  let gates = 0;
  const deps: CreateSessionDeps = {
    ...waitingDeps(clock),
    sandboxGate: async () => {
      gates += 1;
      if (gates === 2) sessions[1]!.activity = "working";
      return null;
    }
  };

  await reachedWithin(setLeadGated(service, "t1", deps).catch((error: unknown) => error), "the laurel move");

  expect(log.filter((call) => call.startsWith("restart:")), "the winner moved, the busy loser was left alone").toEqual(["restart:t1"]);
});

test("a laurel move waits for the winner and the old lead to finish their turn before it relaunches either", async () => {
  const log: string[] = [];
  const sessions = LEAD_MOVE_TILES({ activity: "working" }, { activity: "working" });
  const { service } = optionsRecordingService(sessions, log);
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setLeadGated(service, "t1", waitingDeps(clock));
  await advance(5000);
  expect(log, "nothing moves while both are mid-turn").toEqual([]);
  sessions[0]!.activity = "idle";
  await advance(500);
  expect(log, "the old lead is still mid-turn: the loser is covered too").toEqual([]);
  sessions[1]!.activity = "idle";
  await advance(500);

  expect((await reachedWithin(run, "the laurel move")).status).toBe("done");
  expect(log).toEqual(["setLead:t1", "restart:t1", "restart:previous"]);
});

test("a laurel move still waiting at the deadline names every tile that is mid-turn and moves nothing", async () => {
  const log: string[] = [];
  const sessions = LEAD_MOVE_TILES({ name: "Winner", activity: "working" }, { name: "Loser", activity: "working" });
  const { service } = optionsRecordingService(sessions, log);
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setLeadGated(service, "t1", waitingDeps(clock));
  await advance(LAUNCH_TURN_WAIT_MS);

  expect(await reachedWithin(run, "the laurel move")).toEqual({
    status: "needs-confirmation",
    tiles: [
      { id: "t1", name: "Winner", reason: "busy" },
      { id: "previous", name: "Loser", reason: "busy" }
    ]
  });
  expect(log, "a refusal moves nothing").toEqual([]);
});

test("a laurel move lists the mid-turn tile together with the one whose activity is unreadable, at once", async () => {
  const log: string[] = [];
  const sessions = LEAD_MOVE_TILES({ name: "Winner", activity: "unknown" }, { name: "Loser", activity: "working" });
  const { service } = optionsRecordingService(sessions, log);
  const { clock, timers } = fakeLaunchClock(CLOCK_START);

  const out = await reachedWithin(setLeadGated(service, "t1", waitingDeps(clock)), "the laurel move");

  expect(out).toEqual({
    status: "needs-confirmation",
    tiles: [
      { id: "t1", name: "Winner", reason: "unknown" },
      { id: "previous", name: "Loser", reason: "busy" }
    ]
  });
  expect(timers()).toBe(0);
});

test("a laurel move confirmed for one tile is refused again for the other one that is still mid-turn", async () => {
  const log: string[] = [];
  const sessions = LEAD_MOVE_TILES({ name: "Winner", activity: "working" }, { name: "Loser", activity: "working" });
  const { service } = optionsRecordingService(sessions, log);
  const { clock, advance } = fakeLaunchClock(CLOCK_START);

  const run = setLeadGated(service, "t1", waitingDeps(clock), ["t1"]);
  await advance(LAUNCH_TURN_WAIT_MS);

  expect(await reachedWithin(run, "the laurel move")).toEqual({
    status: "needs-confirmation",
    tiles: [{ id: "previous", name: "Loser", reason: "busy" }]
  });
  expect(log).toEqual([]);

  const all = await reachedWithin(setLeadGated(service, "t1", waitingDeps(clock), ["t1", "previous"]), "the confirmed move");
  expect(all.status).toBe("done");
  expect(log).toEqual(["setLead:t1", "restart:t1", "restart:previous"]);
});

test("the confirmed ids a renderer sends are kept only when they are strings in a list", () => {
  expect(confirmedTileIds(["a", "b"])).toEqual(["a", "b"]);
  expect(confirmedTileIds(["a", 3, null, { id: "b" }])).toEqual(["a"]);
  for (const hostile of [undefined, null, "a", 7, { 0: "a", length: 1 }]) expect(confirmedTileIds(hostile)).toEqual([]);
});

test("gateSandboxForCwds warms every cwd it is given, in order", async () => {
  const warmed: string[] = [];
  await gateSandboxForCwds(["/a", "/b"], {
    sandboxGate: async () => null,
    warmSandboxTranscripts: async (cwd) => {
      warmed.push(cwd);
    }
  });
  expect(warmed).toEqual(["/a", "/b"]);
});

const MAIN_DIR = join(import.meta.dir, "..", "desktop", "src", "main");
const IPC_SRC = readFileSync(join(MAIN_DIR, "ipc.ts"), "utf-8");
const INDEX_SRC = readFileSync(join(MAIN_DIR, "index.ts"), "utf-8");

function ipcHandler(channel: string): string {
  const anchor = `regHandle('${channel}'`;
  const at = IPC_SRC.indexOf(anchor);
  if (at < 0) throw new Error(`ipc.ts: ${anchor} not found -- renamed or reshaped?`);
  return extractParenBody(IPC_SRC, at + "regHandle".length, true);
}

function ipcCode(source: string): string {
  return new Bun.Transpiler({ loader: "ts" }).transformSync(source);
}

function workspaceRestoreDeps(source: string): string {
  const code = ipcCode(source);
  const anchor = "registerWorkspaceRestoreHandler(regHandle,";
  const at = code.indexOf(anchor);
  if (at < 0) throw new Error("ipc.ts: workspace restore registration is unavailable");
  const open = code.indexOf("{", at + anchor.length);
  if (open < 0) throw new Error("ipc.ts: workspace restore dependencies are unavailable");
  return extractBracedBody(code, open, true);
}

function registerIpcParts(source: string): { params: string; body: string } {
  const code = ipcCode(source);
  const at = code.indexOf("function registerIpc(");
  if (at < 0) throw new Error("ipc.ts: registerIpc is unavailable");
  const openParams = code.indexOf("(", at);
  const closeParams = findMatchingClose(code, openParams, "(", ")", true);
  const openBody = code.indexOf("{", closeParams);
  if (openBody < 0) throw new Error("ipc.ts: registerIpc body is unavailable");
  return { params: extractParenBody(code, openParams, true), body: extractBracedBody(code, openBody, true) };
}

function importsProductionGate(source: string): boolean {
  return /import\s*\{[^}]*\bgateSandboxForCwds\b(?!\s+as\s+\w+)[^}]*\}\s*from\s*['"]\.\/create-session['"]/.test(source);
}

function hasGateShadow(source: string): boolean {
  const { params, body } = registerIpcParts(source);
  return /\bgateSandboxForCwds\b/.test(params) ||
    /\b(?:const|let|var|function)\s+gateSandboxForCwds\b/.test(body) ||
    /\bfunction(?:\s+\w+)?\s*\([^()\n]*\bgateSandboxForCwds\b[^()\n]*\)|\([^()\n]*\bgateSandboxForCwds\b[^()\n]*\)\s*=>|\bgateSandboxForCwds\s*=>/.test(body);
}

function indexBracedBody(anchor: RegExp, label: string): string {
  const m = anchor.exec(INDEX_SRC);
  if (!m) throw new Error(`index.ts: ${label} not found -- renamed or reshaped?`);
  return extractBracedBody(INDEX_SRC, m.index + m[0].length - 1, true);
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("sessions:restart respawns through restartSessionGated, never service.restart directly", () => {
  const body = ipcHandler("sessions:restart");
  expect(body.includes("restartSessionGated("), "sessions:restart must go through the sandbox gate").toBe(true);
  expect(body.includes("service.restart("), "sessions:restart bypasses the sandbox gate").toBe(false);
});

test("sessions:restart never allows replacing a live tile, and sessions:set-role goes through the gate", () => {
  expect(ipcHandler("sessions:restart").includes("replaceLive"), "a live tile is refused on the plain restart channel").toBe(false);
  const body = ipcHandler("sessions:set-role");
  expect(body.includes("setSessionRoleGated("), "sessions:set-role must relaunch through the sandbox gate").toBe(true);
  expect(body.includes("service.setRole("), "sessions:set-role bypasses the sandbox gate").toBe(false);
  expect(body.includes("confirmedTileIds(confirmedTiles)"), "the confirmed ids reach the gate, sanitised").toBe(true);
});

test("sessions:set-lead starts the deck-control endpoint, then moves the crown through the gate", () => {
  const body = ipcHandler("sessions:set-lead");
  expect(body.includes("setLeadGated("), "sessions:set-lead must relaunch through the sandbox gate").toBe(true);
  expect(body.includes("service.setLead("), "sessions:set-lead bypasses the sandbox gate").toBe(false);
  expect(body.includes("confirmedTileIds(confirmedTiles)"), "the confirmed ids reach the gate, sanitised").toBe(true);
  expect(body.indexOf("ensureControlServer()"), "the bridge cannot be minted before the endpoint runs").toBeGreaterThanOrEqual(0);
  expect(body.indexOf("ensureControlServer()")).toBeLessThan(body.indexOf("setLeadGated("));
});

test("the Deck process hands the lead bridge revocation to the service", () => {
  expect(INDEX_SRC.includes("service.setLeadBridgeRevoker("), "a demoted lead's token would stay valid").toBe(true);
});

test("deck-control's restartSession respawns through restartSessionGated", () => {
  const body = indexBracedBody(/restartSession:\s*async\s*\(id\)\s*=>\s*\{/, "restartSession");
  expect(body.includes("restartSessionGated("), "deck_restart_session must go through the sandbox gate").toBe(true);
});

test("no spawn path calls service.restart( outside ensureSupervisor (the one sandbox-exempt tile)", () => {
  const supervisorBody = indexBracedBody(
    /const ensureSupervisor = async \([^)]*\): Promise<SessionRuntime \| null> => \{/,
    "ensureSupervisor"
  );
  expect(count(IPC_SRC, "service.restart("), "ipc.ts restarts a tile without the sandbox gate").toBe(0);
  expect(
    count(INDEX_SRC, "service.restart("),
    "index.ts restarts a tile without the sandbox gate outside ensureSupervisor"
  ).toBe(count(supervisorBody, "service.restart("));
});

test("workspace:restore gates the sandbox before restoring any session", () => {
  const productionGate = (deps: string) => /^\s*gateSandboxForCwds\s*,?$/m.test(deps);
  const registerIpc = (params = "", body = "") => `function registerIpc(${params}) { ${body} }`;
  expect(importsProductionGate(IPC_SRC)).toBe(true);
  expect(hasGateShadow(IPC_SRC)).toBe(false);
  expect(productionGate(workspaceRestoreDeps(IPC_SRC))).toBe(true);
  expect(productionGate(workspaceRestoreDeps("registerWorkspaceRestoreHandler(regHandle, { gateSandboxForCwds })"))).toBe(true);
  expect(productionGate(workspaceRestoreDeps("registerWorkspaceRestoreHandler(regHandle, { /* gateSandboxForCwds */ })"))).toBe(false);
  expect(productionGate(workspaceRestoreDeps("registerWorkspaceRestoreHandler(regHandle, { gateSandboxForCwds: async () => {} })"))).toBe(false);
  expect(hasGateShadow(registerIpc("", "const gateSandboxForCwds = async () => {}"))).toBe(true);
  expect(hasGateShadow(registerIpc("gateSandboxForCwds", ""))).toBe(true);
});

test("diff:review refuses a cwd outside the sandbox copy instead of relocating the reviewer", () => {
  expect(
    /cwdOutsideRoot:\s*'refuse'/.test(ipcHandler("diff:review")),
    "diff:review would silently review the clone root instead of the requested dir"
  ).toBe(true);
});

test("template:apply gates once with the real sandboxGate, before 'replace' clears the grid, and hands that root to every tile", () => {
  const body = ipcHandler("template:apply");
  const gateCall = /const sandboxRoot = [^\n]*await sandboxGate\(\)/.exec(body);
  expect(gateCall, "template:apply no longer runs the real sandbox gate for the batch").not.toBeNull();
  expect(
    gateCall!.index < body.indexOf("if (mode === 'replace')"),
    "template:apply clears the grid before the sandbox gate can refuse"
  ).toBe(true);
  expect(
    /sandboxGate:\s*async \(\) => sandboxRoot\b/.test(body),
    "template:apply tiles do not receive the batch's gated root"
  ).toBe(true);
});

test("stripMainOnlySessionFields removes the six main-only fields, keeps the rest and keeps an adopted worktree", () => {
  const hostile: CreateSessionInput = {
    name: "tile",
    agent: "team-lead",
    prompt: "p",
    args: "--x",
    worktree: { path: "C:/repo/.worktrees/feature", branch: "feature" },
    supervisor: true,
    strictMcpConfig: true,
    disallowedTools: ["Bash"],
    mcpConfig: "C:/elsewhere/mcp.json",
    appendSystemPromptFile: "C:/elsewhere/prompt.md",
    peerTools: ["list_peers"]
  };
  const stripped = stripMainOnlySessionFields(hostile);
  for (const field of ["supervisor", "strictMcpConfig", "disallowedTools", "mcpConfig", "appendSystemPromptFile", "peerTools"]) {
    expect(stripped, `${field} survived the strip`).not.toHaveProperty(field);
  }
  expect(stripped, "WorktreesView adopts an existing worktree by sending it").toEqual({
    name: "tile",
    agent: "team-lead",
    prompt: "p",
    args: "--x",
    worktree: { path: "C:/repo/.worktrees/feature", branch: "feature" }
  });
  expect(hostile.mcpConfig, "the caller's own object was mutated").toBe("C:/elsewhere/mcp.json");
  expect(stripMainOnlySessionFields(undefined)).toEqual({});
});

test("the fields stripped from a session request are exactly the CreateSessionInput fields the shared types annotate as main-only", () => {
  const source = readFileSync(join(import.meta.dir, "..", "desktop", "src", "shared", "types.ts"), "utf-8");
  const head = source.indexOf("export interface CreateSessionInput");
  expect(head, "CreateSessionInput is no longer declared in the shared types").toBeGreaterThanOrEqual(0);
  const body = extractBracedBody(source, source.indexOf("{", head));
  const documented = new Map<string, string>();
  let comment: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const field = /^ {2}(\w+)\??:/.exec(line);
    if (field) {
      documented.set(field[1]!, comment.join(" "));
      comment = [];
    } else if (/^\s*(\/\*\*|\*)/.test(line)) {
      comment.push(line.trim());
    }
  }
  expect(
    [...documented.keys()].sort(),
    "the scan of CreateSessionInput in types.ts missed a field (declared as readonly or at another indentation) or SESSION_FIELD_ORIGIN lists one the interface lacks"
  ).toEqual([...SESSION_FIELDS].sort());
  const annotated = [...documented]
    .filter(([, text]) => /MAIN-only|strips it from the renderer's request/.test(text))
    .map(([name]) => name)
    .sort();
  expect(annotated.length, "no field is annotated main-only: the scan matches nothing").toBeGreaterThan(0);
  const everyField = Object.fromEntries([...documented.keys()].map((name) => [name, "x"]));
  const kept = Object.keys(stripMainOnlySessionFields(everyField as unknown as CreateSessionInput));
  const stripped = [...documented.keys()].filter((name) => !kept.includes(name)).sort();
  expect(
    stripped,
    "a field is stripped but not annotated main-only in types.ts, or annotated main-only but still passes the strip"
  ).toEqual(annotated);
});

test("sessions:create spawns from the stripped input", () => {
  const body = ipcHandler("sessions:create");
  const strip = /const (\w+) = stripMainOnlySessionFields\(input\)/.exec(body);
  expect(strip, "sessions:create forwards the whole input").not.toBeNull();
  expect(
    new RegExp(`createSessionWithWorktree\\(\\s*service,\\s*getConfig\\(\\)\\.projectDir,\\s*${strip![1]}\\s*,`).test(body),
    "sessions:create spawns from the unstripped input"
  ).toBe(true);
});

function leadCreateService(
  previous: { id: string; status: string; activity?: string; needsAttention?: boolean; lead?: boolean; pid?: number; spawnGeneration?: number } | null,
  options: { restartFails?: boolean; stillLead?: boolean; pendingChange?: boolean } = {}
) {
  const calls: string[] = [];
  const service = {
    getLead: () => {
      calls.push("getLead");
      return previous as SessionRuntime | null;
    },
    create(input: CreateSessionInput) {
      calls.push(`create:${input.lead === true}`);
      return { id: "new-tile" } as SessionRuntime;
    },
    lastOutputAt: () => null,
    hasPendingChange: () => options.pendingChange === true,
    list: () =>
      previous
        ? ([{ name: previous.id, activity: "idle", needsAttention: false, lead: options.stillLead === true, ...previous }] as unknown as SessionRuntime[])
        : [],
    restart(id: string, _plan: unknown, restartOptions?: { replaceLive?: boolean; guard?: () => void }) {
      try {
        restartOptions?.guard?.();
      } catch (error) {
        return Promise.reject(error);
      }
      calls.push(`restart:${id}:${restartOptions?.replaceLive === true}`);
      return options.restartFails ? Promise.reject(new Error("pty gone")) : Promise.resolve({} as SessionRuntime);
    }
  } as unknown as SessionService;
  return { service, calls };
}

test("a create that takes the crown relaunches the previous holder while it runs, after the new tile exists", async () => {
  const { service, calls } = leadCreateService({ id: "old", status: "running" });

  const out = await createSessionWithWorktree(service, PROJECT, { lead: true }, NO_SANDBOX);

  expect(out.id).toBe("new-tile");
  expect(calls, "the holder is read before the create, relaunched in place after it").toEqual(["getLead", "create:true", "restart:old:true"]);
});

test("a create that takes the crown relaunches nothing when the previous holder is exited or kept the crown", async () => {
  for (const [label, previous, options] of [
    ["exited", { id: "old", status: "exited" }, {}],
    ["still the lead", { id: "old", status: "running" }, { stillLead: true }],
    ["no previous lead", null, {}]
  ] as const) {
    const { service, calls } = leadCreateService(previous, options);
    await createSessionWithWorktree(service, PROJECT, { lead: true }, NO_SANDBOX);
    expect(calls.filter((call) => call.startsWith("restart")), label).toEqual([]);
  }
});

test("a create without the lead flag never reads or relaunches the lead", async () => {
  const { service, calls } = leadCreateService({ id: "old", status: "running" });

  await createSessionWithWorktree(service, PROJECT, {}, NO_SANDBOX);
  await createSessionWithWorktree(service, PROJECT, { lead: true, supervisor: true }, NO_SANDBOX);

  expect(calls).toEqual(["create:false", "create:true"]);
});

test("a failed relaunch of the previous holder is reported and the created tile is still returned", async () => {
  const { onDeckError } = await import("../desktop/src/main/log");
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  try {
    const { service, calls } = leadCreateService({ id: "old", status: "running" }, { restartFails: true });

    const out = await createSessionWithWorktree(service, PROJECT, { lead: true }, NO_SANDBOX);

    expect(out.id, "the tile exists, so the call does not reject").toBe("new-tile");
    expect(calls).toContain("restart:old:true");
    expect(reports.some((text) => text.includes("was not relaunched")), "the failure leaves a trace").toBe(true);
  } finally {
    onDeckError(() => {});
  }
});

async function withDeckErrors<T>(run: (reports: string[]) => Promise<T>): Promise<T> {
  const { onDeckError } = await import("../desktop/src/main/log");
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  try {
    return await run(reports);
  } finally {
    onDeckError(() => {});
  }
}

test("a create that takes the crown waits for the previous holder's turn to end before relaunching it, with no confirmation", async () => {
  await withDeckErrors(async (reports) => {
    const previous = { id: "old", status: "running", activity: "working" };
    const { service, calls } = leadCreateService(previous);
    const { clock, advance } = fakeLaunchClock(CLOCK_START);

    const run = createSessionWithWorktree(service, PROJECT, { lead: true }, waitingDeps(clock));
    await advance(5000);
    expect(calls, "the new tile exists, the holder is not relaunched mid-turn").toEqual(["getLead", "create:true"]);
    previous.activity = "idle";
    await advance(500);

    expect((await reachedWithin(run, "the lead create")).id).toBe("new-tile");
    expect(calls).toEqual(["getLead", "create:true", "restart:old:true"]);
    expect(reports, "a turn that ended on its own leaves no trace").toEqual([]);
  });
});

test("a create that takes the crown relaunches the previous holder at the deadline and traces which tile was cut", async () => {
  await withDeckErrors(async (reports) => {
    const { service, calls } = leadCreateService({ id: "old", status: "running", activity: "working" });
    const { clock, advance } = fakeLaunchClock(CLOCK_START);

    const run = createSessionWithWorktree(service, PROJECT, { lead: true }, waitingDeps(clock));
    await advance(LAUNCH_TURN_WAIT_MS - 1);
    expect(calls.filter((call) => call.startsWith("restart")), "the wait lasts the whole deadline").toEqual([]);
    await advance(1);

    expect((await reachedWithin(run, "the lead create")).id).toBe("new-tile");
    expect(calls).toContain("restart:old:true");
    expect(reports.some((text) => text.includes("old") && text.includes("busy")), "the cut turn is named").toBe(true);
  });
});

test("a create that takes the crown does not wait for a previous holder whose activity is unreadable or that awaits an answer, and traces it", async () => {
  await withDeckErrors(async (reports) => {
    for (const [label, previous, reason] of [
      ["unreadable", { id: "old", status: "running", activity: "unknown" }, "unknown"],
      ["awaiting", { id: "old", status: "running", activity: "idle", needsAttention: true }, "attention"]
    ] as const) {
      reports.length = 0;
      const { service, calls } = leadCreateService(previous);
      const { clock, timers } = fakeLaunchClock(CLOCK_START);

      await reachedWithin(createSessionWithWorktree(service, PROJECT, { lead: true }, waitingDeps(clock)), label);

      expect(calls, label).toContain("restart:old:true");
      expect(timers(), `${label}: no wait`).toBe(0);
      expect(reports.some((text) => text.includes(reason)), `${label}: traced`).toBe(true);
    }
  });
});

test("a create that takes the crown does not relaunch the previous holder when something changed it during the wait, and traces it", async () => {
  type Previous = { id: string; status: string; activity: string; lead?: boolean; pid: number; spawnGeneration: number };
  const changes: Array<[string, (previous: Previous, options: { pendingChange?: boolean }) => void]> = [
    ["crowned again", (previous) => void (previous.lead = true)],
    [
      "relaunched by someone else",
      (previous) => {
        previous.pid = 200;
        previous.spawnGeneration = 2;
      }
    ],
    ["relaunched by someone else into a process that got the same pid", (previous) => void (previous.spawnGeneration = 2)],
    ["closed", (previous) => void (previous.status = "exited")],
    ["a role change or a lead move started on it", (_previous, options) => void (options.pendingChange = true)]
  ];
  await withDeckErrors(async (reports) => {
    for (const [label, change] of changes) {
      reports.length = 0;
      const previous: Previous = { id: "old", status: "running", activity: "working", pid: 100, spawnGeneration: 1 };
      const options: { pendingChange?: boolean } = {};
      const { service, calls } = leadCreateService(previous, options);
      const { clock, advance } = fakeLaunchClock(CLOCK_START);

      const run = createSessionWithWorktree(service, PROJECT, { lead: true }, waitingDeps(clock));
      await advance(5000);
      change(previous, options);
      previous.activity = "idle";
      await advance(500);

      expect((await reachedWithin(run, label)).id, label).toBe("new-tile");
      expect(calls.filter((call) => call.startsWith("restart")), `${label}: the stale relaunch is not made`).toEqual([]);
      expect(reports.some((text) => text.includes("was not relaunched")), `${label}: traced`).toBe(true);
    }
  });
});

test("a relaunch of the previous holder that fails after its turn was cut leaves one trace that carries the cut", async () => {
  await withDeckErrors(async (reports) => {
    const { service } = leadCreateService({ id: "old", status: "running", activity: "working" }, { restartFails: true });
    const { clock, advance } = fakeLaunchClock(CLOCK_START);

    const run = createSessionWithWorktree(service, PROJECT, { lead: true }, waitingDeps(clock));
    await advance(LAUNCH_TURN_WAIT_MS);
    await reachedWithin(run, "the lead create");

    expect(reports, "one fact, not a cut announced and a failure").toHaveLength(1);
    expect(reports[0]).toContain("was not relaunched");
    expect(reports[0], "the failure names the turn that was still running").toContain("busy");
  });
});
