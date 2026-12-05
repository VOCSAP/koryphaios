/**
 * Centralized configuration loader.
 *
 * Resolution order: env var > settings file > default.
 *
 * Settings file location:
 *   - Linux/macOS: $XDG_CONFIG_HOME/claude-peers/config.json
 *                  (default: ~/.config/claude-peers/config.json)
 *   - Windows:     %APPDATA%\claude-peers\config.json
 *
 * Settings file is JSON, all keys optional. See README for full schema.
 */

import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import type { GroupId } from "./types.ts";
import type { SummaryProviderConfig } from "./summarize.ts";
import { canonicalConfigPath } from "./canonical-config-path.ts";
import {
  DELEGATION_POLICY_BOUNDS,
  DELEGATION_POLICY_DEFAULTS,
  parseDelegationPolicyEnvironment,
  validateDelegationPolicyValue,
  type DelegationPolicy,
  type DelegationPolicyKey,
  type DelegationPolicyState,
} from "./delegated-task.ts";
import { createLogger, coreLogDir } from "./logger.ts";
import {
  brokerMode,
  brokerUrl,
  parseBooleanFlag,
  loadBrokerConfig,
  settingsFilePath,
  type BrokerConfigFile,
} from "./broker-config.ts";

export type SummaryProvider = "auto" | "anthropic" | "openai-compat" | "none";

export interface Config {
  /** Broker HTTP port. */
  port: number;
  /** SQLite DB path (broker side). */
  db: string;
  /** Auto-summary provider selection. "auto" resolves at call time. */
  summary_provider: SummaryProvider;
  /** Override base URL for openai-compat (e.g. LiteLLM/Ollama proxy). */
  summary_base_url: string | null;
  /** Override API key for the summary provider. */
  summary_api_key: string | null;
  /** Model name passed to the summary provider. */
  summary_model: string;
  /** v0.3 -- map of logical group name -> group secret. Empty means no groups configured. */
  groups: Record<string, string>;
  /** v0.3 -- default group name to use when no project file overrides. null means fall through to env then 'default' sentinel. */
  default_group: string | null;
  /** HTTP mode: direct broker URL (e.g. "http://my-server:7899"). Overrides loopback. */
  broker_url: string | null;
  /** HTTP mode: Bearer token required by the broker. Sent on all HTTP and WS-upgrade requests. */
  broker_token: string | null;
  /** Broker bind host. null = "127.0.0.1" (loopback only). Set "0.0.0.0" for public access. */
  bind_host: string | null;
  /**
   * Replica mode opt-in: with a remote broker_url, the clients keep talking to
   * a loopback broker and THAT broker replicates the roadmap against broker_url
   * (its upstream). A remote broker_url alone never implies it.
   */
  offline_replica: boolean;
  /**
   * Upstream role opt-in: this broker serves the replication routes
   * (/roadmap/sync/pull|push|lock) to the replicas that present its
   * broker_token. Off by default -- holding a token makes a broker
   * authenticated, not an upstream, and a deployment that never meant to be
   * replicated from must not become one by having a token.
   */
  serve_replicas: boolean;
  /** Offline lots opt-in: a principal serving replicas, or a replica, processes named lots offline. */
  lot_offline: boolean;
  delegation_policy: DelegationPolicyState;
  warn_untracked_reply: WarnUntrackedReply;
}

/** `diagnostic` names an invalid value that was ignored; the warning then stays on. */
export interface WarnUntrackedReply {
  enabled: boolean;
  diagnostic: string | null;
}

interface FileConfig extends BrokerConfigFile {
  db?: string;
  summary_provider?: SummaryProvider;
  summary_base_url?: string;
  summary_api_key?: string;
  summary_model?: string;
  // Backward-compat alias for summary_model when provider is anthropic.
  anthropic_model?: string;
  groups?: Record<string, string>;
  default_group?: string;
  bind_host?: string;
  serve_replicas?: boolean;
  lot_offline?: boolean;
  delegation_max_rearms?: unknown;
  delegation_lead_silence_sec?: unknown;
  delegation_max_deadline_sec?: unknown;
  warn_untracked_reply?: unknown;
}

