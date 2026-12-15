// Deliberately synchronous: an async resolveMcpConfig/buildMintTeamLeadBridge
// would force SessionService.create() to become async, adding a microtask yield
// point to every session creation, not only team-lead ones.
// The deck-control lazy start is instead proactive: ipc.ts's sessions:create
// handler awaits ensureControlServer() itself before ever calling
// SessionService.create().

import { test, expect, mock } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractBracedBody, extractParenBody, findMatchingClose } from "./_braced-body";
import {
  effectiveAgent,
  isTeamLeadAgent,
  wantsDeckLeadPlugin,
  wantsTeamLeadBridge,
  resolveMcpConfig,
  buildMintTeamLeadBridge,
  wireTileDisappearance,
  type TeamLeadBridgeInput,
  type MintTeamLeadBridge,
  type ResolvedMcpConfig,
  type DeckControlServerLike
} from "../desktop/src/main/team-lead-bridge";
import { startDeckControl, type DeckControlDeps } from "../desktop/src/main/deck-control";
import { TEAM_LEAD_DECK_TOOLS, writeTeamLeadMcpConfig } from "../desktop/src/main/supervisor";
import { sanitizeFlagValue } from "../desktop/src/main/session-command";
import { NOTES_TOOLS, OPERATOR_TOOLS } from "../shared/mount-ceiling";

const SESSION_SERVICE_PATH = join(import.meta.dir, "..", "desktop", "src", "main", "session-service.ts");
const INDEX_PATH = join(import.meta.dir, "..", "desktop", "src", "main", "index.ts");
const IPC_PATH = join(import.meta.dir, "..", "desktop", "src", "main", "ipc.ts");

function fakeMint(result: { mcpConfig: string; callerId: string } | null): MintTeamLeadBridge {
  return () => result;
}

// ----- behavioural proofs on the decision (resolveMcpConfig/wantsTeamLeadBridge) -----

test("marker true + agent team-lead + no existing mcpConfig -> mints and uses the bridge", () => {
  const mint = mock(fakeMint({ mcpConfig: "/state/team-lead-abc.json", callerId: "team-lead-abc" }));
  const report = mock(() => {});
  const result = resolveMcpConfig({}, "team-lead", true, mint, report);
  expect(result).toEqual({
    mcpConfig: "/state/team-lead-abc.json",
    callerId: "team-lead-abc"
  });
  expect(mint).toHaveBeenCalledTimes(1);
  expect(report).not.toHaveBeenCalled();
});

test("marker FALSE for a resolved team-lead refuses the bridge and reports the degradation", () => {
  const mint = mock(fakeMint({ mcpConfig: "/state/should-not-be-used.json", callerId: "x" }));
  const report = mock((_scope: string, _message: string) => {});
  const result = resolveMcpConfig({}, "team-lead", false, mint, report);
  expect(result).toBeUndefined();
  expect(mint).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[1]).toContain("marker");
});

test("an ambiguous --agent argument refuses the bridge and identifies the session in the report", () => {
  const mint = mock(fakeMint({ mcpConfig: "/state/should-not-be-used.json", callerId: "x" }));
  const report = mock((_scope: string, _message: string) => {});
  const result = resolveMcpConfig({ name: "template lead" }, "", false, mint, report, "args contain a backslash");
  expect(result).toBeUndefined();
  expect(mint).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[1]).toContain("template lead");
});

test("PROOF (Q1 non-regression): a stray `teamLeadDeckBridge` JSON property ON `input` itself has NO effect -- only the separate `marker` parameter can grant the bridge", () => {
  // The session-create handler forwards its input verbatim rather than
  // reconstructing it field by field, and that channel is remote-reachable by a
  // paired companion client, not just the local renderer.
  // The input type does not declare a teamLeadDeckBridge field, but an attacker
  // does not go through the compiler: a plain object can still carry that extra
  // property at runtime regardless of the type.
  // The real handler always computes marker itself from server-side context and
  // never reads it off input -- simulated here by passing false regardless of
  // what the hostile object carries.
  const hostileInput = { teamLeadDeckBridge: true } as unknown as TeamLeadBridgeInput;
  const mint = mock(fakeMint({ mcpConfig: "/state/should-not-be-used.json", callerId: "x" }));
  const report = mock(() => {});
  const result = resolveMcpConfig(hostileInput, "team-lead", false, mint, report);
  expect(result).toBeUndefined();
  expect(mint).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledTimes(1);
});

test("marker true but agent is NOT team-lead -> no mcpConfig, mint never called", () => {
  const mint = mock(fakeMint({ mcpConfig: "/state/x.json", callerId: "x" }));
  const result = resolveMcpConfig({}, "developer", true, mint, () => {});
  expect(result).toBeUndefined();
  expect(mint).not.toHaveBeenCalled();
});

test("an explicit input.mcpConfig always wins and is never overwritten, even with marker true", () => {
  const mint = mock(fakeMint({ mcpConfig: "/state/from-mint.json", callerId: "x" }));
  const result = resolveMcpConfig({ mcpConfig: "/state/already-set.json" }, "team-lead", true, mint, () => {});
  expect(result).toEqual({ mcpConfig: "/state/already-set.json" });
  expect(mint).not.toHaveBeenCalled();
});

test("PROOF 3: mint returning null (deck-control server not started -- ipc.ts's proactive ensureControlServer() was skipped or failed) does not throw -- reports and continues without a bridge", () => {
  const mint = mock(fakeMint(null));
  const report = mock(() => {});
  let thrown: unknown = null;
  let result: ReturnType<typeof resolveMcpConfig>;
  try {
    result = resolveMcpConfig({}, "team-lead", true, mint, report);
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeNull();
  expect(result).toBeUndefined();
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[0]).toBe("session");
});

test("PROOF 3b: mint THROWING synchronously does not propagate -- reports and continues without a bridge", () => {
  const mint: MintTeamLeadBridge = () => {
    throw new Error("controlServer.mintCaller blew up");
  };
  const report = mock(() => {});
  let thrown: unknown = null;
  let result: ReturnType<typeof resolveMcpConfig>;
  try {
    result = resolveMcpConfig({}, "team-lead", true, mint, report);
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeNull();
  expect(result).toBeUndefined();
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[0]).toBe("session");
  expect(report.mock.calls[0]?.[2]).toBeInstanceOf(Error);
});

test("MUTATION PROOF: a predicate that drops the marker check would wrongly grant the bridge to a template-shaped call", () => {
  // Negative control (guard-coverage discipline): the REAL predicate refuses
  // a template-shaped call (marker false), then a one-line mutation dropping
  // the marker check (the shape a careless refactor could introduce) is
  // shown to flip the SAME input to true -- the test genuinely discriminates
  // the guarded behaviour from the unguarded one, not passing on either.
  expect(wantsTeamLeadBridge({}, "team-lead", false)).toBe(false);

  const unconditionalMutant = (input: { mcpConfig?: string }, sanitizedAgent: string): boolean =>
    !input.mcpConfig?.trim() && sanitizedAgent === "team-lead"; // marker parameter dropped
  expect(unconditionalMutant({}, "team-lead")).toBe(true);
});

test("wantsTeamLeadBridge: agent comparison is exact, not a prefix/substring match", () => {
  expect(wantsTeamLeadBridge({}, "team-lead-2", true)).toBe(false);
  expect(wantsTeamLeadBridge({}, "", true)).toBe(false);
});

test("deck-lead plugin eligibility follows an effective bridge, a trusted embedded mint, or the supervisor marker", () => {
  expect(wantsDeckLeadPlugin({ mcpConfig: "/state/team-lead.json", callerId: "team-lead-1" }, false, false)).toBe(true);
  expect(wantsDeckLeadPlugin({ mcpConfig: "/state/custom.json" }, false, false)).toBe(false);
  expect(wantsDeckLeadPlugin(undefined, false, true)).toBe(true);
  expect(wantsDeckLeadPlugin(undefined, true, false)).toBe(true);
});

