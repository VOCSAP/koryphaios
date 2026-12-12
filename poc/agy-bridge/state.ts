import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What the bridge publishes for the hook command and the agy MCP config. */
export interface BridgeState {
  port: number;
  token: string;
  cwd: string;
  pid: number;
  peer_id: string | null;
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.KORY_AGY_BRIDGE_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kory-agy-bridge");
  return base;
}

/** One state file per workspace: the hook only knows agy's cwd. */
export function statePath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const real = existsSync(cwd) ? realpathSync.native(cwd) : cwd;
  const key = createHash("sha256").update(real).digest("hex").slice(0, 16);
  return join(stateDir(env), `${key}.json`);
}

export function readState(cwd: string, env: NodeJS.ProcessEnv = process.env): BridgeState | null {
  const path = statePath(cwd, env);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as BridgeState;
}

/** The token survives restarts so the agy MCP config written once keeps working. */
export function loadOrCreateToken(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const previous = readState(cwd, env);
  return previous?.token ?? randomBytes(24).toString("hex");
}

export function writeState(state: BridgeState, env: NodeJS.ProcessEnv = process.env): string {
  mkdirSync(stateDir(env), { recursive: true, mode: 0o700 });
  const path = statePath(state.cwd, env);
  writeFileSync(path, JSON.stringify(state, null, 2), { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return path;
}