const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";

export function operatorTrustFilePath(configPath: string): string {
  return join(dirname(configPath), "operator-trust.json");
}

function defaultDbPath(env: NodeJS.ProcessEnv): string {
  if (process.platform === "linux" || process.platform === "darwin") {
    return env.CLAUDE_PEERS_DB ?? "/var/lib/claude-peers/peers.db";
  }
  return join(homedir(), ".claude-peers.db");
}

function parseProvider(value: string | undefined): SummaryProvider | null {
  if (!value) return null;
  const v = value.toLowerCase();
  if (v === "auto" || v === "anthropic" || v === "openai-compat" || v === "none") {
    return v;
  }
  return null;
}

function resolveDelegationPolicy(
  fileCfg: FileConfig,
  fileResult: { path: string; error: string | null },
  env: NodeJS.ProcessEnv
): DelegationPolicyState {
  const values: DelegationPolicy = { ...DELEGATION_POLICY_DEFAULTS };
  const sources: Record<DelegationPolicyKey, "env" | "file" | "default"> = {
    max_rearms: "default",
    lead_silence_sec: "default",
    max_deadline_sec: "default",
  };
  const diagnostics = fileResult.error ? ["delegation policy config file is unavailable"] : [];
  const fields: Array<{ key: DelegationPolicyKey; environment: string; fileValue: unknown }> = [
    {
      key: "max_rearms",
      environment: "CLAUDE_PEERS_DELEGATION_MAX_REARMS",
      fileValue: fileCfg.delegation_max_rearms,
    },
    {
      key: "lead_silence_sec",
      environment: "CLAUDE_PEERS_DELEGATION_LEAD_SILENCE_SEC",
      fileValue: fileCfg.delegation_lead_silence_sec,
    },
    {
      key: "max_deadline_sec",
      environment: "CLAUDE_PEERS_DELEGATION_MAX_DEADLINE_SEC",
      fileValue: fileCfg.delegation_max_deadline_sec,
    },
  ];

  for (const field of fields) {
    const environment = env[field.environment];
    const result =
      environment !== undefined
        ? parseDelegationPolicyEnvironment(field.key, environment)
        : field.fileValue !== undefined
          ? validateDelegationPolicyValue(field.key, field.fileValue)
          : null;
    if (result === null) continue;
    if (!result.ok) {
      diagnostics.push(result.error);
      continue;
    }
    values[field.key] = result.value;
    sources[field.key] = environment !== undefined ? "env" : "file";
  }

  return {
    available: diagnostics.length === 0,
    values,
    sources,
    bounds: {
      max_rearms: { ...DELEGATION_POLICY_BOUNDS.max_rearms },
      lead_silence_sec: { ...DELEGATION_POLICY_BOUNDS.lead_silence_sec },
      max_deadline_sec: { ...DELEGATION_POLICY_BOUNDS.max_deadline_sec },
    },
    diagnostics,
    config_path_fingerprint: createHash("sha256").update(canonicalConfigPath(fileResult.path)).digest("hex"),
  };
}

// The switch only mutes the warning: an unreadable value must never mute it by accident.
function resolveWarnUntrackedReply(environment: string | undefined, fileValue: unknown): WarnUntrackedReply {
  if (environment !== undefined && environment !== "") {
    if (environment === "0" || environment === "1") return { enabled: environment === "1", diagnostic: null };
    return { enabled: true, diagnostic: "CLAUDE_PEERS_WARN_UNTRACKED_REPLY must be 0 or 1; the untracked-reply warning stays on" };
  }
  if (fileValue === undefined) return { enabled: true, diagnostic: null };
  if (typeof fileValue === "boolean") return { enabled: fileValue, diagnostic: null };
  return { enabled: true, diagnostic: "warn_untracked_reply in the global config must be a boolean; the untracked-reply warning stays on" };
}

