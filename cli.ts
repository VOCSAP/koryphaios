#!/usr/bin/env bun
/**
 * Talks to loopback by default; a configured broker_url/broker_token
 * (shared/config.ts) redirects every command to that remote broker directly
 * instead.
 * 'send' is intentionally absent -- the broker requires a valid instance_token
 * for routing, which only a registered MCP peer holds.
 */

import { loadConfig, brokerUrl, operatorTrustFilePath, settingsFilePath } from "./shared/config.ts";
import type { Peer, GroupStatsResponse, RoadmapUpsertResponse } from "./shared/types.ts";
import { computeProjectKey } from "./shared/summarize.ts";
import { resolveProjectKey } from "./shared/project-key.ts";
import { closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  CONTEXT_DEPOSIT_MAX_INPUT_BYTES,
  DEPOSIT_CAPABILITY_ENV,
  isCapabilityShape,
  isDepositIdShape,
  readGitFacts,
  type ContextDepositRefusal,
  type ContextDepositResponse,
} from "./shared/context-buffer.ts";
import {
  OPERATOR_TRUST_VERSION,
  parseOperatorTrust,
  publicKeyFingerprint,
} from "./shared/operator-trust.ts";
import { deriveOperatorId } from "./shared/approval.ts";

const config = await loadConfig(process.env);
const BROKER_URL = brokerUrl(config);

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return config.broker_token ? { ...extra, Authorization: `Bearer ${config.broker_token}` } : extra;
}