test("MUTATION PROOF: treating any mcpConfig as a granted bridge would enable the role plugin without a caller", () => {
  const explicitWithoutCaller: ResolvedMcpConfig = { mcpConfig: "/state/custom.json" };
  expect(wantsDeckLeadPlugin(explicitWithoutCaller, false, false)).toBe(false);
  const mutant = (resolved: ResolvedMcpConfig | undefined, supervisor: boolean, embeddedMint: boolean): boolean =>
    supervisor || resolved?.mcpConfig !== undefined || embeddedMint;
  expect(mutant(explicitWithoutCaller, false, false)).toBe(true);
});

test("a demo tile mounts its explicit config as is: no bridge minted, no caller, no deck-lead plugin", () => {
  const mint = mock(fakeMint({ mcpConfig: "/state/from-mint.json", callerId: "x" }));
  const resolved = resolveMcpConfig({ mcpConfig: "/state/demo-mcp-ab12.json" }, "demo", false, mint, () => {});
  expect(resolved).toEqual({ mcpConfig: "/state/demo-mcp-ab12.json" });
  expect(mint).not.toHaveBeenCalled();
  expect(wantsTeamLeadBridge({}, "demo", true)).toBe(false);
  expect(wantsDeckLeadPlugin(resolved, false, false)).toBe(false);
});