/**
 * Load configuration. Tolerant of missing file. Always returns a complete Config.
 * `env` is the only source of CLAUDE_PEERS_* and settings-file locations: a
 * caller serving another process passes that process's environment, except
 * the home-directory fallback, which is this process's.
 */
export async function loadConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  const fileResult = loadBrokerConfig<FileConfig>((message) => {
    console.error(`[claude-peers] ${message}`);
    createLogger({ dir: coreLogDir(env), name: "config", mirrorToConsole: false }).child("config").error(message);
  }, env);
  const fileCfg = fileResult.config;
  const delegation_policy = resolveDelegationPolicy(fileCfg, fileResult, env);
  const warn_untracked_reply = resolveWarnUntrackedReply(
    env.CLAUDE_PEERS_WARN_UNTRACKED_REPLY,
    fileCfg.warn_untracked_reply
  );

  const port = parseInt(
    env.CLAUDE_PEERS_PORT ?? String(fileCfg.port ?? 7899),
    10
  );

  const db = env.CLAUDE_PEERS_DB ?? fileCfg.db ?? defaultDbPath(env);

  const summary_provider: SummaryProvider =
    parseProvider(env.CLAUDE_PEERS_SUMMARY_PROVIDER) ??
    fileCfg.summary_provider ??
    "auto";

  const summary_base_url =
    env.CLAUDE_PEERS_SUMMARY_BASE_URL ??
    fileCfg.summary_base_url ??
    null;

  const summary_api_key =
    env.CLAUDE_PEERS_SUMMARY_API_KEY ??
    fileCfg.summary_api_key ??
    null;

  // Backward-compat: CLAUDE_PEERS_ANTHROPIC_MODEL and `anthropic_model` key.
  const summary_model =
    env.CLAUDE_PEERS_SUMMARY_MODEL ??
    env.CLAUDE_PEERS_ANTHROPIC_MODEL ??
    fileCfg.summary_model ??
    fileCfg.anthropic_model ??
    DEFAULT_ANTHROPIC_MODEL;

  const groups: Record<string, string> = fileCfg.groups ?? {};
  const default_group = fileCfg.default_group ?? null;
  const broker_url = env.CLAUDE_PEERS_BROKER_URL ?? fileCfg.broker_url ?? null;
  const broker_token = env.CLAUDE_PEERS_BROKER_TOKEN ?? fileCfg.broker_token ?? null;
  const bind_host = env.CLAUDE_PEERS_BIND_HOST ?? fileCfg.bind_host ?? null;
  const offline_replica = parseBooleanFlag(
    env.CLAUDE_PEERS_OFFLINE_REPLICA,
    fileCfg.offline_replica === true
  );
  const serve_replicas = parseBooleanFlag(
    env.CLAUDE_PEERS_SERVE_REPLICAS,
    fileCfg.serve_replicas === true
  );
  const lot_offline = parseBooleanFlag(env.CLAUDE_PEERS_LOT_OFFLINE, fileCfg.lot_offline === true);

  return {
    port,
    db,
    summary_provider,
    summary_base_url,
    summary_api_key,
    summary_model,
    groups,
    default_group,
    broker_url,
    broker_token,
    bind_host,
    offline_replica,
    serve_replicas,
    lot_offline,
    delegation_policy,
    warn_untracked_reply,
  };
}

/**
 * Resolve the effective provider, taking "auto" into account.
 *
 * Auto-detection priority:
 *   1. summary_base_url defined  -> openai-compat
 *   2. summary_api_key OR ANTHROPIC_API_KEY defined -> anthropic
 *   3. otherwise -> none (heuristic only)
 */
export function resolveProvider(
  config: Config,
  env: NodeJS.ProcessEnv
): Exclude<SummaryProvider, "auto"> {
  if (config.summary_provider !== "auto") return config.summary_provider;
  if (config.summary_base_url) return "openai-compat";
  if (config.summary_api_key || env.ANTHROPIC_API_KEY) return "anthropic";
  return "none";
}