async function brokerGet<T>(path: string): Promise<T> {
  const res = await fetch(`${BROKER_URL}${path}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) {
    throw new Error(`${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

async function brokerPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BROKER_URL}${path}`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

/** A 404 carrying no refusal code comes from a broker that has no such route. */
async function importLots(
  body: Record<string, unknown>
): Promise<{ imported: number; skipped: string[]; lots_created: string[]; cards_placed: string[] }> {
  try {
    return await brokerPost("/roadmap/import-lots", body);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith("404:") && !message.includes('"code"')) {
      throw new Error(`this broker has no lot import, nothing was written (${message})`);
    }
    throw e;
  }
}

/**
 * KNOWN, TRACKED DUPLICATE (card 51fd7b65), not an oversight: a second
 * implementation of "find the git root", the other being server.ts's own
 * private getGitRoot(). Shipping a second producer of a helper the codebase
 * already has is the exact divergence this lot exists to close, one layer
 * down. Deferred hoist into shared/project-key.ts (resolveProjectKey's
 * home): that file was mid-review, and writing into it would have
 * invalidated an in-flight verdict. Delete this copy once it lands there.
 */
async function getGitRoot(cwd: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--show-toplevel"], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code === 0) return text.trim();
  } catch {
    // not a git repo
  }
  return null;
}

function formatPeerLine(p: Peer): string {
  // The name other machines must use, when the upstream broker renamed it.
  const federated = p.upstream_peer_id && p.upstream_peer_id !== p.peer_id ? ` (${p.upstream_peer_id})` : "";
  const head = p.host && p.client_pid
    ? `[${p.group_id}] ${p.peer_id}${federated}  (${p.host} - PID: ${p.client_pid})`
    : `[${p.group_id}] ${p.peer_id}${federated}  PID:${p.pid}`;
  const statusTag = p.status === "active" ? "" : `  <${p.status}>`;
  const viaTag = p.via ? `  via:${p.via}` : "";
  return `${head}${statusTag}  ${p.cwd}${viaTag}`;
}

const DEPOSIT_USAGE = "Usage: bun cli.ts context-deposit --input <file|-> [--replace <deposit_id>]";

function depositExit(code: number, lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(code);
}

async function readDepositInput(input: string): Promise<string> {
  let bytes: Uint8Array;
  if (input === "-") {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of Bun.stdin.stream()) {
      total += chunk.byteLength;
      if (total > CONTEXT_DEPOSIT_MAX_INPUT_BYTES) {
        depositExit(2, [`context-deposit: stdin exceeds ${CONTEXT_DEPOSIT_MAX_INPUT_BYTES} bytes`]);
      }
      chunks.push(chunk);
    }
    bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
  } else {
    let fd: number;
    try {
      // O_NONBLOCK: opening a FIFO with no writer would otherwise hang before fstat can refuse it.
      fd = openSync(input, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    } catch (e) {
      depositExit(2, [`context-deposit: cannot read ${input}: ${e instanceof Error ? e.message : String(e)}`]);
    }
    try {
      if (!fstatSync(fd).isFile()) depositExit(2, [`context-deposit: ${input} is not a regular file`]);
      const buffer = new Uint8Array(CONTEXT_DEPOSIT_MAX_INPUT_BYTES + 1);
      let total = 0;
      for (;;) {
        const n = readSync(fd, buffer, total, buffer.byteLength - total, null);
        if (n === 0) break;
        total += n;
        if (total > CONTEXT_DEPOSIT_MAX_INPUT_BYTES) {
          depositExit(2, [`context-deposit: ${input} exceeds ${CONTEXT_DEPOSIT_MAX_INPUT_BYTES} bytes`]);
        }
      }
      bytes = buffer.subarray(0, total);
    } finally {
      closeSync(fd);
    }
  }
  if (bytes.byteLength === 0) depositExit(2, ["context-deposit: the input is empty"]);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    depositExit(2, ["context-deposit: the input is not valid UTF-8"]);
  }
}

/** One line of remedy per refusal; the text, the capability and its hash are never printed. */
function depositRemedy(refusal: Partial<ContextDepositRefusal>): { code: number; lines: string[] } {
  switch (refusal.reason) {
    case "too_long":
      return {
        code: 3,
        lines: [
          `got_chars: ${refusal.got_chars}  limit_chars: ${refusal.max_chars}`,
          "shorten it and deposit again: next action first, then state, then decisions",
        ],
      };
    case "empty_text":
      return { code: 3, lines: ["the text is empty or blank"] };
    case "ill_formed_text":
    case "forbidden_characters":
      return { code: 3, lines: ["the text holds a control, bidirectional or line-separator character; remove it and retry"] };
    case "quota_owner":
      return {
        code: 4,
        lines: [`held: ${(refusal.held_ids ?? []).join(" ")}`, "replace one of them: --replace <deposit_id>"],
      };
    case "quota_group":
    case "quota_total":
      return { code: 4, lines: ["the broker holds its maximum of deposits; retry later"] };
    case "replace_not_found":
      return { code: 4, lines: ["no live deposit of this session has that id"] };
    case "capability":
      return {
        code: 5,
        lines: [
          "this session holds no usable deposit capability: it was not launched by Kory, runs in a sandbox,",
          "its environment was scrubbed (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB), or the broker restarted since its launch",
        ],
      };
    case "contested":
      return {
        code: 5,
        lines: ["a second live session shares this capability (a nested claude or a teammate): end it, then retry"],
      };
    default:
      return { code: 1, lines: [refusal.error ?? "the broker refused the deposit"] };
  }
}

async function contextDeposit(args: string[]): Promise<void> {
  let input: string | undefined;
  let replace: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if ((flag !== "--input" && flag !== "--replace") || value === undefined) depositExit(2, [DEPOSIT_USAGE]);
    if (flag === "--input") {
      if (input !== undefined) depositExit(2, [DEPOSIT_USAGE]);
      input = value;
    } else {
      if (replace !== undefined || !isDepositIdShape(value)) depositExit(2, [DEPOSIT_USAGE]);
      replace = value;
    }
    i += 1;
  }
  if (input === undefined) depositExit(2, [DEPOSIT_USAGE]);

  const capability = process.env[DEPOSIT_CAPABILITY_ENV];
  if (!isCapabilityShape(capability)) {
    depositExit(5, ["context-deposit: refused (capability)", ...depositRemedy({ reason: "capability" }).lines]);
  }

  const text = await readDepositInput(input);
  const facts = await readGitFacts(process.cwd());

  let res: Response;
  try {
    res = await fetch(`${BROKER_URL}/context/deposit`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ deposit_capability: capability, text, ...facts, ...(replace ? { replace } : {}) }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    depositExit(1, [`context-deposit: broker unreachable at ${BROKER_URL}: ${e instanceof Error ? e.message : String(e)}`]);
  }

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const refusal = (payload ?? {}) as Partial<ContextDepositRefusal>;
    if (res.status >= 500 || !refusal.reason) {
      depositExit(1, [`context-deposit: failed (HTTP ${res.status})`]);
    }
    const remedy = depositRemedy(refusal);
    depositExit(remedy.code, [`context-deposit: refused (${refusal.reason})`, ...remedy.lines]);
  }
  const stored = payload as ContextDepositResponse;
  console.log("context-deposit: stored");
  console.log(`deposit_id: ${stored.deposit_id}`);
  console.log(`peer_id: ${stored.owner_peer_id}`);
  console.log(`chars: ${stored.chars} (limit ${stored.limit_chars})`);
  console.log(`deposited_at: ${stored.deposited_at}`);
  console.log(`head_at_deposit: ${stored.head_at_deposit ?? "none"}  branch: ${stored.branch ?? "none"}`);
  console.log("kept: memory of the broker only; dropped when this session disconnects or relaunches; never written to disk");
  console.log("next: give this deposit_id to the lead. Do not run /clear yourself.");
}

const OPERATOR_TRUST_USAGE = `Usage:
  bun cli.ts operator-trust export [--identity <operator.json>]
  bun cli.ts operator-trust init --public-key <base64-spki> [--label <label>]
  bun cli.ts operator-trust validate [--input <prepared-policy.json>]
  bun cli.ts operator-trust fingerprints`;

type OperatorTrustFlags = { identity?: string; publicKey?: string; label?: string; input?: string };

function operatorTrustExit(code: number, message: string): never {
  console.error(`operator-trust: ${message}`);
  process.exit(code);
}

function parseOperatorTrustFlags(args: string[], allowed: readonly (keyof OperatorTrustFlags)[]): OperatorTrustFlags {
  const flags: OperatorTrustFlags = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (value === undefined) operatorTrustExit(2, OPERATOR_TRUST_USAGE);
    const key = flag === "--identity" ? "identity" : flag === "--public-key" ? "publicKey" : flag === "--label" ? "label" : flag === "--input" ? "input" : null;
    if (key === null || !allowed.includes(key) || flags[key] !== undefined) {
      operatorTrustExit(2, OPERATOR_TRUST_USAGE);
    }
    flags[key] = value;
  }
  return flags;
}

function defaultDeckIdentityPath(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appData, "koryphaios", "config", "operator.json");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "koryphaios", "config", "operator.json");
  }
  const configDir = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(configDir, "koryphaios", "config", "operator.json");
}

function readDeckPublicKey(path: string): string {
  try {
    const value = JSON.parse(readFileSync(path, "utf-8"), (key, current) =>
      key === "" || key === "publicKey" ? current : undefined
    ) as { publicKey?: unknown };
    if (typeof value.publicKey !== "string") {
      operatorTrustExit(2, "identity file has no public key");
    }
    publicKeyFingerprint(value.publicKey);
    return value.publicKey;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("operator-trust:")) throw error;
    operatorTrustExit(2, "identity file has no usable Ed25519 public key");
  }
}

function readOperatorTrust(path = operatorTrustFilePath(settingsFilePath(process.env))) {
  try {
    return parseOperatorTrust(readFileSync(path, "utf-8"));
  } catch (error) {
    operatorTrustExit(2, `cannot validate policy: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function initializeOperatorTrust(publicKey: string, label: string | undefined): void {
  const operator = label === undefined ? { public_key: publicKey } : { public_key: publicKey, label };
  let policy: ReturnType<typeof parseOperatorTrust>;
  try {
    policy = parseOperatorTrust(JSON.stringify({ version: OPERATOR_TRUST_VERSION, operators: [operator] }));
  } catch (error) {
    operatorTrustExit(2, error instanceof Error ? error.message : String(error));
  }

  const path = operatorTrustFilePath(settingsFilePath(process.env));
  mkdirSync(dirname(path), { recursive: true });
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      operatorTrustExit(2, `cannot initialize policy: ${error instanceof Error ? error.message : String(error)}`);
    }
    // O_EXCL decides who creates the file, but the creator's write lands a
    // moment later: a concurrent loser that reads at once sees an empty file.
    // The creator writes the whole document, newline included, in one call.
    for (let attempt = 0; attempt < 200; attempt++) {
      let text = "";
      try {
        text = readFileSync(path, "utf-8");
      } catch (readError) {
        operatorTrustExit(2, `cannot read policy: ${readError instanceof Error ? readError.message : String(readError)}`);
      }
      if (text.endsWith("\n")) break;
      Bun.sleepSync(10);
    }
    const existing = readOperatorTrust();
    const operatorId = deriveOperatorId(publicKey);
    const trusted = existing.trustedOperator(operatorId);
    const detail = trusted?.publicKey === publicKey ? "requested key is already present" : "requested key differs from the existing policy";
    operatorTrustExit(3, `policy already exists; ${detail}`);
  }

  try {
    writeSync(fd, `${JSON.stringify({ version: OPERATOR_TRUST_VERSION, operators: [operator] }, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  const trusted = policy.trustedOperator(deriveOperatorId(publicKey));
  console.log("operator-trust: initialized");
  console.log(`operator_id: ${trusted!.operatorId}`);
  console.log(`fingerprint_sha256: ${publicKeyFingerprint(publicKey)}`);
}

function operatorTrust(args: string[]): void {
  const command = args[0];
  const flags = args.slice(1);
  switch (command) {
    case "export": {
      const { identity } = parseOperatorTrustFlags(flags, ["identity"]);
      const publicKey = readDeckPublicKey(identity ?? defaultDeckIdentityPath());
      console.log(`operator_id: ${deriveOperatorId(publicKey)}`);
      console.log(`public_key: ${publicKey}`);
      console.log(`fingerprint_sha256: ${publicKeyFingerprint(publicKey)}`);
      return;
    }
    case "init": {
      const { publicKey, label } = parseOperatorTrustFlags(flags, ["publicKey", "label"]);
      if (publicKey === undefined) operatorTrustExit(2, OPERATOR_TRUST_USAGE);
      initializeOperatorTrust(publicKey, label);
      return;
    }
    case "validate": {
      const { input } = parseOperatorTrustFlags(flags, ["input"]);
      const trust = readOperatorTrust(input);
      console.log(`operator-trust: valid (${trust.trustedOperators().length} operator(s))`);
      return;
    }
    case "fingerprints": {
      if (flags.length !== 0) operatorTrustExit(2, OPERATOR_TRUST_USAGE);
      for (const operator of readOperatorTrust().trustedOperators()) {
        console.log(`${operator.operatorId}  ${publicKeyFingerprint(operator.publicKey)}${operator.label ? `  ${operator.label}` : ""}`);
      }
      return;
    }
    default:
      operatorTrustExit(2, OPERATOR_TRUST_USAGE);
  }
}

const cmd = process.argv[2];
const flags = process.argv.slice(3);

switch (cmd) {
  case "status": {
    try {
      const health = await brokerGet<{ status: string; peers: number; ws_clients?: number }>("/health");
      console.log(`Broker: ${health.status} (${health.peers} active peer(s))`);
      if (typeof health.ws_clients === "number") {
        console.log(`WebSocket clients: ${health.ws_clients}`);
      }
      console.log(`URL: ${BROKER_URL}`);

      if (health.peers > 0) {
        const peers = await brokerGet<Peer[]>("/admin/peers");
        console.log("\nActive peers:");
        for (const p of peers) {
          console.log(`  ${formatPeerLine(p)}`);
          if (p.role) console.log(`         Role: ${p.role}`);
          if (p.summary) console.log(`         ${p.summary}`);
          if (p.project_key) console.log(`         Project: ${p.project_key}`);
          if (p.tty) console.log(`         TTY: ${p.tty}`);
          console.log(`         Last seen: ${p.last_seen}`);
        }
      }
    } catch {
      console.log(`Broker is not running (or not reachable at ${BROKER_URL}).`);
    }
    break;
  }

  case "peers": {
    const includeDormant = flags.includes("--include-dormant");
    try {
      const url = includeDormant ? "/admin/peers?include_dormant=1" : "/admin/peers";
      const peers = await brokerGet<Peer[]>(url);
      if (peers.length === 0) {
        console.log("No peers registered.");
      } else {
        for (const p of peers) {
          console.log(formatPeerLine(p));
          if (p.role) console.log(`  Role: ${p.role}`);
          if (p.summary) console.log(`  Summary: ${p.summary}`);
          if (p.project_key) console.log(`  Project: ${p.project_key}`);
        }
      }
    } catch {
      console.log(`Broker is not running (or not reachable at ${BROKER_URL}).`);
    }
    break;
  }

  case "groups": {
    try {
      const stats = await brokerGet<GroupStatsResponse>("/group-stats");
      if (stats.groups.length === 0) {
        console.log("No groups with active peers.");
      } else {
        console.log("Active peers per group:");
        for (const g of stats.groups) {
          console.log(`  ${g.group_id}  ${g.active_peers}`);
        }
      }
    } catch {
      console.log(`Broker is not running (or not reachable at ${BROKER_URL}).`);
    }
    break;
  }

  case "kill-broker": {
    if (process.platform === "win32") {
      console.error("kill-broker is Linux/macOS only (uses lsof). On Windows, stop the broker process manually.");
      process.exit(1);
    }
    try {
      const health = await brokerGet<{ status: string; peers: number }>("/health");
      console.log(`Broker has ${health.peers} active peer(s). Shutting down...`);
      const proc = Bun.spawnSync(["lsof", "-ti", `:${config.port}`]);
      const pids = new TextDecoder()
        .decode(proc.stdout)
        .trim()
        .split("\n")
        .filter((p) => p);
      for (const pid of pids) {
        process.kill(parseInt(pid), "SIGTERM");
      }
      console.log("Broker stopped.");
    } catch {
      console.log("Broker is not running.");
    }
    break;
  }

  case "roadmap-export": {
    // Prints the JSON snapshot to stdout: redirect to a file to version/backup it.
    const projectKey = flags[0];
    if (!projectKey) {
      console.error("Usage: bun cli.ts roadmap-export <project_key>  (e.g. github.com/owner/repo)");
      process.exit(1);
    }
    try {
      const dump = await brokerGet<unknown>(
        `/roadmap/export?project_key=${encodeURIComponent(projectKey)}`
      );
      console.log(JSON.stringify(dump, null, 2));
    } catch (e) {
      console.error(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    break;
  }

  case "roadmap-import": {
    // Reads a roadmap-export JSON file and bulk-imports it (ids/timestamps kept).
    const file = flags[0];
    const byFlagIdx = flags.indexOf("--by");
    const by = byFlagIdx !== -1 ? flags[byFlagIdx + 1] : undefined;
    if (!file || !by) {
      console.error(
        "Usage: bun cli.ts roadmap-import <export.json> --by <name> [--project-key <key>] [--force]"
      );
      // Card 40ddf1f5: --by is required, not optional -- this route's author
      // is never proven (no instance_token flows through the CLI's
      // bearer-only auth), so it must be a hand-typed choice, not a silent
      // default (e.g. 'deck'), same discipline as roadmap-add's own --by.
      process.exit(1);
    }
    try {
      const dump = JSON.parse(await Bun.file(file).text()) as {
        format?: unknown;
        project_key?: string;
        items?: unknown[];
        lots?: unknown;
      };
      const keyFlagIdx = flags.indexOf("--project-key");
      const projectKey = keyFlagIdx !== -1 ? flags[keyFlagIdx + 1] : dump.project_key;
      if (!projectKey) {
        console.error("No project_key in the file; pass --project-key <key>.");
        process.exit(1);
      }
      // --force is a deliberate, hand-typed escape hatch: it overrides the
      // default skip-every-locked-card behaviour below for the WHOLE import,
      // for an operator who is certain. Typing it here cannot happen by
      // accident. But /roadmap/import is a plain bearer-authenticated HTTP
      // route (broker.ts), so force:true remains as declarative there as
      // everything else the broker token authorizes -- this CLI verb is the
      // only caller that sets it in this repo, not the only one that could.
      // The hole that used to let any bearer-token holder silently overwrite
      // a locked card AND erase its lock columns has narrowed (defect 1+2,
      // card 40ddf1f5) to one that still requires declaring force:true out
      // loud, but has not closed: a real capability check on this route is
      // card 39c40571's scope, not this one's.
      const force = flags.includes("--force");
      // A file with lots goes to the lot route alone: /roadmap/import would drop them in silence.
      const carriesLots = dump.lots !== undefined && !(Array.isArray(dump.lots) && dump.lots.length === 0);
      const result: { imported: number; skipped: string[]; lots_created?: string[]; cards_placed?: string[] } =
        carriesLots
          ? await importLots({ format: dump.format, project_key: projectKey, items: dump.items, lots: dump.lots, by, force })
          : await brokerPost("/roadmap/import", { project_key: projectKey, items: dump.items ?? [], by, force });
      console.log(`Imported ${result.imported} item(s) into ${projectKey}.`);
      if (result.lots_created) {
        console.log(`${result.lots_created.length} lot(s) created, ${result.cards_placed?.length ?? 0} card(s) placed.`);
      }
      if (result.skipped.length > 0) {
        console.log(
          `Skipped ${result.skipped.length} card(s) (locked, or inactive -- --force only overrides the lock): ${result.skipped.join(", ")}`
        );
      }
    } catch (e) {
      console.error(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    break;
  }

  case "roadmap-add": {
    // File-based by design (agent-forge --input convention), not argv: card
    // prose is long/multi-line, and quoting it through a shell is fragile.
    // This is the sanctioned fallback when a session's own tool-list omits
    // the MCP roadmap_add tool (a harness-side snapshot gap, independent of
    // the server -- see desktop/deck-plugin/skills/roadmap-card/SKILL.md). The broker
    // token is resolved internally by loadConfig()/authHeaders(); this verb's
    // argv surface never carries it, so the caller never sees or types it.
    const inputFlagIdx = flags.indexOf("--input");
    const file = inputFlagIdx !== -1 ? flags[inputFlagIdx + 1] : undefined;
    if (!file) {
      console.error("Usage: bun cli.ts roadmap-add --input <payload.json>");
      process.exit(1);
    }
    try {
      const payload = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
      for (const field of ["by", "title"] as const) {
        if (!payload[field] || typeof payload[field] !== "string") {
          console.error(`Payload must include a string '${field}' field.`);
          process.exit(1);
        }
      }

      // Derives its own project_key from cwd (computeProjectKey for a git
      // remote, resolveProjectKey's local:<hash> fallback otherwise) rather
      // than trusting the payload's project_key.
      // A caller-supplied value can be miscomputed or stale and would silently
      // write into the wrong project's roadmap with no error.
      const cwd = process.cwd();
      const gitRoot = await getGitRoot(cwd);
      const remoteProjectKey = await computeProjectKey(cwd);
      const derivedProjectKey = resolveProjectKey(remoteProjectKey, gitRoot, cwd);

      // A payload-declared project_key must agree with the key derived from cwd.
      // Rejecting a mismatch makes the caller's intended project explicit before
      // a request can target a different roadmap.
      if (
        typeof payload.project_key === "string" &&
        payload.project_key.length > 0 &&
        payload.project_key !== derivedProjectKey
      ) {
        console.error(
          `Payload's project_key ('${payload.project_key}') does not match this repo's derived key ` +
            `('${derivedProjectKey}') -- remove project_key from the payload and let this verb derive it ` +
            `from cwd, or fix the mismatch.`
        );
        process.exit(1);
      }

      // This verb cannot present an instance_token, so `by` is attributed as an
      // unproven CLI claim rather than a registered peer's identity --
      // exempting it from the guard entirely would reopen the impersonation
      // hole the guard closes.
      // Any instance_token present in the payload is dropped rather than
      // forwarded, so this verb can never be used to launder one.
      const claimed = String(payload.by);
      const { instance_token: _dropped, project_key: _droppedProjectKey, ...safePayload } = payload;
      const result = await brokerPost<RoadmapUpsertResponse>("/roadmap/upsert", {
        ...safePayload,
        project_key: derivedProjectKey,
        by: claimed.startsWith("cli:") ? claimed : `cli:${claimed}`,
      });
      console.log(JSON.stringify(result.item, null, 2));
    } catch (e) {
      console.error(`roadmap-add failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    break;
  }

  case "context-deposit":
    await contextDeposit(flags);
    break;

  case "operator-trust":
    operatorTrust(flags);
    break;

  case "mcp-daemon": {
    const { runMcpDaemonCommand } = await import("./shared/mcp-daemon-status.ts");
    process.exitCode = await runMcpDaemonCommand(flags);
    break;
  }

  default:
    console.log(`claude-peers CLI v0.4

Usage:
  bun cli.ts status                       Show broker status and all peers
  bun cli.ts peers [--include-dormant]    List peers across all groups
  bun cli.ts groups                       Show active peer counts per group
  bun cli.ts kill-broker                  Stop the broker daemon (Linux/macOS only)
  bun cli.ts roadmap-export <project_key> Print a project's roadmap as JSON (stdout)
  bun cli.ts roadmap-import <export.json> --by <name> [--project-key <key>] [--force]
                                          Bulk-import a roadmap export (ids kept);
                                          without --force, skips locked cards and
                                          refuses a file naming a purged lot
  bun cli.ts roadmap-add --input <payload.json>
                                          Create one roadmap item (fallback for
                                          roadmap_add when the MCP tool is
                                          absent from a session's tool-list)
  bun cli.ts context-deposit --input <file|-> [--replace <deposit_id>]
                                          Deposit this session's context summary
                                          in the broker's memory (Kory launches)
  bun cli.ts operator-trust <export|init|validate|fingerprints>
                                          Administer the local static operator trust policy
  bun cli.ts mcp-daemon <status|restart>  Show the shared MCP daemons and the sessions in bun
                                          fallback; restart the daemon of this clone

Note: 'send' is no longer available -- use the MCP send_message tool from
within Claude Code (the broker requires a valid instance_token).

Configuration: env CLAUDE_PEERS_PORT (default 7899) or settings file.
Broker URL: ${BROKER_URL}`);
}