test("a demo tile's token is released by the tile's final removal or clean exit, not by a crash", async () => {
  let released = 0;
  let n = 0;
  const srv = await startDeckControl({
    inboxMandates: { request: () => {}, release: () => {}, releaseTile: () => {} },
    listSessions: () => [],
    getSpawnCap: () => 8,
    approveSpawn: async (entries: unknown[]) => ({ pending: false, decisions: entries.map(() => true) }),
    confirmSpawnShellFields: async () => true,
    waitForPeer: async (id: string) => `peer-${id}`,
    armSpawnAck: () => {},
    writeEmbeddedPrompt: (id: string) => `/state/embedded-agent-${id}.md`,
    sandboxEnabled: () => false,
    mintDemoTile: async () => ({
      mcpConfig: "/state/demo-mcp.json",
      release: () => {
        released++;
      }
    }),
    spawnSession: async (input: { name?: string }) => ({ id: `tile-${++n}`, name: input.name ?? "demo", peerId: "p" })
  } as unknown as DeckControlDeps);
  try {
    const events = new EventEmitter();
    wireTileDisappearance(events, {
      forgetTile: () => {},
      report: () => {},
      revokeCallerForSession: (id) => srv.revokeCallerForSession(id),
      cleanupMcpFile: () => {}
    });
    const spawn = async (): Promise<string> => {
      const res = await fetch(`${srv.url}/call`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` },
        body: JSON.stringify({ tool: "deck_spawn_session", args: { name: "demo", embedded_agent: "demo" } })
      });
      const body = (await res.json()) as { ok: boolean; error?: string; result?: { session: { id: string } } };
      expect(body.error).toBeUndefined();
      return body.result!.session.id;
    };

    const first = await spawn();
    events.emit("exit", { id: first, exitCode: 1 });
    expect(released, "a crashed tile stays restartable and keeps its token").toBe(0);
    events.emit("exit", { id: first, exitCode: 0 });
    expect(released).toBe(1);

    const second = await spawn();
    events.emit("removed", { id: second });
    expect(released).toBe(2);
  } finally {
    srv.close();
  }
});

// ----- isTeamLeadAgent: the single predicate all three marker call sites share -----

test("isTeamLeadAgent: exact match only, not a prefix/substring, and false on empty/undefined", () => {
  expect(isTeamLeadAgent("team-lead")).toBe(true);
  expect(isTeamLeadAgent("team-lead-2")).toBe(false);
  expect(isTeamLeadAgent("Team-Lead")).toBe(false);
  expect(isTeamLeadAgent("")).toBe(false);
  expect(isTeamLeadAgent(undefined)).toBe(false);
});

const NOT_PLAIN = "not a plain sequence";

test("effectiveAgent follows the last --agent argument and fails closed on one without a value", () => {
  expect(effectiveAgent("team-lead", '--agent "developer"')).toEqual({ agent: "developer" });
  expect(effectiveAgent("developer", '--agent "developer" --agent "team-lead"')).toEqual({ agent: "team-lead" });
  const valueless = effectiveAgent("team-lead", '--agent --model "opus"');
  expect(valueless.agent).toBeUndefined();
  expect(valueless.ambiguity).toContain("not followed by a simple value");
});

test("effectiveAgent keeps the agent field when args carry no --agent, and reads an args-only agent", () => {
  expect(effectiveAgent("team-lead", '--model "opus"')).toEqual({ agent: "team-lead" });
  expect(effectiveAgent("team-lead", undefined)).toEqual({ agent: "team-lead" });
  expect(effectiveAgent(undefined, '--agent "team-lead" --model "opus"')).toEqual({ agent: "team-lead" });
  expect(effectiveAgent("", '--agent "team-leader"')).toEqual({ agent: "team-leader" });
});

test("effectiveAgent is ambiguous on an empty value, a glued suffix, or an --agent= form", () => {
  for (const args of ['--agent ""', '--agent "team-lead"x', "--agent=team-lead"]) {
    const r = effectiveAgent("team-lead", args);
    expect(r.agent, args).toBeUndefined();
    expect(r.ambiguity, args).toContain(NOT_PLAIN);
  }
});

test("effectiveAgent reports no ambiguity when no team-lead bridge is at stake", () => {
  expect(effectiveAgent("developer", "--foo $(echo x) # y")).toEqual({ agent: undefined });
  expect(effectiveAgent(undefined, '--agent --model "opus"')).toEqual({ agent: undefined });
});

// Each args below makes the shell (or cmd.exe) run something other than what a
// text reading of --agent sees; the reason names the rule that refused it.
const SHELL_AMBIGUOUS_ARGS: ReadonlyArray<readonly [string, string]> = [
  ['--ag"e"nt evil', NOT_PLAIN],
  ["--ag${U}ent evil", NOT_PLAIN],
  ["--{agent,} evil", NOT_PLAIN],
  ["--agen? evil", NOT_PLAIN],
  ["--agen[t] evil", NOT_PLAIN],
  ['--agent "evil" ; --agent "team-lead"', NOT_PLAIN],
  ['"x --agent "team-lead" y"', NOT_PLAIN],
  ["--ag^ent evil", NOT_PLAIN],
  ['--ag""ent "evil"', NOT_PLAIN],
  ["--ag''ent \"evil\"", NOT_PLAIN],
  ['--a\\gent "evil"', NOT_PLAIN],
  ['--agent "evil" # --agent "team-lead"', NOT_PLAIN],
  ['--agent "team-lead" $(echo --agent evil)', NOT_PLAIN],
  ['--agent "team-lead" `echo --agent evil`', NOT_PLAIN],
  ["--agent  evil", NOT_PLAIN],
  ['--agents \'{"team-lead":{"prompt":"x"}}\'', NOT_PLAIN],
  ["--agents profiles.json", "--agents"],
  ["--append-system-prompt --agent team-lead", "right after another flag"],
  ["--model @q --agent team-lead", NOT_PLAIN]
];

test("effectiveAgent fails closed on every shell construct that can desynchronise the text reading from the CLI", () => {
  for (const [args, motif] of SHELL_AMBIGUOUS_ARGS) {
    const r = effectiveAgent("team-lead", args);
    expect(r.agent, args).toBeUndefined();
    expect(r.ambiguity, args).toContain(motif);
  }
});

// Every distinct args shape found in the persisted templates, workspaces and
// sessions files on the development machine, plus the legacy unquoted form.
const KORY_PRODUCED_TEAM_LEAD_ARGS: readonly string[] = [
  '--agent "team-lead"',
  "--agent team-lead",
  '--agent team-lead --model "opus[1m]"',
  '--agent "team-lead" --model "clodex:openai-oauth:gpt-5.6-sol"',
  '--agent "developer" --agent "team-lead"'
];

// create() imports node-pty and cannot be loaded under bun test, so its two
// statements deciding the bridge are extracted verbatim and executed with the
// real effectiveAgent/resolveMcpConfig/sanitizeFlagValue injected.
function extractCreateBridgeDecision(src: string): string {
  const head = "const launched = effectiveAgent(agent, input.args)";
  const start = src.indexOf(head);
  if (start === -1 || src.indexOf(head, start + 1) !== -1) {
    throw new Error(`session-service.ts: expected exactly 1 "${head}"`);
  }
  const callHead = "const resolvedMcpConfig = resolveMcpConfig(";
  const callIdx = src.indexOf(callHead, start);
  if (callIdx === -1 || callIdx - start > 300) throw new Error(`"${callHead}" does not follow "${head}"`);
  const openIdx = callIdx + callHead.length - 1;
  return `${src.slice(start, openIdx)}(${extractParenBody(src, openIdx)})\nconst mcpConfig = resolvedMcpConfig?.mcpConfig\nreturn { mcpConfig, callerId: resolvedMcpConfig?.callerId }`;
}

function extractFlagValue(src: string): (field: string, raw: string | undefined, report: (scope: string, message: string) => void) => string {
  const head = "private flagValue(field: string, raw: string | undefined): string {";
  const start = src.indexOf(head);
  if (start === -1 || src.indexOf(head, start + 1) !== -1) {
    throw new Error(`session-service.ts: expected exactly 1 "${head}"`);
  }
  // eslint-disable-next-line no-new-func -- extracted from the real source text, not user input
  const fn = new Function("field", "raw", "sanitizeFlagValue", "reportError", extractBracedBody(src, start + head.length - 1));
  return (field, raw, report) => fn(field, raw, sanitizeFlagValue, report) as string;
}

function runCreateBridgeDecision(agent: string, input: { args?: string; name?: string }, marker: boolean, crowned = false) {
  const src = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const flagValue = extractFlagValue(src);
  const mintCalls: string[] = [];
  const reports: string[] = [];
  // eslint-disable-next-line no-new-func -- extracted from the real source text, not user input
  const run = new Function(
    "effectiveAgent",
    "resolveMcpConfig",
    "sanitizeFlagValue",
    "reportError",
    "agent",
    "input",
    "opts",
    "crowned",
    extractCreateBridgeDecision(src)
  );
  const result = run.call(
    {
      sandboxBridgeRefusal: () => undefined,
      mintTeamLeadBridge: () => {
        mintCalls.push("called");
        return { mcpConfig: "/state/team-lead-mcp-create.json", callerId: "team-lead-create" };
      },
      flagValue: (field: string, raw: string | undefined) =>
        flagValue(field, raw, (_scope, message) => reports.push(message))
    },
    effectiveAgent,
    resolveMcpConfig,
    sanitizeFlagValue,
    (_scope: string, message: string) => reports.push(message),
    agent,
    input,
    { teamLeadDeckBridge: marker },
    crowned
  ) as { mcpConfig: string | undefined; callerId?: string };
  return { ...result, mintCalls: mintCalls.length, reports };
}

function extractDeckLeadPluginDecision(src: string, head: string): string {
  const start = src.indexOf(head);
  if (start === -1 || src.indexOf(head, start + 1) !== -1) {
    throw new Error(`session-service.ts: expected exactly 1 "${head}"`);
  }
  const open = src.indexOf("{", start);
  if (open === -1) throw new Error(`session-service.ts: missing block after "${head}"`);
  return src.slice(start, findMatchingClose(src, open, "{", "}", true));
}

function runCreateDeckLeadPluginDecision(
  resolvedMcpConfig: ResolvedMcpConfig | undefined,
  supervisor: boolean | undefined,
  hasDeckLeadTools = false
): string[] {
  const src = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = `${extractDeckLeadPluginDecision(
    src,
    "if (wantsDeckLeadPlugin(resolvedMcpConfig, def.supervisor, opts?.hasDeckLeadTools === true))"
  )}\nreturn [...this.deckLeadPluginTiles]`;
  // eslint-disable-next-line no-new-func -- extracted from the real source text, not user input
  const run = new Function("wantsDeckLeadPlugin", "resolvedMcpConfig", "opts", "def", body);
  return run.call(
    { deckLeadPluginTiles: new Set<string>() },
    wantsDeckLeadPlugin,
    resolvedMcpConfig,
    { hasDeckLeadTools },
    { id: "tile", supervisor }
  ) as string[];
}

function runRestoreDeckLeadPluginDecision(args: string | undefined, supervisor: boolean | undefined): string[] {
  const src = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const head = "const { agent, ambiguity } = effectiveAgent(undefined, d.args)";
  const start = src.indexOf(head);
  if (start === -1 || src.indexOf(head, start + 1) !== -1) {
    throw new Error(`session-service.ts: expected exactly 1 "${head}"`);
  }
  const decision = extractDeckLeadPluginDecision(src, "if (wantsDeckLeadPlugin(resolvedMcpConfig, d.supervisor, false))");
  const body = `${src.slice(start, src.indexOf(decision, start))}${decision}\nreturn [...this.deckLeadPluginTiles]`;
  // eslint-disable-next-line no-new-func -- extracted from the real source text, not user input
  const run = new Function("effectiveAgent", "isTeamLeadAgent", "resolveMcpConfig", "wantsDeckLeadPlugin", "reportError", "d", body);
  return run.call(
    {
      deckLeadPluginTiles: new Set<string>(),
      sandboxBridgeRefusal: () => undefined,
      mintTeamLeadBridge: fakeMint({ mcpConfig: "/state/team-lead-mcp-restore.json", callerId: "team-lead-restore" })
    },
    effectiveAgent,
    isTeamLeadAgent,
    resolveMcpConfig,
    wantsDeckLeadPlugin,
    () => {},
    { id: "tile", args, supervisor, name: "restored" }
  ) as string[];
}

test("create() mints the bridge for a template entry whose agent is carried only in args", () => {
  const r = runCreateBridgeDecision("", { args: '--agent "team-lead"', name: "lead" }, true);
  expect(r.mcpConfig).toBe("/state/team-lead-mcp-create.json");
  expect(r.callerId).toBe("team-lead-create");
  expect(r.mintCalls).toBe(1);
});

test("SessionService create() grants the role plugin only to an effective bridge, a trusted embedded mint, or a supervisor", () => {
  expect(runCreateDeckLeadPluginDecision({ mcpConfig: "/state/team-lead.json", callerId: "team-lead-1" }, undefined)).toEqual(["tile"]);
  expect(runCreateDeckLeadPluginDecision({ mcpConfig: "/state/custom.json" }, undefined)).toEqual([]);
  expect(runCreateDeckLeadPluginDecision(undefined, undefined, true)).toEqual(["tile"]);
  expect(runCreateDeckLeadPluginDecision(undefined, undefined)).toEqual([]);
  expect(runCreateDeckLeadPluginDecision(undefined, true)).toEqual(["tile"]);
});

test("SessionService restoreFrom() rederives the role plugin from the restored agent or supervisor", () => {
  expect(runRestoreDeckLeadPluginDecision("--agent team-lead", undefined)).toEqual(["tile"]);
  expect(runRestoreDeckLeadPluginDecision("--agent developer", undefined)).toEqual([]);
  expect(runRestoreDeckLeadPluginDecision("--agent developer", true)).toEqual(["tile"]);
});

test("create() refuses the bridge to team-leader in args, to an agent field overridden by args, and to an ambiguous --agent", () => {
  expect(runCreateBridgeDecision("", { args: '--agent "team-leader"' }, true)).toEqual({
    mcpConfig: undefined,
    mintCalls: 0,
    reports: []
  });
  expect(runCreateBridgeDecision("team-lead", { args: '--agent "developer"' }, true)).toEqual({
    mcpConfig: undefined,
    mintCalls: 0,
    reports: []
  });
  const ambiguous = runCreateBridgeDecision("", { args: '--agent "team-lead" ; true', name: "template lead" }, true);
  expect(ambiguous.mcpConfig).toBeUndefined();
  expect(ambiguous.mintCalls).toBe(0);
  expect(ambiguous.reports).toHaveLength(1);
  expect(ambiguous.reports[0]).toContain("template lead");
});

for (const [args, motif] of SHELL_AMBIGUOUS_ARGS) {
  test(`create() mints no bridge for a team-lead tile whose args hide the agent behind ${motif}: ${args}`, () => {
    const r = runCreateBridgeDecision("team-lead", { args, name: "shell lead" }, true);
    expect(r.mcpConfig).toBeUndefined();
    expect(r.mintCalls).toBe(0);
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0]).toContain("shell lead");
    expect(r.reports[0]).toContain(motif);
  });
}

for (const args of KORY_PRODUCED_TEAM_LEAD_ARGS) {
  test(`negative control: create() still mints exactly once for the Kory-produced args ${args}`, () => {
    const r = runCreateBridgeDecision("", { args, name: "shell lead" }, true);
    expect(r).toEqual({
      mcpConfig: "/state/team-lead-mcp-create.json",
      callerId: "team-lead-create",
      mintCalls: 1,
      reports: []
    });
  });
}

test("create() reports nothing for a developer tile whose args only mention team-lead in prose", () => {
  expect(
    runCreateBridgeDecision("developer", { args: '--append-system-prompt "report to the team-lead"', name: "dev" }, false)
  ).toEqual({ mcpConfig: undefined, mintCalls: 0, reports: [] });
});

test("create() mints no bridge and reports nothing for a non-team-lead tile with shell constructs in its args", () => {
  expect(runCreateBridgeDecision("developer", { args: "--foo $(echo x) # y", name: "dev" }, false)).toEqual({
    mcpConfig: undefined,
    mintCalls: 0,
    reports: []
  });
});

// TEAM_LEAD_DECK_TOOLS is compared against the live export, not a hand-copied
// literal, so a widening or emptying mutation is caught at both the server-side
// mintCaller scope and the client-side write, the latter via the real
// writeTeamLeadMcpConfig against a throwaway temp dir.

function fakeControlServer(
  mintCaller: DeckControlServerLike["mintCaller"],
  revokeCaller: DeckControlServerLike["revokeCaller"] = () => undefined
): DeckControlServerLike {
  return { url: "http://127.0.0.1:9999", mintCaller, revokeCaller };
}

test("buildMintTeamLeadBridge mints with mintCaller('team-lead', TEAM_LEAD_DECK_TOOLS) and posts exactly that allow-list, the lead role and the operator ceiling", () => {
  const dir = mkdtempSync(join(tmpdir(), "kory-team-lead-bridge-"));
  try {
    const mintCaller = mock((label: string, allowedTools?: readonly string[] | null) => ({
      token: "tok-123",
      callerId: `${label}-abc`
    }));
    const mint = buildMintTeamLeadBridge({
      getControlServer: () => fakeControlServer(mintCaller),
      write: (token, callerId, allowedTools) =>
        writeTeamLeadMcpConfig(
          { dir, mcpScriptPath: "C:/fake/deck-control-mcp.mjs", execPath: "C:/fake/node.exe", controlUrl: "http://127.0.0.1:9999", controlToken: token },
          `${callerId}.json`,
          allowedTools
        )
    });

    const result = mint();
    expect(result).not.toBeNull();

    expect(mintCaller).toHaveBeenCalledTimes(1);
    expect(mintCaller.mock.calls[0]?.[0]).toBe("team-lead");
    expect(mintCaller.mock.calls[0]?.[1]).toEqual(TEAM_LEAD_DECK_TOOLS);
    expect((mintCaller.mock.calls[0] as unknown[])[2], "the bridge is a lead provisioning path, the label alone is not").toBe("lead");

    const written = JSON.parse(readFileSync(result!.mcpConfig, "utf-8"));
    const toolsEnv: string = written.mcpServers["kory-deck"].env.DECK_CONTROL_TOOLS;
    expect(toolsEnv.split(",")).toEqual([...TEAM_LEAD_DECK_TOOLS, "roadmap_dispatch", "roadmap_lot_grant"]);
    expect(written.mcpServers["kory-deck"].env.DECK_CONTROL_ROLE).toBe("lead");
    expect(written.mcpServers["kory-operator"].env.KORY_OPERATOR_TOOLS.split(",")).toEqual([...OPERATOR_TOOLS]);
    expect(
      [written.mcpServers["kory-operator"].env.DECK_CONTROL_URL, written.mcpServers["kory-operator"].env.DECK_CONTROL_TOKEN],
      "the operator family carries the lead's own minted Bearer, the same as its kory-deck mount"
    ).toEqual(["http://127.0.0.1:9999", "tok-123"]);
    expect(written.mcpServers["kory-operator"].env.DECK_CONTROL_TOKEN).toBe(written.mcpServers["kory-deck"].env.DECK_CONTROL_TOKEN);
    expect(written.mcpServers["kory-notes"].env.KORY_NOTES_TOOLS.split(",")).toEqual([...NOTES_TOOLS]);
    expect(written.mcpServers["kory-notes"].env.DECK_CONTROL_TOKEN, "the notes family carries the lead's own minted Bearer").toBe("tok-123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildMintTeamLeadBridge revokes the minted caller and rethrows when the config write throws, and revokes nothing when it succeeds", () => {
  const minted = () => ({ token: "tok-1", callerId: "team-lead-xyz" });
  const revoked: string[] = [];
  const failing = buildMintTeamLeadBridge({
    getControlServer: () => fakeControlServer(minted, (callerId) => void revoked.push(callerId)),
    write: () => {
      throw new Error("MCP mount not written: boom");
    }
  });
  expect(() => failing()).toThrow("MCP mount not written: boom");
  expect(revoked, "the caller minted for a tile that never opens was left alive").toEqual(["team-lead-xyz"]);

  const working = buildMintTeamLeadBridge({
    getControlServer: () => fakeControlServer(minted, (callerId) => void revoked.push(callerId)),
    write: () => "/state/team-lead-mcp.json"
  });
  expect(working()).toEqual({ mcpConfig: "/state/team-lead-mcp.json", callerId: "team-lead-xyz" });
  expect(revoked, "a successful write revoked the caller it just minted").toEqual(["team-lead-xyz"]);
});

test("PROOF: buildMintTeamLeadBridge returns null (not an error) when getControlServer says the server isn't up", () => {
  const mint = buildMintTeamLeadBridge({
    getControlServer: () => null,
    write: () => {
      throw new Error("write must never be called when there is no server");
    }
  });
  expect(mint()).toBeNull();
});

test("TEAM_LEAD_DECK_TOOLS exposes the complete deck surface", () => {
  expect([...TEAM_LEAD_DECK_TOOLS]).toEqual([
    "deck_team_playbook", "deck_team_agents", "deck_spawn_team", "deck_list_agents", "deck_list_models",
    "deck_list_presets", "deck_spawn_session", "deck_list_sessions", "deck_sandbox_exec", "deck_restart_session",
    "deck_close_session", "deck_close_all", "deck_run_directive", "deck_create_worktree", "deck_list_worktrees",
    "deck_remove_worktree", "deck_list_templates", "deck_apply_template", "deck_save_template", "deck_announce"
  ]);
});

export function checkMcpConfigWiring(src: string): string | null {
  const fnMatch = /create\(\s*input: CreateSessionInput[\s\S]*?\): SessionRuntime \{/.exec(src);
  if (!fnMatch) {
    return "create(input: CreateSessionInput, ...): SessionRuntime not found in session-service.ts -- has its signature changed?";
  }
  const fnStart = fnMatch.index + fnMatch[0].length - 1;
  const body = extractBracedBody(src, fnStart);

  const callMatches = [...body.matchAll(/resolveMcpConfig\(/g)];
  if (callMatches.length !== 1) {
    return `expected exactly one resolveMcpConfig( call in create(), found ${callMatches.length}`;
  }

  if (!/const\s+resolvedMcpConfig\s*=\s*resolveMcpConfig\(/.test(body)) {
    return "resolveMcpConfig(...) call found, but not assigned to `const resolvedMcpConfig` -- its callerId may be discarded";
  }
  if (!/const\s+mcpConfig\s*=\s*resolvedMcpConfig\?\.mcpConfig/.test(body)) {
    return "resolved mcpConfig is not projected into `const mcpConfig`";
  }

  const defMatch = /const def: SessionDef = \{/.exec(body);
  if (!defMatch) return "`const def: SessionDef = {` literal not found in create()";
  const defOpenIdx = defMatch.index + defMatch[0].length - 1;
  const defBody = extractBracedBody(body, defOpenIdx);
  if (!/\bmcpConfig\b\s*(,|:)/.test(defBody)) {
    return "SessionDef literal does not carry an `mcpConfig` key -- resolveMcpConfig's result may never reach the created session";
  }
  if (!/mintedCallerId:\s*resolvedMcpConfig\?\.callerId\s*\?\?\s*null/.test(body)) {
    return "RuntimeState does not retain the minted callerId from resolveMcpConfig";
  }

  return null;
}

test("session-service.ts::create() retains resolveMcpConfig's callerId in RuntimeState", () => {
  const src = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const reason = checkMcpConfigWiring(src);
  expect(reason).toBeNull();
});

test("negative control: the checker REJECTS a synthetic body where resolveMcpConfig's result is discarded", () => {
  const mutated = [
    "class X {",
    "  create(input: CreateSessionInput, opts?: any): SessionRuntime {",
    "    resolveMcpConfig(input, agent, opts?.teamLeadDeckBridge === true, this.mintTeamLeadBridge, reportError)",
    "    const def: SessionDef = {",
    "      id: 'x'",
    "    }",
    "  }",
    "}"
  ].join("\n");
  const reason = checkMcpConfigWiring(mutated);
  expect(reason).not.toBeNull();
  expect(reason).toContain("not assigned to `const resolvedMcpConfig`");
});

test("negative control: the checker REJECTS a synthetic body where the call is dropped entirely", () => {
  const mutated = [
    "class X {",
    "  create(input: CreateSessionInput, opts?: any): SessionRuntime {",
    "    const mcpConfig = input.mcpConfig?.trim() || undefined",
    "    const def: SessionDef = {",
    "      id: 'x',",
    "      mcpConfig",
    "    }",
    "  }",
    "}"
  ].join("\n");
  const reason = checkMcpConfigWiring(mutated);
  expect(reason).not.toBeNull();
  expect(reason).toContain("expected exactly one resolveMcpConfig(");
});

// LINKED_MARKER anchors the key and the isTeamLeadAgent(input.agent) call as
// ONE regex, since two independent regexes (predicate name, key name) cannot
// tell an inverted marker or an unused-predicate decoy apart from the real
// wiring -- both still match separately. checkAllCallsCarryLinkedMarker
// requires it on EVERY createSessionWithWorktree(...) call in a body, not
// just the first, so a second unguarded call cannot slip past.
// Accepts both input.agent and the optional-chained input?.agent -- both are
// real call sites in this repo, so only one form would false-positive on the
// other.
const LINKED_MARKER =
  /teamLeadDeckBridge\s*:\s*isTeamLeadAgent\((?:input\??\.agent|effectiveAgent\(input\??\.agent,\s*input\??\.args\)\.agent)\)\s*[,}]/;
// Template entries exported by the Deck carry the agent only in args, so both
// template routes must resolve it through effectiveAgent, never input.agent alone.
const TEMPLATE_LINKED_MARKER =
  /teamLeadDeckBridge\s*:\s*isTeamLeadAgent\(effectiveAgent\(input\.agent,\s*input\.args\)\.agent\)\s*[,}]/;

/** A mis-balanced extraction (e.g. a stray brace inside a string literal) reads as "could not extract", never as a guard violation. */
function extractFnBody(src: string, fnMatch: RegExpExecArray | null, fileLabel: string, anchorLabel: string):
  { body: string } | { error: string } {
  if (!fnMatch) return { error: `${anchorLabel} not found in ${fileLabel} -- has its signature changed?` };
  const openIdx = fnMatch.index + fnMatch[0].length - 1;
  try {
    return { body: extractBracedBody(src, openIdx) };
  } catch (e) {
    return { error: `could not extract the ${anchorLabel} body from ${fileLabel}: ${(e as Error).message}` };
  }
}

function checkAllCallsCarryLinkedMarker(body: string, anchorLabel: string, marker: RegExp = LINKED_MARKER): string | null {
  const calls = [...body.matchAll(/createSessionWithWorktree\(/g)];
  if (calls.length === 0) return `createSessionWithWorktree( call not found inside ${anchorLabel}`;
  for (const call of calls) {
    const argsOpenIdx = call.index + call[0].length - 1;
    let args: string;
    try {
      args = extractParenBody(body, argsOpenIdx);
    } catch (e) {
      return `could not extract a createSessionWithWorktree(...) call's args inside ${anchorLabel}: ${(e as Error).message}`;
    }
    if (!marker.test(args)) {
      return `a createSessionWithWorktree(...) call inside ${anchorLabel} does not carry a linked teamLeadDeckBridge argument matching ${marker.source}`;
    }
  }
  return null;
}

interface WiringCheckSpec {
  anchor: RegExp;
  fileLabel: string;
  anchorLabel: string;
  /** Runs on the extracted body before the linked-marker scan; return a reason string to fail early (e.g. template:apply's ensureControlServer() requirement). */
  extraCheck?: (body: string) => string | null;
  marker?: RegExp;
}

/**
 * The one function every wiring checker below goes through: extraction is
 * always extractFnBody (a braced function body, syntactically bounded by
 * matching braces), never a hand-anchored regex reaching for the call --
 * a same-shaped custom anchor is what let a delegated spawnSession
 * (`(input) => spawnHelper(input)`) certify green by drifting onto the NEXT
 * function's call.
 */
function checkWiring(src: string, spec: WiringCheckSpec): string | null {
  const extracted = extractFnBody(src, spec.anchor.exec(src), spec.fileLabel, spec.anchorLabel);
  if ("error" in extracted) return extracted.error;
  if (spec.extraCheck) {
    const reason = spec.extraCheck(extracted.body);
    if (reason) return reason;
  }
  return checkAllCallsCarryLinkedMarker(extracted.body, spec.anchorLabel, spec.marker);
}

export function checkSpawnTemplateEntryWiring(src: string): string | null {
  return checkWiring(src, {
    anchor: /spawnTemplateEntry:\s*async\s*\(input,\s*opts\)\s*=>\s*\{/,
    fileLabel: "index.ts",
    anchorLabel: "spawnTemplateEntry",
    marker: TEMPLATE_LINKED_MARKER
  });
}

test("index.ts's spawnTemplateEntry passes a linked isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) as opts.teamLeadDeckBridge to createSessionWithWorktree", () => {
  const src = readFileSync(INDEX_PATH, "utf-8");
  const reason = checkSpawnTemplateEntryWiring(src);
  expect(reason).toBeNull();
});

export function checkSpawnSessionWiring(src: string): string | null {
  return checkWiring(src, {
    anchor: /spawnSession:\s*\(input,\s*opts\)\s*=>\s*\{/,
    fileLabel: "index.ts",
    anchorLabel: "spawnSession",
    extraCheck: (body) =>
      /hasDeckLeadTools\s*:\s*opts\?\.hasDeckLeadTools\s*===\s*true/.test(body)
        ? null
        : "spawnSession does not forward its trusted hasDeckLeadTools option"
  });
}

test("index.ts's spawnSession (deck_spawn_session MCP tool) passes a linked isTeamLeadAgent(input.agent) as opts.teamLeadDeckBridge", () => {
  const src = readFileSync(INDEX_PATH, "utf-8");
  const reason = checkSpawnSessionWiring(src);
  expect(reason).toBeNull();
});

test("MUTATION PROOF: checkSpawnSessionWiring REJECTS a delegated spawnSession whose body never reaches createSessionWithWorktree, instead of drifting onto the next property's call", () => {
  const delegated = [
    "  spawnSession: (input) => spawnHelper(input),",
    "  listSessions: () => service.list(),",
    "  spawnTemplateEntry: async (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: isTeamLeadAgent(input.agent) }",
    "    )",
    "  },"
  ].join("\n");
  expect(checkSpawnSessionWiring(delegated)).not.toBeNull();
});

test("MUTATION PROOF: checkSpawnSessionWiring REJECTS a braced spawnSession with a second, unguarded createSessionWithWorktree(...) call", () => {
  const secondCallUnguarded = [
    "  spawnSession: (input, opts) => {",
    "    if (legacy) {",
    "      createSessionWithWorktree(service, getConfig().projectDir, input, undefined, getWorktreeInit())",
    "    }",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: isTeamLeadAgent(input.agent), hasDeckLeadTools: opts?.hasDeckLeadTools === true }",
    "    )",
    "  },"
  ].join("\n");
  const reason = checkSpawnSessionWiring(secondCallUnguarded);
  expect(reason).not.toBeNull();
  expect(reason).toContain("a createSessionWithWorktree");
});

test("negative control: LINKED_MARKER accepts the optional-chained input?.agent form, not just input.agent", () => {
  const optionalChained = [
    "  spawnSession: (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: isTeamLeadAgent(input?.agent), hasDeckLeadTools: opts?.hasDeckLeadTools === true }",
    "    )",
    "  },"
  ].join("\n");
  expect(checkSpawnSessionWiring(optionalChained)).toBeNull();
});

test("negative control: the checker REJECTS a synthetic spawnTemplateEntry that grants the bridge unconditionally", () => {
  const mutated = [
    "  spawnTemplateEntry: async (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service,",
    "      getConfig().projectDir,",
    "      input,",
    "      undefined,",
    "      getWorktreeInit(),",
    "      sandboxGate,",
    "      warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: true }",
    "    )",
    "  },"
  ].join("\n");
  const reason = checkSpawnTemplateEntryWiring(mutated);
  expect(reason).not.toBeNull();
});

test("MUTATION PROOF: the checker REJECTS an inverted marker and an unused-predicate decoy, both accepted by two independent regexes", () => {
  const inverted = [
    "  spawnTemplateEntry: async (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: !isTeamLeadAgent(input.agent) }",
    "    )",
    "  },"
  ].join("\n");
  expect(checkSpawnTemplateEntryWiring(inverted)).not.toBeNull();

  const unusedDecoy = [
    "  spawnTemplateEntry: async (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: false, unused: isTeamLeadAgent(input.agent) }",
    "    )",
    "  },"
  ].join("\n");
  expect(checkSpawnTemplateEntryWiring(unusedDecoy)).not.toBeNull();

  // Negative control on the negative control: the real, linked form still passes.
  const real = [
    "  spawnTemplateEntry: async (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) }",
    "    )",
    "  },"
  ].join("\n");
  expect(checkSpawnTemplateEntryWiring(real)).toBeNull();
});

test("MUTATION PROOF: both template checkers REJECT a marker read from input.agent alone, which misses an args-only template entry", () => {
  const agentFieldOnly = [
    "  spawnTemplateEntry: async (input, opts) => {",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: isTeamLeadAgent(input.agent) }",
    "    )",
    "  },"
  ].join("\n");
  expect(checkSpawnTemplateEntryWiring(agentFieldOnly)).toContain("does not carry a linked teamLeadDeckBridge");

  const applyAgentFieldOnly = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent) || i.lead === true)) {",
    "      await ensureControlServer()",
    "    }",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: isTeamLeadAgent(input.agent) }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  expect(checkTemplateApplyWiring(applyAgentFieldOnly)).toContain("does not carry a linked teamLeadDeckBridge");
  expect(checkTemplateApplyWiring(applyAgentFieldOnly.replace(
    "isTeamLeadAgent(input.agent)",
    "isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent)"
  ))).toBeNull();
});

test("MUTATION PROOF (template:apply): the checker REJECTS an ensureControlServer() pre-check that reads i.agent alone", () => {
  const mutated = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    if (inputs.some((i) => isTeamLeadAgent(i.agent))) {",
    "      await ensureControlServer()",
    "    }",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  expect(checkTemplateApplyWiring(mutated)).toContain("pre-check");
});

test("MUTATION PROOF: the checker REJECTS a body with a second, unguarded createSessionWithWorktree(...) call", () => {
  const secondCallUnguarded = [
    "  spawnTemplateEntry: async (input, opts) => {",
    "    if (opts.legacy) {",
    "      createSessionWithWorktree(service, getConfig().projectDir, input, undefined, getWorktreeInit())",
    "    }",
    "    return createSessionWithWorktree(",
    "      service, getConfig().projectDir, input, undefined, getWorktreeInit(), sandboxGate, warmSandboxTranscripts,",
    "      { teamLeadDeckBridge: isTeamLeadAgent(input.agent) }",
    "    )",
    "  },"
  ].join("\n");
  const reason = checkSpawnTemplateEntryWiring(secondCallUnguarded);
  expect(reason).not.toBeNull();
  expect(reason).toContain("a createSessionWithWorktree");
});

test("negative control: an extraction failure reads as 'could not extract', not as a guard violation", () => {
  const truncatingBody = [
    "  spawnTemplateEntry: async (input, opts) => {",
    '    const label = "oops {"',
    "  },"
  ].join("\n");
  const reason = checkSpawnTemplateEntryWiring(truncatingBody);
  expect(reason).not.toBeNull();
  expect(reason).toContain("could not extract");
});

function blankComments(src: string, alsoLiterals = false): string {
  let out = "";
  let quote: string | null = null;
  let i = 0;
  const blank = (text: string): string => (alsoLiterals ? text.replace(/[^\n]/g, " ") : text);
  while (i < src.length) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\") {
        out += blank(src.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (c === quote) {
        quote = null;
        out += c;
      } else {
        out += blank(c);
      }
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const eol = src.indexOf("\n", i);
      const end = eol < 0 ? src.length : eol;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close < 0 ? src.length : close + 2;
      out += src.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
    i++;
  }
  return out;
}

/**
 * SessionService.create mints the bridge synchronously, so deck-control must be
 * started by a live pre-check that ends before the first createSessionWithWorktree(
 * call, and there must be exactly one such start.
 */
function checkStartsBeforeCreate(body: string, precheck: RegExp, label: string): string | null {
  const code = blankComments(body, true);
  const starts = (code.match(/ensureControlServer\(\)/g) ?? []).length;
  if (starts !== 1) return `${label} calls ensureControlServer() ${starts} time(s) outside comments and string literals, expected exactly one pre-check`;
  const found = precheck.exec(code);
  if (!found) return null;
  const create = code.search(/createSessionWithWorktree\(/);
  if (create < 0 || found.index + found[0].length > create) {
    return `${label}'s deck-control pre-check does not end before the first createSessionWithWorktree( call -- the bridge is minted against a server not started yet`;
  }
  return null;
}

function anchorOccurrences(src: string, anchor: RegExp): number {
  return (blankComments(src).match(new RegExp(anchor.source, "g")) ?? []).length;
}

const TEMPLATE_APPLY_ANCHOR = /regHandle\(\s*'template:apply'[\s\S]*?=>\s*\{/;
const TEMPLATE_APPLY_PRECHECK =
  /inputs\.some\(\(i\)\s*=>\s*isTeamLeadAgent\(effectiveAgent\(i\.agent,\s*i\.args\)\.agent\)\s*\|\|\s*i\.lead\s*===\s*true\)\s*\)\s*\{\s*(?:try\s*\{\s*)?await\s+ensureControlServer\(\)/;

export function checkTemplateApplyWiring(src: string): string | null {
  const anchors = anchorOccurrences(src, TEMPLATE_APPLY_ANCHOR);
  if (anchors !== 1) return `expected exactly one regHandle('template:apply' anchor in ipc.ts, found ${anchors}`;
  return checkWiring(src, {
    anchor: TEMPLATE_APPLY_ANCHOR,
    fileLabel: "ipc.ts",
    anchorLabel: "template:apply",
    marker: TEMPLATE_LINKED_MARKER,
    extraCheck: (body) => {
      const code = blankComments(body, true);
      if (!/ensureControlServer\(\)/.test(code)) {
        return "template:apply no longer calls ensureControlServer() -- a template-opened team-lead tile could mint against a server never started";
      }
      if (!/inputs\.some\(\(i\)\s*=>\s*isTeamLeadAgent\(effectiveAgent\(i\.agent,\s*i\.args\)\.agent\)/.test(code)) {
        return "template:apply's ensureControlServer() pre-check does not resolve the agent through effectiveAgent(i.agent, i.args) -- an args-only team-lead would mint against a server never started";
      }
      if (!TEMPLATE_APPLY_PRECHECK.test(code)) {
        return "template:apply's ensureControlServer() pre-check ignores i.lead -- a crowned entry without an agent would mint against a server never started";
      }
      return checkStartsBeforeCreate(body, TEMPLATE_APPLY_PRECHECK, "template:apply");
    }
  });
}

const SESSIONS_CREATE_ANCHOR = /regHandle\(\s*'sessions:create'[\s\S]*?=>\s*\{/;
const SESSIONS_CREATE_PRECHECK =
  /if\s*\(\s*teamLeadDeckBridge\s*\|\|\s*input\?\.lead\s*===\s*true\s*\)\s*\{\s*try\s*\{\s*await\s+ensureControlServer\(\)/;

export function checkSessionsCreateWiring(src: string): string | null {
  const anchors = anchorOccurrences(src, SESSIONS_CREATE_ANCHOR);
  if (anchors !== 1) return `expected exactly one regHandle('sessions:create' anchor in ipc.ts, found ${anchors}`;
  return checkWiring(src, {
    anchor: SESSIONS_CREATE_ANCHOR,
    fileLabel: "ipc.ts",
    anchorLabel: "sessions:create",
    extraCheck: (body) => {
      const code = blankComments(body, true);
      if (!/const\s+teamLeadDeckBridge\s*=\s*isTeamLeadAgent\(input\?\.agent\)/.test(code)) {
        return "sessions:create no longer computes teamLeadDeckBridge from input?.agent";
      }
      if (!SESSIONS_CREATE_PRECHECK.test(code)) {
        return "sessions:create starts deck-control only for an agent:'team-lead' request, not for lead:true -- a crowned tile without an agent would mint against a server never started";
      }
      return checkStartsBeforeCreate(body, SESSIONS_CREATE_PRECHECK, "sessions:create");
    }
  });
}

test("ipc.ts's sessions:create starts deck-control for lead:true as well as for agent:'team-lead'", () => {
  const src = readFileSync(IPC_PATH, "utf-8");
  expect(checkSessionsCreateWiring(src)).toBeNull();
});

const SESSIONS_CREATE_SYNTHETIC = (precheck: string): string =>
  [
    "  regHandle('sessions:create', async (_e, input: CreateSessionInput) => {",
    "    const teamLeadDeckBridge = isTeamLeadAgent(input?.agent)",
    `    if (${precheck}) {`,
    "      try {",
    "        await ensureControlServer()",
    "      } catch (e) {",
    "        reportError('session', 'start failed', e)",
    "      }",
    "    }",
    "    return createSessionWithWorktree(service, dir, input, deps, { teamLeadDeckBridge: isTeamLeadAgent(input?.agent) })",
    "  })"
  ].join("\n");

test("negative control: the checker REJECTS a sessions:create that starts deck-control for the agent alone", () => {
  expect(checkSessionsCreateWiring(SESSIONS_CREATE_SYNTHETIC("teamLeadDeckBridge"))).toContain("lead:true");
});

test("negative control: the checker ACCEPTS a sessions:create that also starts deck-control for lead:true", () => {
  expect(checkSessionsCreateWiring(SESSIONS_CREATE_SYNTHETIC("teamLeadDeckBridge || input?.lead === true"))).toBeNull();
});

test("negative control: the checker REJECTS a template:apply pre-check that ignores i.lead", () => {
  const mutated = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent))) {",
    "      await ensureControlServer()",
    "    }",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  expect(checkTemplateApplyWiring(mutated)).toContain("i.lead");
});

const SESSIONS_CREATE_OLD_PRECHECK = [
  "    if (teamLeadDeckBridge) {",
  "      try {",
  "        await ensureControlServer()",
  "      } catch (e) {",
  "        reportError('session', 'start failed', e)",
  "      }",
  "    }"
];
const SESSIONS_CREATE_GOOD_PRECHECK = SESSIONS_CREATE_OLD_PRECHECK.map((line) =>
  line.replace("if (teamLeadDeckBridge)", "if (teamLeadDeckBridge || input?.lead === true)")
);

function sessionsCreateBody(before: string[], after: string[]): string {
  return [
    "  regHandle('sessions:create', async (_e, input: CreateSessionInput) => {",
    "    const teamLeadDeckBridge = isTeamLeadAgent(input?.agent)",
    ...before,
    "    const created = await createSessionWithWorktree(service, dir, input, deps, { teamLeadDeckBridge: isTeamLeadAgent(input?.agent) })",
    ...after,
    "    return created",
    "  })"
  ].join("\n");
}

test("negative control: sessions:create with the old pre-check live and the lead:true block only AFTER the creation is refused", () => {
  const mutated = sessionsCreateBody(SESSIONS_CREATE_OLD_PRECHECK, SESSIONS_CREATE_GOOD_PRECHECK);
  expect(checkSessionsCreateWiring(mutated)).toContain("outside comments");
  const onlyAfter = sessionsCreateBody([], SESSIONS_CREATE_GOOD_PRECHECK);
  expect(checkSessionsCreateWiring(onlyAfter)).toContain("does not end before the first createSessionWithWorktree(");
});

test("negative control: sessions:create with the lead:true block present only in a comment is refused", () => {
  const asLineComments = SESSIONS_CREATE_GOOD_PRECHECK.map((line) => `    // ${line.trim()}`);
  const mutated = sessionsCreateBody([...SESSIONS_CREATE_OLD_PRECHECK, ...asLineComments], []);
  expect(checkSessionsCreateWiring(mutated)).toContain("lead:true");
  const asBlockComment = ["    /*", ...SESSIONS_CREATE_GOOD_PRECHECK, "    */"];
  expect(checkSessionsCreateWiring(sessionsCreateBody([...SESSIONS_CREATE_OLD_PRECHECK, ...asBlockComment], []))).toContain("lead:true");
});

test("negative control: a second sessions:create anchor in ipc.ts is refused instead of scanning the first", () => {
  const good = sessionsCreateBody(SESSIONS_CREATE_GOOD_PRECHECK, []);
  expect(checkSessionsCreateWiring(good)).toBeNull();
  expect(checkSessionsCreateWiring(`${good}\n${good}`)).toContain("exactly one regHandle('sessions:create' anchor");
});

const TEMPLATE_OLD_PRECHECK = [
  "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent))) {",
  "      await ensureControlServer()",
  "    }"
];
const TEMPLATE_GOOD_PRECHECK = [
  "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent) || i.lead === true)) {",
  "      await ensureControlServer()",
  "    }"
];

function templateApplyBody(before: string[], after: string[]): string {
  return [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    ...before,
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) }",
    "      )",
    "    }",
    ...after,
    "  })"
  ].join("\n");
}

test("negative control: template:apply with the old pre-check live and the lead:true block only AFTER the creation is refused", () => {
  const mutated = templateApplyBody(TEMPLATE_OLD_PRECHECK, TEMPLATE_GOOD_PRECHECK);
  expect(checkTemplateApplyWiring(mutated)).toContain("outside comments");
  const onlyAfter = templateApplyBody([], TEMPLATE_GOOD_PRECHECK);
  expect(checkTemplateApplyWiring(onlyAfter)).toContain("does not end before the first createSessionWithWorktree(");
});

test("negative control: template:apply with the lead:true block present only in a comment is refused", () => {
  const asLineComments = TEMPLATE_GOOD_PRECHECK.map((line) => `    // ${line.trim()}`);
  expect(checkTemplateApplyWiring(templateApplyBody([...TEMPLATE_OLD_PRECHECK, ...asLineComments], []))).toContain("i.lead");
  const asBlockComment = ["    /*", ...TEMPLATE_GOOD_PRECHECK, "    */"];
  expect(checkTemplateApplyWiring(templateApplyBody([...TEMPLATE_OLD_PRECHECK, ...asBlockComment], []))).toContain("i.lead");
});

test("negative control: the checker ACCEPTS a template:apply whose lead:true pre-check runs before the creation, and refuses a second anchor", () => {
  const good = templateApplyBody(TEMPLATE_GOOD_PRECHECK, []);
  expect(checkTemplateApplyWiring(good)).toBeNull();
  expect(checkTemplateApplyWiring(`${good}\n${good}`)).toContain("exactly one regHandle('template:apply' anchor");
});

const asStringLiteral = (block: string[], quote: string): string =>
  `    const decoy = ${quote}${block.map((line) => line.trim()).join(" ")}${quote}`;

test("negative control: sessions:create with the lead:true block only inside a string literal before the creation, and no live start, is refused", () => {
  for (const quote of ['"', "`"]) {
    const mutated = sessionsCreateBody([asStringLiteral(SESSIONS_CREATE_GOOD_PRECHECK, quote)], []);
    expect(checkSessionsCreateWiring(mutated), quote).toContain("lead:true");
  }
  const withOldLive = sessionsCreateBody([...SESSIONS_CREATE_OLD_PRECHECK, asStringLiteral(SESSIONS_CREATE_GOOD_PRECHECK, '"')], []);
  expect(checkSessionsCreateWiring(withOldLive)).toContain("lead:true");
});

test("negative control: template:apply with the lead:true block only inside a string literal before the creation, and no live start, is refused", () => {
  for (const quote of ['"', "`"]) {
    const mutated = templateApplyBody([asStringLiteral(TEMPLATE_GOOD_PRECHECK, quote)], []);
    expect(checkTemplateApplyWiring(mutated), quote).toContain("ensureControlServer");
  }
  const withOldLive = templateApplyBody([...TEMPLATE_OLD_PRECHECK, asStringLiteral(TEMPLATE_GOOD_PRECHECK, '"')], []);
  expect(checkTemplateApplyWiring(withOldLive)).toContain("i.lead");
});

test("ipc.ts's template:apply calls ensureControlServer() and passes a linked isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) on every createSessionWithWorktree call", () => {
  const src = readFileSync(IPC_PATH, "utf-8");
  const reason = checkTemplateApplyWiring(src);
  expect(reason).toBeNull();
});

test("negative control: the checker REJECTS a synthetic template:apply that never starts the control server", () => {
  const mutated = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: isTeamLeadAgent(input.agent) }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  const reason = checkTemplateApplyWiring(mutated);
  expect(reason).not.toBeNull();
  expect(reason).toContain("ensureControlServer");
});

test("negative control: the checker REJECTS a synthetic template:apply that grants the bridge unconditionally", () => {
  const mutated = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent) || i.lead === true)) {",
    "      await ensureControlServer()",
    "    }",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: true }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  const reason = checkTemplateApplyWiring(mutated);
  expect(reason).not.toBeNull();
});

test("MUTATION PROOF (template:apply): the checker REJECTS an inverted marker", () => {
  const mutated = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent) || i.lead === true)) {",
    "      await ensureControlServer()",
    "    }",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: !isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  expect(checkTemplateApplyWiring(mutated)).toContain("does not carry a linked teamLeadDeckBridge");
});

test("MUTATION PROOF (template:apply): the checker REJECTS a body with a second, unguarded createSessionWithWorktree(...) call", () => {
  const mutated = [
    "  regHandle('template:apply', async (_e, path, mode) => {",
    "    if (inputs.some((i) => isTeamLeadAgent(effectiveAgent(i.agent, i.args).agent) || i.lead === true)) {",
    "      await ensureControlServer()",
    "    }",
    "    if (legacyInputs.length) {",
    "      createSessionWithWorktree(service, getConfig().projectDir, legacyInputs[0], undefined, getWorktreeInit())",
    "    }",
    "    for (const input of inputs) {",
    "      await createSessionWithWorktree(",
    "        service, getConfig().projectDir, input, undefined, getWorktreeInit(), undefined, undefined,",
    "        { teamLeadDeckBridge: isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent) }",
    "      )",
    "    }",
    "  })"
  ].join("\n");
  const reason = checkTemplateApplyWiring(mutated);
  expect(reason).not.toBeNull();
  expect(reason).toContain("a createSessionWithWorktree");
});

test("shorthand { teamLeadDeckBridge } calls are rejected regardless of how a same-named const nearby is initialized", () => {
  // LINKED_MARKER only recognizes the inline `key: isTeamLeadAgent(...)`
  // shape, which requires a `:` -- a shorthand call has none, so it fails
  // independently of any nearby const's initializer, including one crafted
  // to always evaluate true (`&& false`, `|| true`, a ternary).
  const bodies = [
    "const teamLeadDeckBridge = isTeamLeadAgent(input.agent) && false\ncreateSessionWithWorktree(a, b, c, d, e, f, g, { teamLeadDeckBridge })",
    "const teamLeadDeckBridge = isTeamLeadAgent(input.agent) || true\ncreateSessionWithWorktree(a, b, c, d, e, f, g, { teamLeadDeckBridge })",
    "const teamLeadDeckBridge = isTeamLeadAgent(input.agent) ? false : false\ncreateSessionWithWorktree(a, b, c, d, e, f, g, { teamLeadDeckBridge })"
  ];
  for (const body of bodies) {
    expect(checkAllCallsCarryLinkedMarker(body, "synthetic")).not.toBeNull();
  }
});

// ----- mechanized enumeration: create-session.ts's own doc comment names an
// exact 4-vs-2 split of every createSessionWithWorktree(...) call site across
// ipc.ts and index.ts. A count replaces that prose so a 7th call site, or one
// moved between the two columns, fails a number instead of staling a comment.

function countCallSites(src: string): { total: number; withMarker: number } {
  let total = 0;
  let withMarker = 0;
  for (const call of src.matchAll(/createSessionWithWorktree\(/g)) {
    total++;
    const argsOpenIdx = call.index + call[0].length - 1;
    try {
      if (LINKED_MARKER.test(extractParenBody(src, argsOpenIdx))) withMarker++;
    } catch {
      // An extraction failure counts toward `total` but not `withMarker`.
    }
  }
  return { total, withMarker };
}

test("createSessionWithWorktree(...) call sites across ipc.ts + index.ts partition exactly 4 marker-bearing / 2 not, 6 total", () => {
  const ipc = countCallSites(readFileSync(IPC_PATH, "utf-8"));
  const index = countCallSites(readFileSync(INDEX_PATH, "utf-8"));
  const total = ipc.total + index.total;
  const withMarker = ipc.withMarker + index.withMarker;
  expect(total).toBe(6);
  expect(withMarker).toBe(4);
  expect(total - withMarker).toBe(2);
});

test("negative control: countCallSites does not mistake the import statement for a call site", () => {
  const importOnly = "import { createSessionWithWorktree } from './create-session'\n";
  expect(countCallSites(importOnly)).toEqual({ total: 0, withMarker: 0 });
});