/** env.ANTHROPIC_API_KEY is a fallback only for anthropic, whose sink hardcodes api.anthropic.com. */
export function resolveSummaryApiKey(
  provider: Exclude<SummaryProvider, "auto">,
  config: Config,
  env: NodeJS.ProcessEnv
): string | null {
  if (provider === "anthropic") {
    return config.summary_api_key ?? env.ANTHROPIC_API_KEY ?? null;
  }
  return config.summary_api_key ?? null;
}

export function buildSummaryProviderConfig(
  config: Config,
  env: NodeJS.ProcessEnv
): SummaryProviderConfig {
  const provider = resolveProvider(config, env);
  return {
    provider,
    api_key: resolveSummaryApiKey(provider, config, env),
    model: config.summary_model,
    base_url: config.summary_base_url,
  };
}

export {
  brokerHeaders,
  brokerMode,
  brokerUrl,
  parseBooleanFlag,
  settingsFilePath,
  type BrokerMode,
} from "./broker-config.ts";

export function canonicalBrokerUrl(config: Pick<Config, "broker_url" | "offline_replica" | "port">): string {
  return new URL(brokerUrl(config)).toString();
}

/**
 * The broker this config's LOCAL broker replicates against; null unless the
 * mode is replica. The broker refuses to start on a loopback upstream (a
 * replica of itself), that check lives with the broker, not here.
 */
export function upstreamUrl(config: Pick<Config, "broker_url" | "offline_replica">): string | null {
  return brokerMode(config) === "replica" ? config.broker_url : null;
}

/**
 * Whether a broker URL points to the local loopback interface. Used to gate
 * the auto-spawn fallback in server.ts: only the local-only deployment may
 * legitimately spawn a broker daemon side by side with server.ts. In HTTP
 * mode the broker lives elsewhere, so a local spawn would just leak a zombie
 * process that does not serve the configured URL.
 */
export function isLoopbackBrokerUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Why the broker must not start on this bind address, or null. A broker that
 * listens beyond loopback with no token serves every route to the network
 * unauthenticated. An empty string is not loopback: Bun binds it to 0.0.0.0.
 */
export function bindHostRefusal(bindHost: string | null, brokerToken: string | null): string | null {
  if (bindHost === null || brokerToken) return null;
  const host = bindHost.toLowerCase();
  const loopback = host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
  if (loopback) return null;
  return `CLAUDE_PEERS_BIND_HOST=${bindHost} exposes the broker beyond loopback without a broker token -- set CLAUDE_PEERS_BROKER_TOKEN (or broker_token), or bind 127.0.0.1`;
}

// --- v0.3: group resolution ---

const PROJECT_FILE = ".claude-peers.json";
const PROJECT_LOCAL_FILE = ".claude-peers.local.json";

// --- Forced group (Claude Peers Desk app, M1) ---
// The desktop app launches child Claude Code sessions pinned to an isolated
// group without writing a project file. The forced secret is transported via an
// env var or a chmod-600 file (env wins). When present it takes precedence over
// every other group source: project files, default_group, CLAUDE_PEERS_GROUP.

const FORCE_GROUP_ENV = "CLAUDE_PEERS_FORCE_GROUP";
const FORCE_GROUP_FILE_ENV = "CLAUDE_PEERS_FORCE_GROUP_FILE";
const FORCE_GROUP_NAME_ENV = "CLAUDE_PEERS_FORCE_GROUP_NAME";

/**
 * Reads CLAUDE_PEERS_FORCE_GROUP first, then falls back to the trimmed content
 * of CLAUDE_PEERS_FORCE_GROUP_FILE; returns null if neither yields a non-empty
 * secret. Missing file, empty file, or a read exception are traced via a
 * dedicated logger.
 * That logger has mirrorToConsole: false, and each traced branch pairs
 * log.warn/log.error with its own console.error -- an untouched logger's
 * console mirror would put a future log.info on stdout, which carries the MCP
 * stdio protocol for stdio-mode callers.
 * CLAUDE_PEERS_FORCE_GROUP_FILE itself being unset falls through to null with
 * no trace: there is no path to read.
 */
function resolveForcedGroupSecret(env: NodeJS.ProcessEnv): string | null {
  const envSecret = env[FORCE_GROUP_ENV];
  if (envSecret && envSecret.length > 0) return envSecret;

  const filePath = env[FORCE_GROUP_FILE_ENV];
  if (filePath && filePath.length > 0) {
    const log = createLogger({ dir: coreLogDir(), name: "config", mirrorToConsole: false }).child(
      "config"
    );
    try {
      if (!existsSync(filePath)) {
        const msg = `${FORCE_GROUP_FILE_ENV} points at a missing file, falling through to normal group resolution: ${filePath}`;
        console.error(`[claude-peers] ${msg}`);
        log.warn(msg);
        return null;
      }
      const content = readFileSync(filePath, "utf-8").trim();
      if (content.length === 0) {
        const msg = `${FORCE_GROUP_FILE_ENV} file is empty, falling through to normal group resolution: ${filePath}`;
        console.error(`[claude-peers] ${msg}`);
        log.warn(msg);
        return null;
      }
      return content;
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      const msg = `failed to read ${FORCE_GROUP_FILE_ENV} ${filePath}: ${errMsg}`;
      console.error(`[claude-peers] ${msg}`);
      log.error(msg);
      return null;
    }
  }
  return null;
}

/**
 * Derive the display name for a forced group. Uses CLAUDE_PEERS_FORCE_GROUP_NAME
 * when provided, otherwise a deterministic `forced-<group_id slice 0,8>`.
 */
function forcedGroupName(secret: string, env: NodeJS.ProcessEnv): string {
  const envName = env[FORCE_GROUP_NAME_ENV];
  if (envName && envName.length > 0) return envName;
  return `forced-${computeGroupId(secret).slice(0, 8)}`;
}

/**
 * Build the public name -> group_id map (no secrets) for server.ts inversion.
 * Always includes the 'default' sentinel plus every user-config group.
 */
function buildGroupsMap(groups: Record<string, string>): Record<string, GroupId> {
  const groups_map: Record<string, GroupId> = { default: "default" };
  for (const [n, s] of Object.entries(groups)) {
    groups_map[n] = computeGroupId(s);
  }
  return groups_map;
}

/**
 * Read a project file (.claude-peers.json or .local.json) and return the validated `group` field.
 * Returns null if the file doesn't exist, is malformed, or has no `group` field.
 * Logs a warning on stderr if the file contains unknown fields (rejects them but keeps `group`).
 */
function readProjectFile(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      console.error(`[claude-peers] ${path}: expected JSON object, ignoring`);
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const allowedKeys = new Set(["group"]);
    for (const key of Object.keys(obj)) {
      if (!allowedKeys.has(key)) {
        console.error(`[claude-peers] ${path}: unknown field '${key}' (only 'group' is allowed), ignoring`);
      }
    }
    const group = obj.group;
    if (typeof group !== "string" || group.length === 0) return null;
    return group;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[claude-peers] failed to read ${path}: ${msg}`);
    return null;
  }
}

/**
 * Walk upwards from `start` to find a file named `filename`, stopping at the boundary
 * (`gitRoot` parent if provided, otherwise filesystem root). Returns the path or null.
 */
function findUpwards(start: string, filename: string, gitRoot: string | null): string | null {
  let current = start;
  let prev: string | null = null;
  const stopAt = gitRoot ? dirname(gitRoot) : null;
  while (current !== prev) {
    const candidate = join(current, filename);
    if (existsSync(candidate)) return candidate;
    if (stopAt !== null && current === gitRoot) {
      // Walked up to git_root; check it then stop.
      return null;
    }
    prev = current;
    current = dirname(current);
    // dirname of root returns the same path, terminating the loop.
    if (stopAt !== null && current === stopAt) {
      // Don't walk above git_root's parent.
      return null;
    }
  }
  return null;
}

/**
 * Resolve the effective group name for a given cwd.
 * Order (first wins):
 *   0. forced group (CLAUDE_PEERS_FORCE_GROUP env or _FILE) -- app top-precedence
 *   1. .claude-peers.local.json (walking up to git_root)
 *   2. .claude-peers.json       (walking up to git_root)
 *   3. user config `default_group`
 *   4. env var CLAUDE_PEERS_GROUP
 *   5. sentinel 'default'
 */
export function resolveGroupName(
  cwd: string,
  gitRoot: string | null,
  userConfig: Pick<Config, "default_group">,
  env: NodeJS.ProcessEnv
): string {
  const forced = resolveForcedGroupSecret(env);
  if (forced !== null) return forcedGroupName(forced, env);

  const localFile = findUpwards(cwd, PROJECT_LOCAL_FILE, gitRoot);
  if (localFile) {
    const name = readProjectFile(localFile);
    if (name) return name;
  }
  const projectFile = findUpwards(cwd, PROJECT_FILE, gitRoot);
  if (projectFile) {
    const name = readProjectFile(projectFile);
    if (name) return name;
  }
  if (userConfig.default_group) return userConfig.default_group;
  const envGroup = env.CLAUDE_PEERS_GROUP;
  if (envGroup && envGroup.length > 0) return envGroup;
  return "default";
}

/**
 * Look up a group secret by name in the user config. Returns null if the name
 * is the literal sentinel 'default', or if the name is not defined in the dictionary.
 * Logs a warning on stderr in the latter case so the user understands the fallback.
 */
export function resolveGroupSecret(
  name: string,
  userConfig: Pick<Config, "groups">
): string | null {
  if (name === "default") return null;
  const secret = userConfig.groups[name];
  if (typeof secret === "string" && secret.length > 0) return secret;
  console.error(
    `[claude-peers] group '${name}' resolved but no secret defined in user config; falling back to 'default'`
  );
  return null;
}

/**
 * Compute the group_id from a secret. The 'default' sentinel returns 'default'.
 * Otherwise: sha256(secret) hex, truncated to 32 chars (matches the spec section 4.5).
 */
export function computeGroupId(secret: string | null): GroupId {
  if (secret === null) return "default";
  return createHash("sha256").update(secret, "utf-8").digest("hex").slice(0, 32);
}

/**
 * Compute the full sha256 hex of a secret, used by the broker for TOFU validation.
 * null secret -> null (the 'default' group has secret_hash NULL in SQL).
 */
export function computeGroupSecretHash(secret: string | null): string | null {
  if (secret === null) return null;
  return createHash("sha256").update(secret, "utf-8").digest("hex");
}

/**
 * One-shot helper: resolve the group from cwd/gitRoot and produce all artefacts
 * needed for the handshake.
 */
export function resolveGroup(
  cwd: string,
  gitRoot: string | null,
  userConfig: Pick<Config, "groups" | "default_group">,
  env: NodeJS.ProcessEnv
): { name: string; group_id: GroupId; group_secret_hash: string | null; groups_map: Record<string, GroupId> } {
  // Top precedence: the desktop app forces an isolated group via env/file. This
  // bypasses project files, default_group and CLAUDE_PEERS_GROUP entirely.
  const forced = resolveForcedGroupSecret(env);
  if (forced !== null) {
    const group_id = computeGroupId(forced);
    const group_secret_hash = computeGroupSecretHash(forced);
    const name = forcedGroupName(forced, env);
    const groups_map = buildGroupsMap(userConfig.groups);
    // Inject the forced name so a group_id reverse lookup resolves it instead
    // of '<unknown>'. Forced wins on name collision.
    groups_map[name] = group_id;
    return { name, group_id, group_secret_hash, groups_map };
  }

  const name = resolveGroupName(cwd, gitRoot, userConfig, env);
  const secret = resolveGroupSecret(name, userConfig);
  const group_id = computeGroupId(secret);
  const group_secret_hash = computeGroupSecretHash(secret);
  const groups_map = buildGroupsMap(userConfig.groups);

  return { name, group_id, group_secret_hash, groups_map };
}
