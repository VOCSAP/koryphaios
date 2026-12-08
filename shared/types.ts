import type { DelegationPolicy, DelegationTaskAction, DelegationTaskStatus } from "./delegated-task.ts";
import type { PeerTelemetrySnapshot } from "./peer-telemetry.ts";
import type { LotQueueDeltaOp, LotQueueRev, QueueDeltaOp } from "./roadmap-queue-delta.ts";
import type { RoadmapLot } from "./roadmap-lot.ts";
import type { LotExecutionState, LotInterruptionReason } from "./roadmap-execution.ts";
import type { LotBase, LotConflictReason, LotDeltaEntry, LotDeltaMeta, LotFact, LotSnapshot } from "./roadmap-lot-sync.ts";

// Display name for a peer, mutable via set_id, unique per (peer_id, group_id).
export type PeerId = string;

// UUID v4 routing token, immutable for the lifetime of a peer row.
// Used as primary key, foreign key in messages, key in wsPool, key in peer_sessions.
export type InstanceToken = string;

// 32-hex-char identifier derived from sha256(group_secret).slice(0, 32),
// or the literal sentinel 'default' when no secret is configured.
export type GroupId = string;

// --- Domain entities ---

export interface Peer {
  instance_token: InstanceToken;
  peer_id: PeerId;
  group_id: GroupId;
  pid: number; // PID of the bun server.ts process (always local to the broker host)
  cwd: string;
  git_root: string | null;
  tty: string | null;
  summary: string;
  registered_at: string; // ISO timestamp
  last_seen: string; // ISO timestamp
  host: string; // Client hostname (from handshake)
  client_pid: number; // Client-side PID (Claude Code)
  project_key: string | null; // Normalized git remote URL
  status: PeerStatus;
  last_activity_at: string | null; // ISO timestamp of last message sent or received
  activity_status: ActivityStatus;  // computed by broker, not stored
  // A LAUNCH property, not persisted identity: the transport (CLAUDE_PEERS_ROLE,
  // process env set by the Deck at spawn) wins on every /register, dormant
  // resume included -- an empty/absent transport is a declaration of "no
  // role" and overwrites whatever was stored (broker.ts handleRegister,
  // normalized via trim/lowercase/ROLE_REGEX, NULL when absent or malformed).
  // Read-only to the agent: reserved by role, not resistant to a deliberately
  // hostile agent -- never call this "secure".
  role: string | null;
  /**
   * Federation origin label (DESIGN-PEER-FEDERATION §2.2/§2.3). NULL = a
   * client of THIS broker. On an upstream, the first 8 chars of the replica_id
   * that relays the row; on a replica, 'upstream' for a native upstream peer or
   * the 8-char label of the other replica relaying it. A display label, never
   * a key: the keys are relay_id/relay_ref (upstream) and
   * (group_id, upstream_peer_id) (replica), neither of which is public.
   */
  via: string | null;
  /**
   * The name this row carries on the UPSTREAM broker, when it differs from or
   * defines it: the alias assigned to a local peer whose peer_id collided
   * upstream, or the true upstream name of a mirrored remote peer. NULL when
   * not federated.
   */
  upstream_peer_id: string | null;
}

export type PeerStatus = "active" | "dormant";
export type ActivityStatus = "active" | "sleep" | "closed";

/**
 * The peer shape crossing the broker's HTTP boundary. The routing token
 * (instance_token) and the local PIDs are the impersonation capability and are
 * NEVER serialized to a client — only these public columns are. list-peers and
 * admin/peers both project to this shape.
 */
export type PublicPeer = Omit<Peer, "instance_token" | "pid" | "client_pid"> & {
  /**
   * Computed by /list-peers on a mirrored remote peer while the replica's
   * link to its upstream is down and the federation grace still runs (ISO
   * timestamp of the cut). Absent or null otherwise. Lives in no column.
   */
  link_down_since?: string | null;
  telemetry?: PeerTelemetrySnapshot;
};

export interface Message {
  id: number;
  from_token: InstanceToken;
  to_token: InstanceToken;
  group_id: GroupId;
  text: string;
  sent_at: string; // ISO timestamp
  delivered: boolean;
  from_context_pct: number | null;
  from_context_observed_at: number | null;
}

// Broker-internal row representations (used by SQL queries, not the public API).

export interface GroupRow {
  group_id: GroupId;
  secret_hash: string | null; // NULL for the 'default' group (no auth)
  name: string | null;
  created_at: string;
}

export interface PeerSessionRow {
  session_key: string; // sha256(host || \0 || cwd || \0 || group_id)
  instance_token: InstanceToken;
  group_id: GroupId;
  host: string;
  cwd: string;
  last_active_at: string;
}

// --- Broker API: requests ---

export interface RegisterRequest {
  pid: number; // pid of the bun server.ts process (local to broker)
  cwd: string;
  git_root: string | null;
  tty: string | null;
  summary: string;
  host: string;
  client_pid: number;
  project_key: string | null;
  group_id: GroupId;
  group_secret_hash: string | null;
  claude_cli_pid?: number; // PID of the Claude Code CLI process (process.ppid of server.ts)
  // From CLAUDE_PEERS_ROLE env var, a launch property -- wins on every
  // /register, dormant resume included (see Peer.role). Normalized
  // broker-side. Never trust this field as authorization proof.
  role?: string;
  /**
   * The Deck's per-tile token
   * (CLAUDE_PEERS_DESK_SESSION), part of the broker's identity KEY: it decides
   * WHICH peer_sessions row, so N agents sharing one directory each own one
   * instead of fighting over a single row. A randomUUID stable across /clear,
   * compact and restart. Optional: a non-Deck CLI omits it and the broker
   * delegates to the legacy (host, cwd, group_id) key, unchanged.
   * Never trust this field as authorization proof -- it is a capability the
   * caller DECLARES, not one it proves; an agent able to read another tile's
   * environment can present it. It raises the bar, it does not fence.
   */
  desk_session?: string;
  /**
   * The CURRENT Claude Code session id
   * (CLAUDE_CODE_SESSION_ID). Deliberately NOT part of the key -- it rotates
   * on /clear, which would move the key under a living tile -- it is STORED in
   * the row and only decides whether an existing row may be reclaimed after
   * the tile token itself changed (the Restore gesture mints a new tile id and
   * keeps the CC session). Optional, and same caveat as desk_session: declared
   * by the caller, never an authorization proof.
   */
  cc_session_id?: string;
  /**
   * sha256 hex of this launch's CLAUDE_PEERS_DEPOSIT_CAPABILITY, never the raw
   * value. The broker binds it in RAM to the instance_token it returns. Not an
   * authorization proof on its own: a deposit needs the raw capability, and is
   * refused while two active peers share this hash.
   */
  deposit_capability_hash?: string;
  /** sha256 hex of this launch's CLAUDE_PEERS_TELEMETRY_CAPABILITY, never the raw value. */
  telemetry_capability_hash?: string;
  /**
   * Context resume protocol version this server speaks. A self-declaration
   * kept in RAM next to the capability binding, never stored or published; a
   * context reserve is refused while the owner has not announced it.
   */
  context_resume_version?: number;
  /**
   * Inbox attestation. `auth` is a v1 proof of the Deck's
   * run credential over this whole body: it makes the new instance a member of
   * that run. `resume_instance_token` is the previous private token of this
   * same instance. For an instance bound to a run it is only honoured inside
   * the signed payload; for any other it resumes the row without a proof when
   * the relay pid, its generation, the host and the group all match.
   */
  inbox_operation?: "register";
  resume_instance_token?: string;
  /** Opaque identity of the process behind `pid` (its start time), compared for equality on a resume. */
  pid_generation?: string;
  auth?: ApprovalAuthProof;
}

export interface InboxBindingAck {
  version: 1;
  run_ref: string;
  group_id: GroupId;
}

export interface RegisterResponse {
  peer_id: PeerId;
  instance_token: InstanceToken;
  inbox_binding: InboxBindingAck | null;
  // Always normalizeRole(body.role) -- the transport wins unconditionally,
  // so this only ever differs from the request body by NORMALIZATION (trim/
  // lowercase/ROLE_REGEX validation), never by a stored value winning over
  // it. This is what whoami surfaces as "my own role".
  role: string | null;
  /** Present only when the request carried `resume_instance_token`: "token" when the row was resumed, false otherwise. */
  resumed?: "token" | false;
}

export interface HeartbeatRequest {
  instance_token: InstanceToken;
}

export interface SetSummaryRequest {
  instance_token: InstanceToken;
  summary: string;
}

export interface DisconnectRequest {
  instance_token: InstanceToken;
}

export interface UnregisterRequest {
  instance_token: InstanceToken;
}

export interface SetIdRequest {
  instance_token: InstanceToken;
  new_peer_id: PeerId;
}

export interface SetIdResponse {
  peer_id: PeerId;
  previous: PeerId;
}

export interface ListPeersRequest {
  scope: "machine" | "directory" | "repo";
  // The requesting peer's identity. group_id is resolved server-side from instance_token.
  instance_token: InstanceToken;
  cwd: string;
  git_root: string | null;
  project_key?: string | null;
}

export interface SendMessageRequest {
  from_token: InstanceToken;
  to_peer_id?: PeerId; // resolved against the sender's group_id by the broker
  text?: string;
  deadline_sec?: number;
  task_id?: string;
  task_action?: DelegationTaskAction;
  task_label?: string;
  /**
   * Set by the MCP from the session's registered role, never from an agent argument; the broker
   * validates it. Absent on an older client, which keeps the contract it had.
   */
  untracked_reply_policy?: UntrackedReplyPolicy;
  /** Set by the MCP alongside the policy; omitted by the tool means true. */
  expects_reply?: boolean;
  /**
   * Inbox attestation. A v1 proof of the Deck's run
   * credential over this whole body. Required for an operator deposit from an
   * instance that was bound to a run; ignored for peer-to-peer messages.
   */
  auth?: ApprovalAuthProof;
}

export type UntrackedReplyPolicy = "lead" | "warn";

/** Why an accepted send cannot be given a deadline afterwards. */
export type TrackingUnavailableReason = "remote_peer" | "no_operator_inbox" | "self_target";

export interface DelegatedTask {
  task_id: string;
  group_id: GroupId;
  delegator_peer_id: PeerId;
  delegate_peer_id: PeerId;
  label: string;
  status: DelegationTaskStatus;
  due_at_ms: number | null;
  decision_due_at_ms: number | null;
  rearm_count: number;
  generation: number;
  policy: DelegationPolicy;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  terminal_reason: string | null;
  escalation_result: string | null;
}

export interface DelegationTaskRef {
  task_id: string;
  label: string;
  due_at: string | null;
  status: DelegationTaskStatus;
}

/**
 * Recomputed at every delivery, never stored. `task` is the task the message
 * validly cites; `open_from_recipient_to_sender` is set only on an uncited
 * message from a delegate to its delegator, `tasks` capped while `total` stays
 * exact.
 */
export interface DelegationContext {
  task?: DelegationTaskRef & { recipient_side: "delegator" | "delegate" };
  open_from_recipient_to_sender?: { total: number; tasks: DelegationTaskRef[] };
}

export interface DelegationsListRequest {
  from_token: InstanceToken;
  peer_id?: PeerId | "*";
}

export interface DelegationsListResponse {
  tasks: DelegatedTask[];
}

export interface DelegationsCloseRequest {
  from_token: InstanceToken;
  task_id: string;
}

export interface DelegationsCloseResponse {
  task: DelegatedTask;
}

export interface DelegationsAttachRequest {
  from_token: InstanceToken;
  message_id: number;
  deadline_sec: number;
}

export interface DelegationsAttachResponse {
  task: DelegatedTask;
  already_tracked: boolean;
}

export interface SendMessageResponse {
  ok: boolean;
  error?: string;
  /** Present when the broker stored the message itself (not relayed). */
  message_id?: number;
  task?: DelegatedTask;
  /** Only on an accepted send that carried an untracked_reply_policy. */
  tracking_unavailable?: TrackingUnavailableReason;
  /**
   * Set by a replica when the target is a remote peer and the upstream link is
   * down within the federation grace: the message sits in the local queue and
   * leaves at the first successful pass, or is dropped (sender notified) when
   * the grace expires. `grace_left_sec` says how long it can still wait.
   */
  queued?: boolean;
  grace_left_sec?: number;
}

export interface PollMessagesRequest {
  instance_token: InstanceToken;
}

/**
 * A message as delivered to a client (B1/NF-A). The broker resolves the sender
 * server-side and NEVER exposes the routing tokens (from_token/to_token): the
 * client receives the already-resolved from_peer_id (+ sender meta), exactly
 * like the WebSocket push frame. Reserved senders resolve to their sentinel
 * peer_id ("deck"/"operator"); an unresolvable (gone) sender yields "".
 */
export interface DeliveredMessage {
  id: number;
  from_peer_id: PeerId;
  from_summary: string;
  from_host: string;
  from_cwd: string;
  group_id: GroupId;
  text: string;
  sent_at: string;
  delivered: boolean;
  delegation_context?: DelegationContext;
  from_context_pct?: number;
  from_context_observed_at?: number;
}

export interface PollMessagesResponse {
  messages: DeliveredMessage[];
}

// The Deck broadcasts outbound, fire-and-forget announcements via POST
// /announce, stored under a reserved, non-routable sender so peers cannot reply
// -- send_message to 'deck' fails since the reserved row stays dormant and
// active-target resolution misses it.

/**
 * Single source of truth for every reserved sentinel identity: adding one means
 * adding an entry here, since the sites that process each sentinel individually
 * (seed a dormant row, exempt it from TTL purge, map it to a from_peer_id,
 * refuse it as a set_id target) can only derive from an enumerable list.
 * Every *_INSTANCE_TOKEN/*_PEER_ID constant must be derived from this array via
 * sentinelToken(), never a hardcoded literal --
 * findUnbackedInstanceTokenExports/findUnbackedPeerIdExports make that
 * reciprocity checkable, but only for a constant declared in this module whose
 * export name ends in _INSTANCE_TOKEN or _PEER_ID.
 */
export interface SentinelDefinition {
  readonly instanceToken: InstanceToken;
  readonly peerId: PeerId;
}

export const SENTINEL_DEFINITIONS: readonly SentinelDefinition[] = [
  { instanceToken: "__deck__", peerId: "deck" },
  { instanceToken: "__operator__", peerId: "operator" },
];

export const SENTINEL_INSTANCE_TOKENS: readonly InstanceToken[] = SENTINEL_DEFINITIONS.map(
  (d) => d.instanceToken
);

function sentinelToken(peerId: PeerId): InstanceToken {
  const found = SENTINEL_DEFINITIONS.find((d) => d.peerId === peerId);
  if (!found) throw new Error(`shared/types.ts: no SENTINEL_DEFINITIONS entry for peerId '${peerId}'`);
  return found.instanceToken;
}

export const DECK_INSTANCE_TOKEN: InstanceToken = sentinelToken("deck");
export const DECK_PEER_ID: PeerId = "deck";
/**
 * Reserved operator inbox sentinel: notify_operator and ask_operator deposit to
 * it, the Deck polls /operator-inbox. Permanently dormant like the deck row -- never listed,
 * never purged.
 */
export const OPERATOR_INSTANCE_TOKEN: InstanceToken = sentinelToken("operator");
export const OPERATOR_PEER_ID: PeerId = "operator";
/**
 * Derived from SENTINEL_DEFINITIONS plus the literal "system" -- system has no
 * instance_token sentinel row, only a reserved display name.
 */
export const RESERVED_PEER_IDS: readonly PeerId[] = [
  ...SENTINEL_DEFINITIONS.map((d) => d.peerId),
  "system",
];

/**
 * Checks whether the derivation above actually held: given a module namespace,
 * returns the names of any *_INSTANCE_TOKEN/*_PEER_ID export whose value is not
 * present in the derived array -- a hardcoded literal bypassing
 * sentinelToken()/SENTINEL_DEFINITIONS would otherwise pass silently.
 * Pure over a passed-in object, not self-reflection, so a test can feed both
 * the real namespace and a synthetic bad one in the same assertion.
 */
export function findUnbackedInstanceTokenExports(
  moduleExports: Record<string, unknown>
): string[] {
  return Object.keys(moduleExports)
    .filter((k) => k.endsWith("_INSTANCE_TOKEN"))
    .filter((k) => !SENTINEL_INSTANCE_TOKENS.includes(moduleExports[k] as InstanceToken));
}

export function findUnbackedPeerIdExports(moduleExports: Record<string, unknown>): string[] {
  return Object.keys(moduleExports)
    .filter((k) => k.endsWith("_PEER_ID"))
    .filter((k) => !RESERVED_PEER_IDS.includes(moduleExports[k] as PeerId));
}

/**
 * Sentinel values are public labels the broker writes on its own rows, never
 * credentials -- a request presenting one proves nothing and must be refused
 * wherever a token is used as proof of identity.
 * Matches on shape (__..__) rather than enumeration, so a future sentinel is
 * caught without extending a list.
 */
export function isSentinelInstanceToken(token: string): boolean {
  return /^__.+__$/.test(token);
}

export interface AnnounceRequest {
  group_id: GroupId;
  group_secret_hash: string | null;
  text: string;
  /** Optional peer_id to exclude from the broadcast (e.g. the just-joined peer). */
  exclude_peer_id?: PeerId | null;
  /**
   * Targeted announce (PLAN C10): deliver to this ONE active peer of the group
   * instead of broadcasting (used to notify the team-lead). Same reserved
   * `deck` sender and no-reply semantics. 404 when the peer is not active.
   */
  to_peer_id?: PeerId | null;
}

export interface AnnounceResponse {
  sent: number;
}

// Items are scoped by project_key, not group_id: groups are ephemeral (a fresh
// secret per Deck launch) while the project is stable, so every session on the
// same repo shares one roadmap regardless of group.
// No foreign key to peers/groups -- created_by/updated_by are plain-text
// snapshots -- so the lifecycle is independent of sessions: no cleanup timer,
// deletion is a reversible archive.

// 'directive' (CT1) is a control card, not a work item: it carries a `directive`
// command the Deck app INJECTS into the terminals of `target_peer_ids` when the
// card reaches the head of the dispatch queue. Agents never execute directives.
export type RoadmapKind = "feature" | "bug" | "debt" | "idea" | "chore" | "directive";
export type RoadmapPriority = "must" | "should" | "could" | "wont"; // MoSCoW
export type RoadmapLevel = "low" | "medium" | "high";
export type RoadmapStatus = "idea" | "planned" | "in_progress" | "done" | "archived";
/**
 * The context/token-economy command a `directive` card runs (CT1). The Deck
 * maps each to a CODE-CONSTANT keystroke sequence typed into a target session's
 * PTY -- never free text. `magic_compact` prefers the Magic Compact plugin and
 * falls back to `compact` when it is absent (CT4).
 */
export type RoadmapDirective = "clear" | "compact" | "magic_compact";
/**
 * Who the card is waiting on, orthogonal to `status` (where the work stands)
 * and to `priority` (whether it is worth doing). 'ready-for-agent' is the one
 * that carries a guarantee: the card is specified enough for an AFK agent to
 * take it as written.
 * 'wontfix' is the single role overlapping another field, and the two are held
 * consistent by refusal, never by derivation -- see refusesTriageContradiction.
 */
export const ROADMAP_TRIAGE_ROLES = [
  "needs-triage",
  "needs-info",
  "ready-for-agent",
  "ready-for-human",
  "wontfix",
] as const;
/** Derived from the list, never written twice: the validator and the type cannot drift apart. */
export type RoadmapTriage = (typeof ROADMAP_TRIAGE_ROLES)[number];

export interface RoadmapItem {
  /** uuid, immutable. */
  id: string;
  project_key: string;
  kind: RoadmapKind;
  title: string;
  /** Free markdown. */
  description: string;
  /** Why it matters (business value, in words). */
  rationale: string;
  /**
   * Implementation briefing for the agent that will pick the item up later
   * (PLAN C20): objective, constraints/scope boundaries, pointers to relevant
   * files, acceptance criteria, decisions already made. Description = what,
   * rationale = why, context = how/where. Free markdown, '' when absent.
   */
  context: string;
  priority: RoadmapPriority;
  /** Impact ("value" badge). */
  value: RoadmapLevel;
  /** Complexity ("effort" badge). */
  effort: RoadmapLevel;
  status: RoadmapStatus;
  /**
   * Triage role, null while the card has never been triaged. A content field:
   * it replicates and arbitrates like status, so two brokers cannot disagree
   * on who a card is waiting for.
   */
  triage: RoadmapTriage | null;
  tags: string[];
  /** ids of items this one depends on. */
  depends_on: string[];
  /** peer_id or 'deck' snapshot at creation -- attribution only, no FK. */
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  /**
   * ISO UTC instant of the last real content or qualification change asked by
   * an agent or the operator; null when unknown (cards that predate the
   * column are never backfilled). Never set by lock sweeps, leases, queue
   * moves or replication transport, and not writable through roadmap_add /
   * roadmap_update. Metadata attached to the retained content, outside
   * ROADMAP_SYNC_CONTENT_FIELDS: it never decides a conflict.
   */
  content_updated_at: string | null;
  content_rev?: number;
  /**
   * SHA-256 of the operational state a dispatch depends on and content_rev does
   * not cover (queue, lock, park, relay, contest, sync state). Computed on read
   * by the broker that holds the card; never replicated, never an authorization.
   */
  dispatch_state_tag?: string;
  /** Set when archived (soft delete, reversible); null otherwise. */
  deleted_at: string | null;
  /**
   * Dispatch-queue position (PLAN C15): 1-based order of the operator's
   * "send to the team-lead next" queue; null = not queued. Managed by the
   * Deck; agents normally leave it alone.
   */
  queue: number | null;
  /**
   * Lot the card belongs to, null when none; absent from a broker that predates
   * lots. A queued card always names one. Not content, like `queue`: it never
   * versions content_rev nor decides a conflict.
   */
  lot_id?: string | null;
  /**
   * Agent work-lock (PLAN K2): true while an agent is ACTIVELY working on the
   * item, distinguishing "really in progress" from "in_progress but waiting".
   * Set automatically by the broker when a non-'deck' author moves the item to
   * in_progress; cleared when the item leaves in_progress, on explicit unlock,
   * or by the stale-lock sweep (owner peer gone / TTL).
   */
  locked: boolean;
  /**
   * peer_id snapshot of the lock owner (the author of the write that locked
   * the item -- rides the existing `by` field, no registration protocol and no
   * FK, like created_by). null when unlocked.
   */
  locked_by: string | null;
  /** ISO timestamp of the lock, for the TTL sweep. null when unlocked. */
  locked_at: string | null;
  /**
   * locked_by alone is unique only per group; this is the group_id half of that
   * composite key -- it answers who holds the lock, not which group may see the
   * card (the roadmap's own scope stays project_key).
   * null when unlocked, or when the row predates this column (fail-open
   * migration state).
   */
  locked_group: string | null;
  /**
   * kind 'directive' (CT1): the app-executed command; null for every other
   * kind. Persisted so the card survives broker restarts like any roadmap row.
   */
  directive: RoadmapDirective | null;
  /**
   * kind 'directive' (CT1): peer_id snapshots the command is injected into
   * (plain text, no FK -- like created_by). [] for non-directive items.
   */
  target_peer_ids: string[];
  /**
   * Set only when the write's by is a reserved name proven by an Ed25519-signed
   * operator credential. An ordinary agent's write preserves the existing
   * value; a stale-lock sweep resets it to null the same way it resets
   * locked_by; a signed reorder does not stamp it (a queue write, not an
   * authorship event on the card).
   * Attribution, not ownership -- ownership of an active work-lock stays
   * locked_by/locked_at.
   */
  operator_id?: string;
  /**
   * An inactive card stays visible and ordinary edits (retitle, tags,
   * description, context) stay permitted, but any write moving it toward
   * status=in_progress or locked=true is refused while this is true.
   * Never a RoadmapStatus value -- stays orthogonal to (and distinct from)
   * wont. Toggling requires author.operator_id, deliberately absent from the
   * roadmap_update MCP tool schema so an ordinary agent cannot self-unblock.
   */
  inactive: boolean;
  /**
   * Set when an operator pauses the agent holding this card's lock instead of
   * hard-stopping it -- the lock itself is left untouched, this only exempts
   * the card from the TTL/owner-gone sweep for LOCK_PARK_TTL_SEC.
   * Nullity is the state, no separate boolean. Cleared together with
   * lock_parked_by whenever the lock itself is cleared.
   */
  lock_parked_at: string | null;
  /**
   * Card aaf4537d: the `operator_id` (never a client-declared `by`) of the
   * operator who parked this card -- distinct from `operator_id` above,
   * which means "last operator to sign ANY write on this card" and gets
   * overwritten by any subsequent signed write, and distinct from
   * `locked_by`, which is the AGENT holding the work-lock, not the operator
   * who paused it. A dedicated field, not a reuse of either: two different
   * operators on a shared broker could each sign a write as `by='deck'`, and
   * without this field a later unrelated signed write from operator B would
   * silently steal operator A's park in `refusesParkedArchive`'s comparison.
   * null when unparked.
   */
  lock_parked_by: string | null;
  /**
   * Replica-side reconciliation state of this card against the upstream
   * broker: 'conflict' when both sides changed the content since the common
   * base and the operator has not chosen yet. Always 'clean' on a broker that
   * is not a replica.
   */
  sync_state: RoadmapSyncState;
  /**
   * Replica-side scope of the work-lock: 'local' (taken while the upstream
   * was unreachable, not yet asserted), 'global' (held on the upstream through
   * this replica's relay), 'contested' (refused upstream because another
   * holder has it), 'remote' (mirrors a lock held upstream by a third party,
   * refreshed by the pull), 'release_pending' (released locally, release not
   * yet sent). null when unlocked or on a non-replica broker.
   */
  lock_scope: RoadmapLockScope | null;
  /**
   * Upstream-side list of `"<peer_id>@<replica_id>"` holders who hold this
   * card locally while it is locked here by someone else. Visibility only;
   * never a lock guard input.
   */
  lock_contested_by: string[];
}

// --- Roadmap replication (DESIGN-OFFLINE-REPLICA) ---

export type RoadmapSyncState = "clean" | "conflict";

export type RoadmapLockScope = "local" | "global" | "contested" | "remote" | "release_pending";

/**
 * The sixteen columns whose divergence between a replica and its upstream IS
 * a conflict. `queue` (upstream wins), the lock columns (own protocol),
 * `updated_by`/`updated_at`/`created_*` (ride along, never decide) and
 * `operator_id` (never crosses) are deliberately absent.
 * The Deck holds a hand-written copy of this list with no import relation to
 * this one, so the two are pinned equal by a cross-file guard test.
 */
export const ROADMAP_SYNC_CONTENT_FIELDS = [
  "kind",
  "title",
  "description",
  "rationale",
  "context",
  "priority",
  "value",
  "effort",
  "status",
  "triage",
  "tags",
  "depends_on",
  "deleted_at",
  "directive",
  "target_peer_ids",
  "inactive",
] as const;

export type RoadmapSyncContentField = (typeof ROADMAP_SYNC_CONTENT_FIELDS)[number];

/** The content snapshot stored as `sync_base` / `sync_remote` and merged three-way. */
export type RoadmapSyncContent = Pick<RoadmapItem, RoadmapSyncContentField>;

/**
 * One row served by /roadmap/sync/pull: the public item plus the two upstream
 * revision counters. Built by a pick-list, so `operator_id` can never ride along.
 */
export type RoadmapSyncRow = Omit<RoadmapItem, "operator_id" | "dispatch_state_tag"> & {
  rev: number;
  content_rev: number;
  /** Rank inside a named lot, whose `queue` is null; absent on every other card. */
  lot_rank?: number | null;
};

export interface RoadmapSyncPullRequest {
  replica_id: string;
  /** Exclusive lower bound on `rev`; 0 on first sync. */
  since_rev: number;
  /** Page size, capped at 500 server-side. */
  limit?: number;
  /** Asks for lot facts; ignored by an upstream that does not announce the same field. */
  lot_offline_protocol?: 1;
  /** Exclusive lower bound on the upstream's fact cursor; 0 or absent on first sync. */
  facts_since?: number;
  /** Same, on its conflict change cursor. */
  conflicts_since?: number;
  /** Same, on its tombstone cursor. */
  tombstones_since?: number;
  /** Same, on its lot state change cursor. */
  lot_states_since?: number;
  /** The `lot_states_high_water` of a reading's first page, sent back until it ends; absent to start one. */
  lot_states_high_water?: number;
  /** 1 from a replica that reads the lots in pages; without it the whole list comes on the last page of cards. */
  lot_pages?: 1;
  /** With `lot_pages`: the `lots_next` of the last page that listed lots, `[project_key, id]`; absent to start from the first lot. */
  lots_after?: [string, string];
  /** 1 from a replica that reads the queue revisions in pages, with `lot_offline_protocol`; without it they come whole on every page. */
  lot_revs_pages?: 1;
  /** With `lot_revs_pages`: the `lot_queue_revs_next` of the last page that listed revisions, `[project_key, lot_id]`; absent to start from the first. */
  lot_revs_after?: [string, string];
  /** With `lot_revs_pages`: the `lot_queue_revs_high_water` of a reading's first page, sent back until it ends; absent to start one. */
  lot_revs_high_water?: number;
}

/** Revision of a lot's coordination state on the upstream, 0 when never moved. */
export interface RoadmapLotUpstreamRev {
  project_key: string;
  lot_id: string;
  upstream_rev: number;
}

export interface RoadmapLotTombstone {
  project_key: string;
  lot_id: string;
  closed_at: string;
  final_queue_rev: number;
}

export interface RoadmapLotConflictSummary {
  conflict_id: string;
  project_key: string;
  revision: number;
  lot_ids: string[];
  card_ids: string[];
  reasons: string[];
  state: "open" | "merged" | "resolved";
  merged_into: string | null;
  resolution_id: string | null;
}

export interface RoadmapLotMutationBranch {
  replica_id: string;
  mutation_id: string;
  /** The canonical form of the mutation. */
  mutation: object;
}

export interface RoadmapLotFactBranch {
  fingerprint: string;
  /** The copy without any `operator_id`; null when the held fact was not servable. */
  fact: object | null;
}

/** One send of an execution; a card sent twice has two. */
export interface RoadmapLotEffectSend {
  card_id: string;
  operation_id: string;
  claimed: boolean;
  settled: boolean;
}

/** What the facts held tell of one execution as one broker declares it: no operator, run or instance digest. */
export interface RoadmapLotEffectExecution {
  lot_id: string;
  execution_ref: string;
  origin_broker_id: string;
  /** The replica that relayed the first fact held of it; null for one pulled or written here. */
  relayed_by: string | null;
  /** Its controlling peer, known for an execution of the serving broker alone. */
  controller: string | null;
  /** As last observed: another broker's execution said running may have ended there. */
  state: LotExecutionState;
  interrupt_reason: LotInterruptionReason | null;
  sends_total: number;
  sends: RoadmapLotEffectSend[];
  /** `received_at` is when the serving broker stored it, null for a fact stored without a date. */
  last_fact: { kind: LotFact["kind"]; seq: number; received_at: string | null };
}

/** The executions of the lots of a conflict, both lists cut and their totals counted before. */
export interface RoadmapLotConflictEffects {
  /** The serving broker's number of the latest fact held of these lots, 0 without one. */
  facts_seq: number;
  /** Facts and waiting rows of these lots that the entries leave out, wholly or in part. */
  unreadable: number;
  executions_total: number;
  executions: RoadmapLotEffectExecution[];
}

/** The bound the facts held of the lots of a conflict pass, past which none of their executions is told. */
export type RoadmapLotEffectsOmission = "facts_over_limit" | "facts_over_bytes";

/** Where the serving broker holds a card a conflict cites and no current snapshot of its lots holds. */
export interface RoadmapLotCardPlace {
  card_id: string;
  /** Null for a card in no lot. */
  lot_id: string | null;
  queue: number | null;
  terminal: boolean;
}

/** Why the default queue is not served beside the mutation that touches it. */
export type RoadmapLotDefaultQueueOmission = "queue_over_limit";

/** The default queue of the serving broker at `rev`: one wave per rank, closed cards left out. */
export interface RoadmapLotDefaultQueue {
  rev: number;
  waves: string[][];
}

export interface RoadmapLotConflictDetail extends RoadmapLotConflictSummary {
  /** Absent from a broker that does not serve it; a cited card it holds no row of is left out. */
  card_places?: RoadmapLotCardPlace[];
  /** Served when a mutation of the conflict touches the default queue; `rev` is `default_queue_rev`. */
  default_queue?: RoadmapLotDefaultQueue;
  /** In place of `default_queue`, past the cards a queue delta may name. */
  default_queue_omitted?: RoadmapLotDefaultQueueOmission;
  /** Absent beside `effects_omitted`, and from an answer relayed for a broker that does not serve it. */
  effects?: RoadmapLotConflictEffects;
  effects_omitted?: RoadmapLotEffectsOmission;
  /**
   * Served by a replica alone and numbered by its store: what the facts it wrote, not yet acknowledged as shared,
   * tell. Read after the upstream's answer, both best effort: a fact may for a time be in neither, or in both.
   */
  own_effects?: RoadmapLotConflictEffects;
  /** In place of `own_effects`, past the bounds of `effects`. */
  own_effects_omitted?: RoadmapLotEffectsOmission;
  bases: { lot_id: string; base: LotBase | null }[];
  branches: (RoadmapLotMutationBranch | RoadmapLotFactBranch)[];
  /** How many stored bases and branches are left out because their grammar refuses them. */
  unreadable: number;
  /**
   * Where each lot of the conflict stands now, a purged or never held one included: `upstream_rev` is what a
   * resolution sends back as `expected_upstream_rev`.
   */
  current: (RoadmapLotMutationState & { purged: { closed_at: string } | null })[];
  default_queue_rev: number;
}

export interface RoadmapSyncPullResponse {
  items: RoadmapSyncRow[];
  /** Greatest `rev` returned, or `since_rev` when the page is empty. */
  next_rev: number;
  /**
   * Queue revision of every project that has one: the base a queue delta names
   * as `expected_queue_rev`. Absent from an upstream that predates the delta.
   */
  queue_revs?: Record<string, number>;
  /** 2 from an upstream that takes the multi-lot queue delta; absent from one that predates it. */
  lot_protocol?: 2;
  /**
   * Revision of every lot's queue, default included, by project then lot id. Whole beside `queue_revs`, which an
   * upstream that does not page the revisions always sends; else a slice of at most 500 entries after
   * `lot_revs_after`, by project then lot id, served to a request that sent `lot_revs_pages` and then sent no
   * `queue_revs`. The first slice of an upstream with no state lists none and names no `lot_queue_revs_next`. Only a
   * page whose cards are the last carries it, and a continuation that lists none carries neither field.
   */
  lot_queue_revs?: Record<string, Record<string, number>>;
  /** With a paged `lot_queue_revs`: the key of the last entry listed. */
  lot_queue_revs_next?: [string, string];
  /** The change number a reading of paged revisions stops at: a state made past it comes in the next reading. */
  lot_queue_revs_high_water?: number;
  /**
   * Lots of every project, closed ones included, to be read only. Whole beside no `lots_next`; else 1 to 500
   * after `lots_after`, by project then id, to a request that sent `lot_pages`. Only a page whose cards are the
   * last carries it, and a continuation that lists none carries neither field.
   */
  lots?: RoadmapLot[];
  /** With a paged `lots`: the key of the last lot listed. */
  lots_next?: [string, string];
  /** 1 from an upstream that receives lot facts; absent otherwise. */
  lot_offline_protocol?: 1;
  /** Present with `facts_next` when the request asked for facts, 500 at most per page. */
  facts?: LotFact[];
  facts_next?: number;
  /** The fields below come with the facts, to a request that asked for them. */
  broker_id?: string;
  /** Named lots changed after `lot_states_since` and not past the high-water mark, oldest change first, 500 at most. */
  lot_states?: RoadmapLotUpstreamRev[];
  lot_states_next?: number;
  /** The change number this reading stops at: a lot moved past it comes in the next one. */
  lot_states_high_water?: number;
  /** Conflicts changed after `conflicts_since`, without bases or branches: 64 at most, cut at 4 MiB of lists. */
  lot_conflicts?: RoadmapLotConflictSummary[];
  conflicts_next?: number;
  /** Lots purged after `tombstones_since`, 500 at most. */
  tombstones?: RoadmapLotTombstone[];
  tombstones_next?: number;
  /** True when every page of this answer is the last one: only then are bases and ranks adopted. */
  snapshot_complete?: boolean;
  /**
   * The latest change number of any lot state, on a complete page. Past
   * `lot_states_high_water`, the reading describes no single state of the lots
   * and no base is taken from it.
   */
  lot_states_latest?: number;
}

/** A batch of public observations, sent to /roadmap/sync/push in place of a card. */
export interface RoadmapSyncFactsRequest {
  replica_id: string;
  facts: LotFact[];
  /** The broker the replica means: another one refuses the batch and says who it is. */
  expected_broker_id?: string;
}

export interface RoadmapSyncFactsResponse {
  /** Fact ids stored by this batch. */
  accepted: string[];
  /** Fact ids already held with the same content. */
  replayed: string[];
  /** Fact ids held with another content: the held copy stands and the conflict keeps both. */
  diverged: { fact_id: string; conflict_id: string }[];
  /** This broker, answered to a request that named the broker it meant. */
  broker_id?: string;
}

/**
 * Body code of a refused batch, answered 400, or 409 for a bound the batch would pass and for another broker,
 * with `fact_index` when one fact is at fault. A `lot_fact_origin` over an execution held under another origin
 * also names it as `held_origin`.
 */
export type RoadmapSyncFactsRefusalCode =
  | "lot_offline_unsupported"
  | "lot_fact_invalid"
  | "lot_fact_origin"
  | "lot_conflict_full"
  | "lot_frontier_too_wide"
  | "lot_executions_full"
  | "lot_broker_mismatch";

/**
 * What a replica pushes: content plus the attribution/timestamp columns that
 * ride along, plus `queue` itself -- deliberately OUTSIDE `RoadmapSyncContent`
 * (a rank change must never version the content), so it is named here rather
 * than picked up by the spread. Optional, not just nullable: a replica older
 * than this contract omits the key entirely, and that MUST NOT be read as
 * "clear the rank" -- the upstream SET only touches the column when the key
 * is present.
 * `content_updated_at` follows the same rule: absent from an older replica,
 * where it means "unknown", never "clear the date".
 */
export type RoadmapSyncPushItem = RoadmapSyncContent &
  Pick<RoadmapItem, "id" | "project_key" | "created_by" | "updated_by" | "created_at" | "updated_at"> & {
    queue?: number | null;
    content_updated_at?: string | null;
  };

/** The structure of a card's lot as the replica held it at the gesture that changed the card's work. */
export interface RoadmapSyncLotBase {
  lot_id: string;
  base: LotBase | null;
}

export interface RoadmapSyncPushRequest extends RoadmapSyncTarget {
  replica_id: string;
  item: RoadmapSyncPushItem;
  /** Upstream `content_rev` the replica's copy derives from; null for a card the upstream has never seen. */
  expected_content_rev: number | null;
  /** Required by a principal with offline lots for a change of work on a card of a named lot. */
  lot_base?: RoadmapSyncLotBase;
}

export interface RoadmapSyncPushResponse {
  /**
   * The upstream row as the replica may see it -- same pick-list projection as
   * /roadmap/sync/pull, so an accepted push cannot hand back the
   * `locked_by_token` of whoever holds the card upstream.
   */
  item: RoadmapSyncRow;
  rev: number;
  content_rev: number;
  /** After an accepted change of work on a card of a named lot: that lot as the upstream holds it now. */
  lot_base?: RoadmapSyncLotBase;
}

/**
 * 409 body of /roadmap/sync/push. `reason`: 'content' when the upstream
 * content_rev moved past the replica's base, 'locked_upstream' when the card is
 * work-locked upstream by a holder this replica does not relay (the push is
 * refused whatever the revisions, exactly as a direct upsert would be), 'missing'
 * when the replica derives from a row the upstream no longer has (`item` null).
 */
export interface RoadmapSyncPushConflict {
  error: "conflict";
  /** 'coordination': a change of work on a card of a named lot names a lot structure other than the upstream's, or none. */
  reason: "content" | "locked_upstream" | "missing" | "coordination";
  item: RoadmapSyncRow | null;
  /** This broker, answered to a request that named the broker it meant. */
  broker_id?: string;
}

/**
 * One queue mutation of a project, in relative operations (see
 * shared/roadmap-queue-delta.ts). The unit of atomicity AND of idempotence:
 * `(replica_id, project_key, mutation_id)` names it, and the receipt keeps the
 * hash of its payload. A rank operation depends on `expected_queue_rev` alone,
 * never on the content revision of the cards it moves.
 */
export interface RoadmapQueueDeltaRequest extends RoadmapSyncTarget {
  replica_id: string;
  project_key: string;
  mutation_id: string;
  expected_queue_rev: number;
  ops: QueueDeltaOp[];
}

/**
 * A replica with offline lots names the upstream it means. Another broker refuses with 409
 * `lot_broker_mismatch`, and every answer to a request naming one carries the answering `broker_id`.
 */
export interface RoadmapSyncTarget {
  expected_broker_id?: string;
}

export interface RoadmapQueueDeltaResponse {
  mutation_id: string;
  payload_hash: string;
  /** Queue revision of the project once this mutation is committed. */
  queue_rev: number;
  /** True when the receipt of an earlier identical request was returned and nothing was applied. */
  replayed: boolean;
  /** Cards whose rank changed, as /roadmap/sync/pull serves them. */
  items: RoadmapSyncRow[];
}

/**
 * 409 body of /roadmap/sync/queue-delta. 'queue_rev': the project's queue moved
 * past `expected_queue_rev`; 'locked_upstream': a card the delta moves is
 * work-locked by a holder this replica does not relay (`item_id`);
 * 'mutation_reused': the mutation id is already receipted with another payload.
 */
export interface RoadmapQueueDeltaConflict {
  error: "conflict";
  reason: "queue_rev" | "locked_upstream" | "mutation_reused";
  queue_rev: number;
  item_id?: string;
}

/**
 * The queue mutation across several lots, on the same route: `version` tells the
 * two envelopes apart. `lots` lists exactly the lots the operations touch.
 */
export interface RoadmapLotQueueDeltaRequest extends RoadmapSyncTarget {
  replica_id: string;
  project_key: string;
  mutation_id: string;
  version: 2;
  lots: LotQueueRev[];
  ops: LotQueueDeltaOp[];
}

export interface RoadmapLotQueueDeltaResponse {
  mutation_id: string;
  payload_hash: string;
  /** Revision of each listed lot once this mutation is committed. */
  lot_revs: Record<string, number>;
  replayed: boolean;
  /** Cards whose lot or rank changed, as /roadmap/sync/pull serves them. */
  items: RoadmapSyncRow[];
}

/** 409 body of a v2 envelope; `lot_revs` holds the current revision of each listed lot. */
export interface RoadmapLotQueueDeltaConflict {
  error: "conflict";
  reason: RoadmapQueueDeltaConflict["reason"] | "lot_mismatch" | "lot_closed";
  lot_revs: Record<string, number>;
  lot_id?: string;
  item_id?: string;
}

/**
 * A mutation written over bases its author froze, on the same route. `lots` holds
 * one entry per named lot touched, plus `{ lot_id: "default", expected_queue_rev? }`
 * when the default queue is touched.
 */
export interface RoadmapLotMutationRequest extends RoadmapSyncTarget {
  replica_id: string;
  project_key: string;
  mutation_id: string;
  version: 3;
  lots: (LotDeltaEntry | { lot_id: string; expected_queue_rev?: number })[];
  meta: LotDeltaMeta[];
  ops: LotQueueDeltaOp[];
}

export type RoadmapLotMutationReason = LotConflictReason | "fact_provenance";

/** One named lot as the upstream holds it once the mutation is settled; `snapshot` is null for a lot it has not. */
export interface RoadmapLotMutationState {
  lot_id: string;
  /** Coordination revision of the lot. */
  upstream_rev: number;
  queue_rev: number;
  snapshot: LotSnapshot | null;
}

/** The receipt of a version 3 envelope, stored whole and returned again to its retry. */
export interface RoadmapLotMutationResponse {
  mutation_id: string;
  payload_hash: string;
  /** `merged`: the accepted lots differ from the proposal. `conflict`: nothing was written. */
  outcome: "applied" | "merged" | "conflict";
  conflict_id?: string;
  /** Why this mutation joined or opened the conflict; empty when it only touched a lot already in one. */
  reasons?: RoadmapLotMutationReason[];
  lots: RoadmapLotMutationState[];
  /** Revision of the default queue, when the mutation touched it. */
  default_queue_rev?: number;
  /** Cards whose lot or rank changed, as /roadmap/sync/pull serves them. */
  items: RoadmapSyncRow[];
  replayed: boolean;
}

/** Body code of a refused version 3 envelope, which leaves no receipt. */
export type RoadmapLotMutationRefusalCode =
  | "lot_delta_invalid"
  | "lot_delta_too_large"
  | "lot_directive"
  | "lot_unknown_card"
  | "lot_conflict_full"
  | "lot_conflict_too_wide";

/** A queue mutation the upstream refused: its cards were restored to the upstream's places and the entry is gone. */
export interface RoadmapQueueOutboxRefusal {
  project_key: string;
  mutation_id: string;
  reason: RoadmapLotQueueDeltaConflict["reason"] | "invalid" | "not_found" | "forbidden";
  /** HTTP status of the refusal. */
  status: number;
  message: string;
  /** The card the upstream named, when it did. */
  item_id?: string;
  /** Set when the upstream refused a directive in a named lot; no other upstream code is kept. */
  code?: "lot_directive";
  /** ISO timestamp. */
  at: string;
}

/**
 * Why a replica holds a journaled mutation back for good: the upstream refuses it as written or answers it
 * with a receipt that cannot be read, it passes a bound, or an acknowledgement left it impossible to
 * replay. It is never sent again.
 */
export type RoadmapQueueBlockCode =
  | Exclude<RoadmapLotMutationRefusalCode, "lot_conflict_full">
  | "mutation_reused"
  | "receipt_unreadable"
  | "replay_failed";

/** What a replica with offline lots shows of their sharing with its upstream. */
export interface RoadmapLotOfflineStatus {
  /** 'unsupported' until the upstream the lots are read from announces offline lots, and while it does not. */
  sharing: "supported" | "unsupported";
  blocked: { project_key: string; mutation_id: string; lot_ids: string[]; code: RoadmapQueueBlockCode }[];
  conflicts: { project_key: string; lot_id: string; conflict_id: string }[];
  /** The resolutions recorded here that the upstream has yet to settle, or refused for good. */
  resolutions: RoadmapLotPendingResolution[];
  /**
   * The lots of the requested project the journal writes to, by lot, cut past a bound. Absent when the request
   * names no valid project, and from a broker that does not tell them.
   */
  unshared?: RoadmapLotUnshared[];
  /** Beside `unshared`: the lots it counts, listed or not. */
  unshared_total?: number;
  /** Beside `unshared`, when it lists fewer lots than `unshared_total`. */
  unshared_truncated?: true;
  /** Beside `unshared`: journal entries of the project whose lots cannot be read, in no line; absent while none. */
  unshared_unreadable?: number;
}

export interface RoadmapSyncStatusRequest {
  /** The project whose unshared lots are asked for. */
  project_key?: string;
}

/**
 * The journal entries one lot has yet to share: those still to send and those never sent again. Gestures are
 * merged into the entry not sent yet, and an entry writing to several lots counts in each.
 */
export interface RoadmapLotUnshared {
  project_key: string;
  lot_id: string;
  waiting: number;
  blocked: number;
}

export interface RoadmapLotPendingResolution {
  project_key: string;
  conflict_id: string;
  resolution_id: string;
  state: "pending" | "refused";
  /** The upstream's refusal; null while pending. */
  code: RoadmapLotResolutionRefusalCode | null;
}

export type RoadmapSyncLockAction = "claim" | "release";

export interface RoadmapSyncLockRequest extends RoadmapSyncTarget {
  replica_id: string;
  id: string;
  action: RoadmapSyncLockAction;
  owner: { peer_id: string; group_id: string | null };
}

export interface RoadmapSyncLockClaimResponse {
  /** 'global' on 200, 'contested' on 409. */
  scope: "global" | "contested";
  item: RoadmapSyncRow;
}

/**
 * 409 body of a /roadmap/sync/lock claim on a card the operator set aside
 * upstream. Same status as a contested claim and a different shape on purpose:
 * `scope` is absent, so a replica reading `error` -- or the missing scope --
 * never records a lock conflict where there is no other holder. The card is
 * simply not claimable until `inactive` is cleared.
 */
export interface RoadmapSyncLockInactiveResponse {
  error: "inactive";
  item: RoadmapSyncRow;
}

export interface RoadmapSyncLockReleaseResponse {
  released: boolean;
  item: RoadmapSyncRow | null;
}

export type RoadmapSyncMode = "local" | "upstream" | "replica";

/**
 * Why a replica pass reports offline, instead of collapsing every cause into
 * one opaque `last_error` string. 'transport' also covers a 5xx or anything
 * unclassified (no specific remedy, just retry); 'stale_upstream' is a 404 on
 * a sync route (upstream predates replication); 'refused' is a 403 -- kept as
 * one value since its three server-side causes (serve_replicas off, no
 * broker_token, or the peer is itself a replica) share the same remedy
 * category (an upstream config change) and the upstream's own log names
 * which one fired.
 */
export type RoadmapSyncOfflineReason = "transport" | "stale_upstream" | "refused";

/**
 * Where an execution claimed under two origins was seen. A 'push-refused' lot takes sends, a 'pull' or
 * 'startup' lot takes no new work. A replica whose push was refused keeps the lot's facts back under any of them.
 */
export type RoadmapLotQuarantineSource = "pull" | "push-refused" | "startup";

export interface RoadmapLotQuarantineStatus {
  /** Every quarantined lot not closed, of which `lots` names the first ones. */
  total: number;
  lots: { project_key: string; lot_id: string; source: RoadmapLotQuarantineSource }[];
}

export interface RoadmapSyncStatus {
  mode: RoadmapSyncMode;
  /** Offline lots only, on both sides; absent while no lot still open is quarantined. */
  lot_quarantine?: RoadmapLotQuarantineStatus;
  /** Upstream receiving offline lots only: conflicts open in every project, and refusals since it started. */
  lot_conflicts?: { open_shape: number; open_fact: number; refused: number };
  /** Waiting claims and settlements no fact could be written for; absent while there is none. */
  lot_blocked_facts?: number;
  /** Stored facts that cannot be served, which stop every reading of the facts before them; absent while there is none. */
  lot_unreadable_facts?: number;
  /** Set only when mode === 'replica'. */
  upstream_url?: string;
  online?: boolean;
  /** ISO timestamp of the last online/offline transition. */
  since?: string;
  /** Set only when mode === 'replica' && online === false. */
  offline_reason?: RoadmapSyncOfflineReason | null;
  last_error?: string | null;
  last_sync_at?: string | null;
  cursor?: number;
  /** Cards in sync_state 'conflict', every project. */
  conflicts?: number;
  /** Cards dirty and clean, i.e. waiting to be pushed. */
  pending_push?: number;
  /**
   * Cards whose last push the upstream refused with a 4xx other than 409
   * (a validation error, never a network failure): retried every pass, never
   * a reason to report the upstream offline. `last_error` names the latest.
   */
  refused?: number;
  /** Lock claims/releases the upstream refused with a 4xx other than a contested 409, published with the same pass snapshot. */
  refused_locks?: number;
  /**
   * Local dispatch-queue positions overwritten by the upstream order since this
   * broker started (the queue rides with each push, but every pulled row other
   * than the exact echo of an acknowledged push takes the rank back). Cumulative
   * and monotonic so a poller can toast the delta.
   */
  queue_replaced?: number;
  /**
   * Pulled rows skipped because they name another project than the card held
   * under their id here, or carry no valid card id. Cumulative since this
   * broker started.
   */
  pull_foreign_project?: number;
  /**
   * Queue mutations waiting for the upstream, the latest it refused since this
   * broker started (most recent last, at most 20), and the last failure to
   * deliver one (transport, 5xx, retry-later, route refused), null once a send
   * went through.
   */
  queue_outbox?: { pending: number; refused: RoadmapQueueOutboxRefusal[]; last_failure: string | null };
  /** Replica with offline lots only. */
  lot_offline?: RoadmapLotOfflineStatus;
  locks?: { local: number; global: number; contested: number; remote: number };
  /** Replica only; absent on an upstream/local broker. */
  federation?: FederationStatus;
}

export interface RoadmapSyncConflict {
  /**
   * The replica's own copy, projected through the SAME pick-list as the
   * upstream side: `locked_by_token` and `operator_id` cross no boundary,
   * the operator's dialog included. Carries `rev`/`content_rev` as a
   * consequence of that shared projection; the arbitration reads neither.
   */
  local: RoadmapSyncRow;
  remote: RoadmapSyncRow;
  /** Content the two sides diverged from; null when the card had never been synced. */
  base: RoadmapSyncContent | null;
}

export interface RoadmapSyncConflictsRequest {
  project_key: string;
  /** Asks an upstream receiving offline lots for its lot conflicts. */
  lot_offline_protocol?: 1;
  /** One lot conflict in detail. */
  conflict_id?: string;
  /** Exclusive lower bound on the change cursor of the open conflicts listed; 0 or absent for the first page. */
  conflicts_since?: number;
  /** Asks for the heads of the open conflicts alone; takes neither `conflict_id` nor `conflicts_since`. */
  lot_conflict_heads?: boolean;
}

export interface RoadmapSyncConflictsResponse {
  /** Card conflicts of a replica; empty from an upstream. */
  items: RoadmapSyncConflict[];
  broker_id?: string;
  /** A page of open conflicts in summary, or the one `conflict_id` named, in detail. */
  lot_conflicts?: (RoadmapLotConflictSummary | RoadmapLotConflictDetail)[];
  /** The open conflicts of the project by id, when heads were asked for. */
  lot_conflict_heads?: Pick<RoadmapLotConflictSummary, "conflict_id" | "revision">[];
  /** With a page of summaries: where the next one starts. */
  conflicts_next?: number;
  /** With a page of summaries, whether it is the last; with heads, whether no open conflict is left out. */
  complete?: boolean;
  /** A replica alone: `pulled` for what its pulls stored, `upstream` for a detail just read from it. */
  lot_conflicts_source?: "pulled" | "upstream";
}

export type RoadmapSyncResolution = "remote" | "local" | "merge_reopen";

export interface RoadmapSyncResolveRequest {
  id: string;
  choice: RoadmapSyncResolution;
  /** Author of the resolution: 'deck', signed like every Deck roadmap write. */
  by: string;
  instance_token?: string;
}

export interface RoadmapSyncResolveResponse {
  item: RoadmapItem;
}

/** Body code of a card resolution a replica with offline lots refuses while its upstream rows may be another broker's. */
export type RoadmapSyncResolveRefusalCode = "lot_upstream_foreign";

/**
 * The operator's resolution of a lot conflict: settled at once by an upstream receiving offline lots,
 * recorded for it by a replica with offline lots.
 */
export interface RoadmapSyncLotResolveRequest {
  target: "lot_conflict";
  /** Signed with the rest of the body: a proof made for another route or broker settles nothing. */
  route: "/roadmap/sync/resolve";
  broker_id: string;
  project_key: string;
  conflict_id: string;
  /** Revision of the conflict the operator read. */
  revision: number;
  /** Names this decision: its retry, signed again, reads the stored answer back. */
  resolution_id: string;
  /** `{ lots, restore?, meta, ops }`, judged by `validateResolution`. */
  resolution: unknown;
  by: "deck";
}

/** What a resolution decides, whichever door brings it. */
export type RoadmapLotResolutionDecision = Pick<
  RoadmapSyncLotResolveRequest,
  "project_key" | "conflict_id" | "revision" | "resolution_id" | "resolution"
>;

/**
 * A resolution the operator of a replica took, relayed by that replica: it is
 * attributed to the replica and proves no operator here.
 */
export interface RoadmapSyncLotRelayRequest extends RoadmapSyncTarget {
  replica_id: string;
  lot_resolution: RoadmapLotResolutionDecision;
}

/** A replica's answer to a decision it recorded: nothing of it is applied until the upstream settles it. */
export interface RoadmapSyncLotPendingResponse {
  resolution_id: string;
  conflict_id: string;
  outcome: "pending";
  /** True when the same decision already waited. */
  replayed: boolean;
}

export interface RoadmapSyncLotResolveResponse {
  resolution_id: string;
  conflict_id: string;
  outcome: "resolved";
  /** Every lot of the conflict and every lot the decision created, as now held. */
  lots: RoadmapLotMutationState[];
  /** Revision of the default queue, when a card passed through it. */
  default_queue_rev?: number;
  /** Cards whose lot or rank changed, as /roadmap/sync/pull serves them. */
  items: RoadmapSyncRow[];
  replayed: boolean;
}

/** Body code of a refused lot resolution, which writes nothing of the decision. */
export type RoadmapLotResolutionRefusalCode =
  | "lot_offline_unsupported"
  | "lot_resolution_unproven"
  | "lot_resolution_misbound"
  | "lot_resolution_too_large"
  | "lot_resolution_misrouted"
  | "lot_resolution_invalid"
  | "lot_resolution_reused"
  | "lot_resolution_pending"
  | "lot_resolution_stale"
  | "lot_resolution_blocked"
  | "lot_directive"
  | "lot_conflict_unknown"
  | "lot_conflict_merged"
  | "lot_conflict_stale"
  | "lot_conflict_too_wide";

// --- Peer federation: a replica relays its peers ---

/** A local peer as the replica presents it upstream. Pick-list: no token, no PID. */
export interface FederationRelayPeer {
  /** sha256(instance_token) hex, 32 chars: the peer's reference upstream, never its token. */
  relay_ref: string;
  peer_id: PeerId;
  group_id: GroupId;
  host: string;
  cwd: string;
  git_root: string | null;
  project_key: string | null;
  summary: string;
  role: string | null;
  last_activity_at: string | null;
  telemetry?: PeerTelemetrySnapshot;
}

/** A remote peer as the upstream hands it to a replica. Pick-list. */
export interface FederatedPeer {
  peer_id: PeerId;
  group_id: GroupId;
  host: string;
  cwd: string;
  git_root: string | null;
  project_key: string | null;
  summary: string;
  role: string | null;
  status: PeerStatus;
  last_seen: string;
  last_activity_at: string | null;
  /** 'upstream' for a native upstream peer, else the 8-char label of the relaying replica. */
  via: string;
  telemetry?: PeerTelemetrySnapshot;
}

/** An undelivered upstream message addressed to one of the replica's relayed peers. */
export interface FederatedMessage {
  /** The upstream messages.id: acked back by the replica, deduplicated locally. */
  id: number;
  /** relay_ref of the local recipient. */
  to_ref: string;
  from_peer_id: string;
  from_summary: string;
  from_host: string;
  from_cwd: string;
  group_id: GroupId;
  text: string;
  sent_at: string;
  from_context_pct?: number;
  from_context_observed_at?: number;
}

export interface FederationSyncRequest {
  replica_id: string;
  groups: { group_id: GroupId; group_secret_hash: string | null }[];
  peers: FederationRelayPeer[];
  /** Upstream message ids inserted locally by the previous pass. */
  ack: number[];
}

export interface FederationSyncResponse {
  /**
   * The answering broker's persistent identity, minted once per database.
   * The replica dedupes inbound messages by `<upstream_id>:<id>`: a bare
   * numeric id would collide with a different message after an upstream
   * database reset.
   */
  upstream_id: string;
  /** The upstream-visible name of every relayed peer (suffixed on collision). */
  assigned: { relay_ref: string; peer_id: PeerId }[];
  peers: FederatedPeer[];
  messages: FederatedMessage[];
  refused_groups: { group_id: GroupId; reason: string }[];
}

export interface FederationSendRequest {
  replica_id: string;
  from_ref: string;
  to_peer_id: PeerId;
  text: string;
  from_context_pct?: number;
  from_context_observed_at?: number;
}

/** Broker-wide federation counters, published with the replication snapshot. */
export interface FederationStatus {
  /** false when the upstream answered 404 on the federation routes (older version). */
  active: boolean;
  /** Local peers currently relayed upstream. */
  relayed: number;
  /** Remote peers currently mirrored and active. */
  remote: number;
  /** Outbound messages waiting in the grace queue. */
  queued: number;
  refused_groups: number;
  last_error: string | null;
}

/**
 * The column list /roadmap/import writes, as data rather than a hand-written
 * SQL string: INSERT OR REPLACE deletes the row first, so any roadmap_items
 * column missing from this list is silently reset to its table DEFAULT on
 * import.
 * Statement text and bound values are generated from this array so they cannot
 * drift positionally, and it is compared directly against the live schema so a
 * forgotten column fails closed.
 * Deliberately not derived from the SQL by regex: a regex that silently returns
 * a subset would make that comparison pass exactly when it should fail.
 */
export const ROADMAP_IMPORT_COLUMNS = [
  "id",
  "project_key",
  "kind",
  "title",
  "description",
  "rationale",
  "context",
  "priority",
  "value",
  "effort",
  "status",
  "triage",
  "tags",
  "depends_on",
  "created_by",
  "updated_by",
  "created_at",
  "updated_at",
  "deleted_at",
  "queue",
  "lot_id",
  "directive",
  "target_peer_ids",
  "locked",
  "locked_by",
  "locked_at",
  "locked_group",
  "locked_by_token",
  "operator_id",
  "inactive",
  "lock_parked_at",
  "lock_parked_by",
  "rev",
  "content_rev",
  "sync_base_rev",
  "sync_base",
  "sync_dirty",
  "sync_state",
  "sync_remote",
  "lock_scope",
  "lock_relay",
  "lock_relay_seen",
  "lock_contested_by",
  "lock_release_owner",
  "content_updated_at",
] as const;

export type RoadmapImportColumn = (typeof ROADMAP_IMPORT_COLUMNS)[number];

/**
 * Compare the LIVE schema of roadmap_items against ROADMAP_IMPORT_COLUMNS.
 *
 * `missing` is the answer that matters: a column the table has and the import
 * does not write, i.e. a column every import silently resets. `extra` catches
 * the mirror mistake (a column removed from the table but still written, which
 * would make the statement throw at runtime).
 *
 * Pure and exported so it can be falsified on synthetic input: the integration
 * halves of this check agree by construction whenever both sides are correct,
 * so the only way to prove the comparison can NAME a defect is to hand it one.
 */
export function findUncoveredRoadmapColumns(
  schemaColumns: readonly string[],
  listedColumns: readonly string[]
): { missing: string[]; extra: string[] } {
  const listed = new Set(listedColumns);
  const schema = new Set(schemaColumns);
  return {
    missing: schemaColumns.filter((c) => !listed.has(c)),
    extra: listedColumns.filter((c) => !schema.has(c)),
  };
}

/**
 * Every `landed` extractor reads off the RoadmapItem the broker actually
 * returned, never the caller's raw args -- the broker silently changes fields
 * (trims title, cleans tags/target_peer_ids, drops locked on roadmap_add), so
 * args only decide which fields were requested.
 * Three report shapes: "long" text fields report requested and landed character
 * counts, never content; "short" scalars report the landed value only; "list"
 * arrays report the landed item count only.
 * A Record total over the union, so a field added to
 * RoadmapItem/RoadmapUpsertRequest without a matching entry here is a compile
 * error, never a silently-omitted ack line.
 */
export type RoadmapUpsertAckField =
  | "title"
  | "description"
  | "rationale"
  | "context"
  | "kind"
  | "priority"
  | "value"
  | "effort"
  | "status"
  | "triage"
  | "directive"
  | "locked"
  | "release"
  | "queue"
  | "tags"
  | "depends_on"
  | "target_peer_ids";

export interface RoadmapUpsertAckFieldSpec {
  /**
   * "intent" is for a field with no stored counterpart on RoadmapItem: it
   * prints only when the caller actually requested it (=== true), never a
   * landed/requested comparison -- `locked`, `status` and the holder fields
   * already carry the real outcome.
   */
  category: "long" | "short" | "list" | "intent";
  /** Reads the LANDED value off the item the broker actually wrote. Unused for "intent". */
  landed: (item: RoadmapItem) => unknown;
}

export const ROADMAP_UPSERT_ACK_FIELDS: Record<RoadmapUpsertAckField, RoadmapUpsertAckFieldSpec> = {
  title: { category: "long", landed: (i) => i.title },
  description: { category: "long", landed: (i) => i.description },
  rationale: { category: "long", landed: (i) => i.rationale },
  context: { category: "long", landed: (i) => i.context },
  kind: { category: "short", landed: (i) => i.kind },
  priority: { category: "short", landed: (i) => i.priority },
  value: { category: "short", landed: (i) => i.value },
  effort: { category: "short", landed: (i) => i.effort },
  status: { category: "short", landed: (i) => i.status },
  triage: { category: "short", landed: (i) => i.triage },
  directive: { category: "short", landed: (i) => i.directive },
  locked: { category: "short", landed: (i) => i.locked },
  // `release` is an intention, not a stored column: `locked`/`status`/the
  // holder fields already carry the real outcome.
  release: { category: "intent", landed: () => undefined },
  queue: { category: "short", landed: (i) => i.queue },
  tags: { category: "list", landed: (i) => i.tags },
  depends_on: { category: "list", landed: (i) => i.depends_on },
  target_peer_ids: { category: "list", landed: (i) => i.target_peer_ids },
};

/**
 * Per-tool DOMAIN of the ack: exactly the fields THAT case block forwards to
 * the broker. Never a union of the two -- roadmap_add does not forward
 * `locked` (not in its inputSchema; creating an already-locked card has no
 * business meaning; and the broker would force it false outside in_progress
 * anyway), so it is excluded from its domain here, not merely left unreported
 * downstream. The asymmetry IS the fix for the `locked`-on-create defect.
 */
export const ROADMAP_ADD_ACK_FIELDS: readonly RoadmapUpsertAckField[] = [
  "title",
  "description",
  "rationale",
  "context",
  "kind",
  "priority",
  "value",
  "effort",
  "status",
  "triage",
  "directive",
  "tags",
  "depends_on",
  "target_peer_ids",
] as const;

export const ROADMAP_UPDATE_ACK_FIELDS: readonly RoadmapUpsertAckField[] = [
  ...ROADMAP_ADD_ACK_FIELDS,
  "locked",
  "release",
  "queue",
] as const;

/**
 * Compares a tool's live MCP inputSchema property names against its ack field
 * domain: missing is a schema field the domain forgot, extra is a stale domain
 * entry.
 * Call once per tool, never on a union of both tools' schemas -- the
 * roadmap_add/roadmap_update asymmetry is exactly what a unioned comparison
 * would hide.
 */
export function findUncoveredAckFields(
  schemaFields: readonly string[],
  domainFields: readonly string[]
): { missing: string[]; extra: string[] } {
  const domain = new Set(domainFields);
  const schema = new Set(schemaFields);
  return {
    missing: schemaFields.filter((f) => !domain.has(f)),
    extra: domainFields.filter((f) => !schema.has(f)),
  };
}

/** `created` reads created_at, `updated` reads content_updated_at (never updated_at). */
export type RoadmapDateField = "created" | "updated";

/**
 * Interval [since, before), at least one bound. A bound is an ISO date with
 * `Z` or an explicit offset, or a relative `Nh` / `Nd` / `Nw`. A card whose date
 * is unknown (NULL) matches no range.
 */
export type RoadmapDateFilter = { field: RoadmapDateField } & (
  | { since: string; before?: string }
  | { since?: string; before: string }
);

export interface RoadmapListRequest {
  project_key: string;
  kind?: RoadmapKind;
  status?: RoadmapStatus;
  priority?: RoadmapPriority;
  /** Keep only items whose tags include this value. */
  tag?: string;
  /** Include archived items (excluded by default). */
  include_archived?: boolean;
  /**
   * Card 15952e09. Plural counterparts of `kind`/`status`/`priority`/`tag`,
   * coexisting rather than replacing them: the broker takes the UNION of the
   * singular field (if set) and this array. An empty or absent array is no
   * constraint. Within one dimension the semantics are OR (any listed value
   * matches); across dimensions they are AND.
   */
  kinds?: RoadmapKind[];
  statuses?: RoadmapStatus[];
  priorities?: RoadmapPriority[];
  /** No singular counterpart -- roadmap_list never had one for effort/value. */
  efforts?: RoadmapLevel[];
  values?: RoadmapLevel[];
  /** Plural only, like efforts/values: a triage role never had a singular filter. */
  triages?: RoadmapTriage[];
  tags?: string[];
  /**
   * Free-text search over title+description+tags (and, when `q_deep` is
   * true, also rationale+context). FTS5-backed; blank/whitespace-only is
   * treated as "no search text", not an error and not a zero-result MATCH.
   */
  q?: string;
  /** Widen `q` to also search rationale+context. Ignored when `q` is absent. */
  q_deep?: boolean;
  /** Date range on one axis, applied on every search branch. Facets stay unfiltered. */
  date?: RoadmapDateFilter;
  /**
   * Also compute `RoadmapFacets` over the project's reference set (this
   * project's items after `include_archived` alone -- no other filter
   * applied). Not exposed on the `roadmap_list` MCP tool in v1.
   */
  with_facets?: boolean;
}

/** One value of a facet dimension and how many reference-set items carry it. */
export interface RoadmapFacetBucket {
  value: string;
  count: number;
}

/**
 * Flat (non drill-down) counts over the project's reference set: this
 * project's items after `include_archived` alone, nothing else. Fixed-enum
 * dimensions (kind/priority/effort/value/status/triage) always list every enum
 * value, zero-count buckets included; `tags` is dynamic and lists only tags
 * that occur at least once.
 */
export interface RoadmapFacets {
  kind: RoadmapFacetBucket[];
  priority: RoadmapFacetBucket[];
  effort: RoadmapFacetBucket[];
  value: RoadmapFacetBucket[];
  status: RoadmapFacetBucket[];
  /**
   * The only NULLABLE column of the six: a never-triaged card carries no role
   * and therefore lands in NO bucket. The five counts consequently sum to less
   * than `reference_total`, and the difference IS the untriaged population --
   * deliberately not a bucket of its own, because `/roadmap/list` refuses any
   * `triages` value outside the enum, so a selectable "untriaged" row would be
   * a control the broker answers with a 400.
   */
  triage: RoadmapFacetBucket[];
  tags: RoadmapFacetBucket[];
  /** Size of the reference set the counts above were computed over. */
  reference_total: number;
}

export interface RoadmapListResponse {
  items: RoadmapItem[];
  /** Present iff the request set `with_facets: true`. */
  facets?: RoadmapFacets;
}

export const ROADMAP_CHANGE_ORIGINS = ["idle_lock_sweep"] as const;

export type RoadmapChangeOrigin = (typeof ROADMAP_CHANGE_ORIGINS)[number];

/** Create (no id) or partially patch (id set) an item. Omitted fields keep. */
export interface RoadmapUpsertRequest {
  id?: string;
  /** Required on create; ignored on patch (an item never changes project). */
  project_key?: string;
  /** Author of the write: peer_id or 'deck'. */
  by: string;
  /**
   * Optional over the wire because two legitimate callers have no peer row and
   * no token -- cli.ts (already holds the broker token) and the Deck (writes as
   * 'deck').
   * It stops being optional the moment by names an existing peer: the broker
   * then demands the matching token and refuses otherwise. When present it
   * overrides by.
   */
  instance_token?: string;
  kind?: RoadmapKind;
  title?: string;
  description?: string;
  rationale?: string;
  context?: string;
  /** Compare-and-swap: the write is refused with a stale-save 409 if the card's content_rev moved. */
  expected_content_rev?: number;
  priority?: RoadmapPriority;
  value?: RoadmapLevel;
  effort?: RoadmapLevel;
  status?: RoadmapStatus;
  /** Triage role; explicit null clears it back to untriaged. */
  triage?: RoadmapTriage | null;
  tags?: string[];
  depends_on?: string[];
  /**
   * kind 'directive' (CT1): the command to inject. Required when kind is
   * 'directive'; rejected (must stay null) for every other kind.
   */
  directive?: RoadmapDirective | null;
  /** kind 'directive' (CT1): the peer_ids to target. */
  target_peer_ids?: string[];
  /** Queue position (C15): a positive integer to queue, null to unqueue. */
  queue?: number | null;
  /**
   * Explicit lock control (PLAN K2). true claims the lock for `by`; false
   * releases it. Usually implicit: moving to in_progress locks (non-'deck'
   * authors), leaving in_progress unlocks.
   */
  locked?: boolean;
  /**
   * Bypass the lock guard (PLAN K2): allows a status write on an item locked
   * by someone else. 'deck' never needs it (the operator always bypasses).
   */
  force?: boolean;
  /**
   * Release or reclaim a card locked by another peer in the caller's OWN
   * group, refused across groups. A release also only accepts a target
   * status of planned or in_progress -- it changes custody, never a card's
   * fate. Distinct from `force`, which overrides the true owner and is
   * restricted to the same group but keeps its full status reach.
   */
  release?: boolean;
  /**
   * Card c33a5968: set/clear the operator-only "inactive" flag. Requires
   * `author.operator_id` (resolved from `instance_token`, never trusted from
   * this field) -- refused 403 otherwise. See `RoadmapItem.inactive`.
   */
  inactive?: boolean;
  /**
   * Set only by the Deck's idle-lock watcher: the write is a machine lock
   * release and must not date the card's content. Honoured only on an
   * operator-signed write of the strict lock-release shape (status planned plus
   * lock fields), refused 400 with any other field.
   */
  change_origin?: RoadmapChangeOrigin;
  /**
   * Kory run and group a claim on a card of a lot under execution comes from.
   * Read only on an operator-signed write, where the signature covers them.
   */
  run_ref?: string;
  group_id?: string;
}

export interface RoadmapUpsertResponse {
  item: RoadmapItem;
  /**
   * Whether the caller's own proven instance_token holds this card's work-lock.
   * Computed by the broker for the caller alone: the token itself never leaves it.
   */
  held_by_you: boolean;
}

export interface RoadmapContextAppendRequest {
  id: string;
  by: string;
  instance_token?: string;
  text: string;
  supersedes?: string[];
}

export interface RoadmapContextAppendResponse {
  item: RoadmapItem;
}

export interface RoadmapContextDocumentUnit {
  id: string;
  source_target: string;
  raw: string;
  deported_at: string;
  position: number;
}

export interface RoadmapContextDocument {
  id: string;
  roadmap_item_id: string;
  project_key: string;
  created_by: string;
  created_at: string;
  units: RoadmapContextDocumentUnit[];
}

export const ROADMAP_CONTEXT_DOCUMENT_OUTPUT_MAX_CHARS = 65_536;
export const ROADMAP_CONTEXT_DOCUMENT_OMITTED_ID_MAX = 20;

export interface RoadmapContextDocumentOmissions {
  document_count: number;
  document_ids: string[];
}

export function formatRoadmapContextDocumentHeader(
  document: Pick<RoadmapContextDocument, "id" | "created_at" | "created_by">,
): string {
  return `context document ${document.id.slice(0, 8)} (created ${document.created_at} by ${document.created_by}):`;
}

export function formatRoadmapContextDocumentOmission(omitted: RoadmapContextDocumentOmissions): string {
  const ids = omitted.document_ids.slice(0, ROADMAP_CONTEXT_DOCUMENT_OMITTED_ID_MAX).map((id) => id.slice(0, 8));
  const more = omitted.document_count - ids.length;
  return `context documents omitted: ${omitted.document_count} document(s): ${[...ids, ...(more > 0 ? [`and ${more} more`] : [])].join(", ")}`;
}

export interface RoadmapContextDocumentGetRequest {
  id: string;
  project_key: string;
  document_id: string;
}

export interface RoadmapContextDocumentGetResponse {
  document: RoadmapContextDocument;
}

export interface RoadmapContextDocumentListRequest {
  id: string;
  project_key: string;
  include_documents?: boolean;
}

export interface RoadmapContextDocumentListResponse {
  document_count: number;
  documents?: RoadmapContextDocument[];
  omitted_document_count?: number;
  omitted_document_ids?: string[];
}

export interface RoadmapContextDocumentDeportRequest {
  id: string;
  project_key: string;
  by: string;
  instance_token?: string;
  targets: string[];
}

export interface RoadmapContextDocumentDeportResponse {
  item: RoadmapItem;
  document: RoadmapContextDocument;
}

/** Immutable document plus the separate cursor that replicas page on. */
export interface RoadmapContextDocumentSyncRow extends RoadmapContextDocument {
  sync_rev: number;
}

export interface RoadmapContextDocumentSyncPullRequest {
  replica_id: string;
  /** Exclusive lower bound on `sync_rev`; 0 on first sync. */
  since_rev: number;
  limit?: number;
}

export interface RoadmapContextDocumentSyncPullResponse {
  documents: RoadmapContextDocumentSyncRow[];
  next_rev: number;
}

export interface RoadmapContextDocumentSyncPushRequest {
  replica_id: string;
  document: RoadmapContextDocument;
}

export interface RoadmapContextDocumentSyncPushResponse {
  document: RoadmapContextDocumentSyncRow;
}

export interface RoadmapArchiveRequest {
  id: string;
  by: string;
  /** Proof of authorship -- see RoadmapUpsertRequest.instance_token. */
  instance_token?: string;
}

export interface RoadmapArchiveResponse {
  item: RoadmapItem;
}

/**
 * Card aaf4537d, lots 1+2: shared request shape for /roadmap/lock-park and
 * /roadmap/lock-release. Wire contract pinned by the desktop-side caller
 * (desktop/src/main/roadmap-service.ts's `roadmapLockPeers`, ahead of this
 * landing) -- do not rename a field here without checking that file. Both
 * routes are operator-gated (resolveRoadmapAuthor's `operator_id` required),
 * so `by`/`instance_token` follow the same proof discipline as every other
 * signed roadmap write.
 */
export interface RoadmapLockPeersRequest {
  project_key: string;
  by: string;
  /** Proof of authorship -- see RoadmapUpsertRequest.instance_token. */
  instance_token?: string;
  /** Never empty -- an empty array is refused (400), never treated as "every peer". */
  peer_ids: string[];
}

export type RoadmapLockParkRequest = RoadmapLockPeersRequest;
export type RoadmapLockReleaseRequest = RoadmapLockPeersRequest;

/**
 * A peer_id absent from BOTH arrays is a silent no-op: it held no
 * currently-locked card under `project_key`, the ordinary case for most
 * pause/hard-stop targets. `failed` is reserved for a genuine per-row write
 * exception, never for "nothing to do" -- the desktop caller surfaces a
 * non-empty `failed` as an operator-visible error string, so an over-
 * inclusive definition would spam the operator on every ordinary stop.
 */
export interface RoadmapLockParkResponse {
  parked: string[];
  failed: string[];
}

export interface RoadmapLockReleaseResponse {
  released: string[];
  failed: string[];
}

/**
 * Atomic rewrite of a project's dispatch queue (Workflow lane): `ids` becomes
 * the full queue in order (queue = 1..N); every other queued item of the
 * project is unqueued. Replaces N racy per-item upserts when the operator
 * inserts or reorders in the middle of the queue.
 */
export interface RoadmapReorderRequest {
  project_key: string;
  /** Author of the write: peer_id or 'deck'. */
  by: string;
  /** Proof of authorship -- see RoadmapUpsertRequest.instance_token. */
  instance_token?: string;
  /** The complete new queue, in dispatch order. Empty clears the queue. */
  ids: string[];
  /**
   * Required: grouping of `ids` into queue-tie "waves" -- items in the same
   * wave share one queue position (parallel, no forced order between them);
   * flat(waves) in order must equal `ids` exactly. Send `[]` alongside an
   * empty `ids` to clear the queue.
   */
  waves: string[][];
}

export interface RoadmapReorderResponse {
  /** The queued items after the rewrite, in queue order. */
  items: RoadmapItem[];
}

// --- Operator inbox (PLAN C12) ---

export interface OperatorInboxRequest {
  group_id: GroupId;
  group_secret_hash: string | null;
  /**
   * Courrier lot 1A (card 54b1c71a). Minted in-memory by the Deck process at
   * launch, never persisted -- absent means the LEGACY drain (delivered=0 +
   * markDelivered, byte-identical to pre-lot-1A behavior, for an old Deck
   * against a new broker or a bare send_message caller). Present means the
   * NON-DESTRUCTIVE cursor read: this session's own operator_inbox_sessions
   * row gates what it has already seen, so two Decks on the same group_id
   * each see everything and neither one consumes for the other.
   */
  session_id?: string;
  /**
   * Run-scoped read: the Deck run whose entries this read
   * addresses, with `auth` an operator-signed v1 proof over the whole body. The
   * run must have a live credential. Without them the read is the legacy one,
   * which never sees an entry stamped with a run.
   */
  run_ref?: string;
  auth?: ApprovalAuthProof;
}

export interface OperatorInboxMessage {
  id: number;
  from_peer_id: PeerId;
  text: string;
  sent_at: string;
  /**
   * Display only, never a key or a proof: the last 12 characters of the digest
   * of the author instance, so two instances sharing a peer_id snapshot can be
   * told apart. Absent on a legacy entry and on a broker notification.
   */
  author_instance_hint?: string;
}

export interface OperatorInboxResponse {
  messages: OperatorInboxMessage[];
  /** Run-scoped drain only: the run's registry rows (at most 500, newest message first). */
  entries?: InboxEntryStateView[];
}

// --- Operator inbox purge (Courrier lot 1C, card 1e81ee7b broker half) ---

export interface OperatorInboxPurgeRequest {
  group_id: GroupId;
  group_secret_hash: string | null;
  session_id: string;
  /**
   * 'session': this session's cursor jumps to the box's MAX(id), then rows
   * with id <= MIN(last_id) across the group's LIVE sessions are deleted --
   * bounded by the slowest other session, never eats another Deck's unread.
   * 'ids': immediate, global delete of the named ids (explicit human gesture
   * on a shared object), independent of any session cursor.
   */
  scope: "session" | "ids";
  ids?: number[];
  /** Run-scoped purge: same contract as OperatorInboxRequest.run_ref and auth. */
  run_ref?: string;
  auth?: ApprovalAuthProof;
}

export interface OperatorInboxPurgeResponse {
  deleted: number;
}

/**
 * Reply to ONE deposit of a run, keyed by (message_id, sent_at). `auth` is an
 * operator-signed v1 proof over the whole body for the reply door only.
 */
export interface OperatorInboxReplyRequest {
  group_id: GroupId;
  group_secret_hash: string | null;
  run_ref: string;
  message_id: number;
  sent_at: string;
  /** Minted once per reply by the caller; the same id retried is a replay, not a second reply. */
  reply_id: string;
  text: string;
  auth?: ApprovalAuthProof;
}

export interface InboxCloseRequest {
  inbox_operation: "close";
  entry_id: string;
  reason: string;
  auth?: ApprovalAuthProof;
  author?: { payload: Record<string, unknown>; auth: ApprovalAuthProof };
}

export interface InboxListRequest {
  inbox_operation: "list";
  /** Opaque, from the previous page's next_cursor. */
  cursor?: string;
  auth?: ApprovalAuthProof;
  author?: { payload: Record<string, unknown>; auth: ApprovalAuthProof };
}

// --- Broker API: groups and identity introspection ---

export interface GroupStatsRow {
  group_id: GroupId;
  active_peers: number;
}

export interface GroupStatsResponse {
  groups: GroupStatsRow[];
}

export interface WhoamiResponse {
  peer_id: PeerId;
  host: string;
  client_pid: number;
  cwd: string;
  git_root: string | null;
  project_key: string | null;
  group_name: string;
  summary: string;
  registered_at: string;
  ws_connected: boolean;
  role: string | null;
}

export interface ListGroupsEntry {
  name: string;
  active_peers: number;
}

export interface ListGroupsResponse {
  current: string;
  available: ListGroupsEntry[];
}

// --- WebSocket frames (loopback ws://127.0.0.1:<port>/ws) ---

export interface WsMessageFrame {
  type: "message";
  id: number;
  from_peer_id: PeerId;
  from_summary: string;
  from_host: string;
  from_cwd: string;
  text: string;
  sent_at: string;
  from_context_pct?: number;
  from_context_observed_at?: number;
}

export interface ContextResumeFrame {
  type: "context_resume";
  deposit_id: string;
  attempt_id: string;
  deposited_at: string;
  head_at_deposit: string | null;
  branch: string | null;
  git_root: string | null;
  text: string;
}

export type WsFrame = WsMessageFrame | ContextResumeFrame;

// --- Graph drafts (agent-escalated questions opened in the Deck's graph view) ---
// An agent (invited by the operator) prepares a graph-chat prompt draft; the
// broker parks it durably here (roadmap_items spirit: no FK, no destructive
// drain) until the operator opens it in the Deck. Scoped by project_key.

export type GraphDraftStatus = "pending" | "opened";

export interface GraphDraft {
  id: string;
  project_key: string;
  /** Sender peer_id snapshot (plain text, survives the peer row). */
  from_peer: string;
  /** Short title (becomes the graph doc name). */
  title: string;
  /** Full pre-filled prompt (markdown: question + curated context + refs). */
  prompt: string;
  status: GraphDraftStatus;
  created_at: string; // ISO timestamp
  opened_at: string | null; // ISO timestamp
}

export interface GraphDraftAddRequest {
  project_key?: string;
  by?: string;
  title?: string;
  prompt?: string;
  /**
   * Card 3781b033: proof accompanying `by`, spread in by server.ts's
   * roadmapProof() -- resolveProvenGraphDraftPeer (shared/graph-draft-
   * scope.ts) requires it and refuses 401 without it. Declared here (was
   * missing) to document what the wire already carries, not to widen it.
   */
  instance_token?: unknown;
}

export interface GraphDraftAddResponse {
  draft: GraphDraft;
}

export interface GraphDraftListRequest {
  project_key?: string;
  include_opened?: boolean;
}

export interface GraphDraftListResponse {
  drafts: GraphDraft[];
}

export interface GraphDraftOpenRequest {
  id?: string;
}

export interface GraphDraftOpenResponse {
  draft: GraphDraft;
}

// The broker only parks the dispatch request; nothing broker-side triggers the
// wave -- the Deck polls it, runs its own dispatch, and posts the outcome back
// on the same row.
// The outcome matters because status alone proves nothing: a card is marked
// done before it is executed, so what comes back must name the cards actually
// dispatched and the tiles actually hit.

export type DispatchRequestStatus = "pending" | "done";

export type DispatchRefusalReason =
  | "refused-modal"
  | "screen-unavailable"
  | "needs-attention"
  | "rate-limited"
  | "busy-timeout"
  | "no-terminal"
  | "error";

/** One card the wave dispatched, and where it landed. */
export interface DispatchedCard {
  /** Roadmap item id (full uuid). */
  id: string;
  title: string;
  /** Roadmap kind ('directive', 'feature', ...): a lead reads the wave by it. */
  kind: string;
  /** Peer ids whose command was written to a live terminal. */
  matched: string[];
  /** Requested peer_ids no live tile answered for (includes every `ambiguous`). */
  missing: string[];
  /** Refused for collision: several live tiles carry this peer_id. */
  ambiguous: string[];
  /** Settled terminal injection refusals, absent when produced by an older Deck. */
  refused?: { peerId: string; reason: DispatchRefusalReason }[];
  /** Terminal injections unresolved at the reporting deadline. */
  pending?: string[];
}

export interface DispatchRequestOutcome {
  /** Cards the wave dispatched, in wave order. Empty = the queue had nothing. */
  cards: DispatchedCard[];
  /** One line readable as-is, notably when `cards` is empty. */
  note: string;
}

export type AtomicDispatchMode = "wave" | "assign";
export type AtomicDispatchTargetKind = "lead" | "sole-active-fallback" | "assignee";

export interface AtomicDispatchMember {
  id: string;
  /** The card's content_rev as the Deck read it. */
  expected_content_rev: number;
  /** The card's dispatch_state_tag as the Deck read it. */
  expected_dispatch_state_tag: string;
}

/**
 * A send of one named lot: `epoch` null opens an execution, a number sends on
 * that open one. A start also signs the lot's last closed epoch (0 when none),
 * so that it opens nothing after a later close.
 */
export type AtomicDispatchLot =
  | { lot_id: string; epoch: null; closed_epoch: number }
  | { lot_id: string; epoch: number };

export interface AtomicDispatchIntent {
  /** This broker's persistent identity. */
  broker_id: string;
  /** `<deadline_ms>:<uuid>`; the deadline is the last instant the operation may act. */
  operation_id: string;
  project_key: string;
  group_id: GroupId;
  mode: AtomicDispatchMode;
  target_kind: AtomicDispatchTargetKind;
  /** The ACTIVE local peer receiving the message; never substituted by the broker. */
  to_peer_id: string;
  members: AtomicDispatchMember[];
  /** Absent for the default queue. */
  lot?: AtomicDispatchLot;
}

export interface AtomicDispatchRequest {
  action: "execute" | "resolve";
  intent: AtomicDispatchIntent;
  group_secret_hash: string | null;
  /** The signing Deck's run; a send of a named lot is refused without it. */
  run_ref?: string;
  by?: string;
  public_key?: string;
  auth?: ApprovalAuthProof;
}

export interface AtomicDispatchCard {
  id: string;
  title: string;
  kind: RoadmapKind;
}

export type AtomicDispatchRefusal =
  | "no-target"
  | "card-changed"
  | "card-locked"
  | "queue-changed"
  | "ineligible"
  | "cancelled-before-execution"
  | "write-failed"
  | "lot_frontier_too_wide"
  | "lot_executions_full"
  | "lot_execution_held"
  | "lot_execution_interrupted"
  | "lot_execution_not_started"
  | "lot_execution_unproven"
  | "lot_execution_grantee"
  | "lot_execution_controller"
  | "lot_execution_stale"
  | "lot_execution_replica"
  | "lot_execution_concurrent"
  | "lot_quarantined";

/** What the broker recorded for one operation; `unknown` is never stored. */
export type AtomicDispatchOutcome =
  | {
      delivery: "sent";
      operation_id: string;
      message_id: number;
      cards: AtomicDispatchCard[];
    }
  | {
      delivery: "not-sent";
      operation_id: string;
      reason: AtomicDispatchRefusal;
      card_ids: string[];
    };

export type AtomicDispatchUnknownReason =
  | "transport"
  | "invalid-response"
  | "expired"
  | "broker-mismatch"
  | "outcome-unavailable";

export type AtomicDispatchDelivery =
  | AtomicDispatchOutcome
  | {
      delivery: "unknown";
      operation_id: string;
      reason: AtomicDispatchUnknownReason;
    };

export type AtomicDispatchErrorCode =
  | "dispatch-operation-mismatch"
  | "dispatch-operation-expired"
  | "dispatch-broker-mismatch"
  | "dispatch-capacity-exceeded"
  | "dispatch-invalid-request";

export interface AtomicDispatchError {
  code: AtomicDispatchErrorCode;
  error: string;
}

/** What a client needs before it signs its first request. */
export interface AtomicDispatchCapability {
  version: 1;
  broker_id: string;
  /** Longest an operation_id deadline may lie ahead of the broker's clock. */
  max_operation_ms: number;
  max_members: number;
  registry_capacity: number;
  /** Present when the broker reads `intent.lot`; one without it refuses the field as unknown. */
  lots?: 1;
}

export interface DispatchRequest {
  id: string;
  project_key: string;
  /** Requester peer_id snapshot (plain text, survives the peer row). */
  from_peer: string;
  status: DispatchRequestStatus;
  created_at: string; // ISO timestamp
  resolved_at: string | null; // ISO timestamp
  /** Null until the Deck resolves it — never an empty success. */
  outcome: DispatchRequestOutcome | null;
  /** The named lot whose wave is requested; absent for the default queue. */
  lot_id?: string;
}

export interface DispatchRequestAddRequest {
  project_key?: string;
  by?: string;
  /**
   * Proof of identity, spread in by server.ts's roadmapProof(). project_key
   * and from_peer are derived from the PROVEN peers row, never from the two
   * fields above — those are declared only to document what the wire carries.
   */
  instance_token?: unknown;
  /** Seconds to hold the response open waiting for the outcome. */
  wait_sec?: number;
}

/**
 * /dispatch-request/add-lot: a named lot's wave, accepted from the controller of
 * its running execution alone. A broker without lot requests answers 404, where
 * its /dispatch-request/add would park the request for the default queue.
 */
export interface DispatchRequestAddLotRequest {
  instance_token?: unknown;
  wait_sec?: number;
  lot_id: string;
}

export interface DispatchRequestAddResponse {
  request: DispatchRequest;
}

export interface DispatchRequestListRequest {
  project_key?: string;
  include_done?: boolean;
  /** Also lists the requests of the named lots the proving window holds. */
  lots?: boolean;
  /** With `lots: true`, a session proof of the window's run credential over the rest of this body. */
  auth?: ApprovalAuthProof;
}

export interface DispatchRequestListResponse {
  requests: DispatchRequest[];
}

export interface DispatchRequestResolveRequest {
  id?: string;
  outcome?: DispatchRequestOutcome;
}

export interface TilePeersRequest {
  group_id?: unknown;
  group_secret_hash?: unknown;
  /** Array of `{ desk_session }`, each tile's CLAUDE_PEERS_DESK_SESSION token. */
  tiles?: unknown;
}

/** The peer a tile's OWN registration is bound to; never echoes the tile token. */
export interface TilePeer {
  peer_id: string;
  status: "active" | "dormant";
}

export interface TilePeersResponse {
  /** Index-aligned with the request's tiles; null = no binding, or ambiguous. */
  peers: (TilePeer | null)[];
}

export interface DispatchRequestResolveResponse {
  request: DispatchRequest;
}

// --- Remote approvals (PLAN-notifications-mobiles N0/N1) ---
// An agent hits a blocking question; the broker parks it here until SOMEONE
// answers — the Deck, or a notification channel on the operator's phone. Same
// durability philosophy as graph_drafts (no FK to peers, plain-text author
// snapshot, status flips, listing is non-destructive): a broker or Deck
// restart never loses a pending approval.
//
// The arbiter contract: exactly one `claim` wins (409 for everyone else), so
// answering in the Deck invalidates the phone notification and vice versa.

/** What kind of blocking situation produced this approval. */
export type ApprovalKind = "permission" | "question" | "plan";

/**
 * pending        -> waiting for an answer, notification live
 * answered       -> settled; `answered_via` says which channel won the race
 * expired_notif  -> the NOTIFICATION expired (default 24h). The session is
 *                   still blocked and the Deck may still claim it.
 * abandoned      -> the producer gave up (session closed, host gone)
 * acknowledged   -> the operator read it and gave no answer; never a refusal
 * answered_terminal -> the operator answered on the tile itself; which verdict
 *                   is unknown, so nothing is relayed or typed
 * closed         -> the asking agent, its lead or its supervisor closed the
 *                   question without an answer; irreversible, never a refusal
 */
export type ApprovalStatus =
  | "pending"
  | "answered"
  | "expired_notif"
  | "abandoned"
  | "acknowledged"
  | "answered_terminal"
  | "closed";

export type InboxCloseAuthority = "author" | "lead" | "supervisor";

/**
 * Shape of the answer. `text` carries a free-form operator prompt; `answers`
 * answers every question of a row that carries `questions`.
 */
export type ApprovalAnswerKind = "allow" | "deny" | "text" | "answers";

/** One choice of an AskUserQuestion question. */
export interface ApprovalQuestionOption {
  label: string;
  description: string;
}

/** One AskUserQuestion question, as validated by the broker. */
export interface ApprovalQuestion {
  question: string;
  header: string;
  options: ApprovalQuestionOption[];
  multi_select: boolean;
}

/**
 * Per question TEXT, the chosen labels in the options' display order, then at
 * most one free text (Other) last. Kept as arrays: Claude Code wants one
 * string per question, which the module builds by joining with ", " exactly
 * as the native menu does, so a label containing ", " is no more ambiguous
 * to the model than when the operator answers on the tile.
 */
export type ApprovalAnswers = Record<string, string[]>;

/** Which channel settled the approval. */
export type ApprovalVia = "deck" | "avatar" | "telegram" | "discord" | "ntfy";

/**
 * How the answer gets back to the agent (C-9).
 *
 * `channel` — the broker delivers it as a claude-peers message. Only valid
 *   when the agent is at its prompt: a modal permission dialog is NOT closed
 *   by an incoming message (the UI loop is blocked on a keypress), so the
 *   message would simply queue behind it.
 * `pty` — the Deck types the answer into the tile. Required for permission
 *   dialogs, and for CLIs that have no push channel at all (codex, gemini).
 * `hook` -- the Claude Code module that raised the row waits for the verdict
 *   and returns it to the engine itself; nothing is typed into the tile.
 */
export type ApprovalReplyRoute = "channel" | "pty" | "hook";

/**
 * Whether a row may merge with another pending row on the same tile.
 * `tile`  — a NOTIFICATION: the verdict applies to the SCREEN, so a different
 *   text for the same screen still merges (commit 4c2b2cf's guarantee).
 * `never` — a GUARDED REQUEST: the verdict is re-read by a caller gating an
 *   action, so it may never be satisfied by someone else's row.
 */
export type ApprovalMerge = "tile" | "never";

/** Which credential class signed a request (see shared/approval.ts header). */
export type ApprovalAuthKind = "operator" | "session";

export interface ApprovalAuthProof {
  kind: ApprovalAuthKind;
  /** operator_id for both kinds — a session token is always bound to one. */
  operator_id: string;
  /** Session token id (sha256 prefix). Absent for an operator proof. */
  token_id?: string;
  nonce: string;
  /** Unix seconds. */
  ts: number;
  /** base64 Ed25519 signature over canonicalize(payload)\n nonce \n ts. */
  sig: string;
  /** Inbox proof version. Absent on a legacy proof, which is never accepted as v1. */
  v?: number;
}

/** Origin metadata: display + audit only, NEVER an authorisation input. */
export interface ApprovalOrigin {
  /** Machine hostname. NOT an identity: two OS accounts share it. */
  host: string;
  /** Salted hash of the OS username — the login never leaves the machine. */
  os_user_hash: string;
  project_key: string;
  group_id: string;
  /** Peer display id snapshot (plain text, survives the peer row). */
  from_peer: string;
  /** Session handle the CREDENTIAL is pinned to (authenticated). */
  session_ref: string;
  /**
   * Tile the answer should be applied to. UNTRUSTED routing metadata: it is
   * declared by the producer, not authenticated, so the Deck re-validates it
   * against its own live tiles (and their waiting state) before typing
   * anything — a declaration, never an access gate.
   */
  tile_ref: string;
}

/** What an approval's text hides from the operator: reordering (bidi), a control character, or an invisible format character. */
export type ApprovalTextFlag = "bidi" | "control" | "invisible";

/** A guard rule that matched the call a permission asks about: a signal for the operator, never a verdict. */
export interface ApprovalDanger {
  /** `<source>/<rule id>`. */
  id: string;
  source: "kory" | "user" | "repo";
  message: string;
}

/** One risky-pattern signal as the Deck shows it, resolved from rules the Deck holds. */
export interface DangerViewEntry {
  /** `<source>/<rule id>`. */
  id: string;
  source: "kory" | "user" | "repo";
  /** Kory's built-in text for a kory rule, the rule author's text otherwise; null for a kory id the Deck does not know. */
  message: string | null;
  /** "deck" when `message` is the text of a rule the Deck holds (or there is none); "agent" when it is the text the agent's hook sent. */
  messageFrom: "deck" | "agent";
  /** False only for a kory id absent from the built-in rules. */
  known: boolean;
  /** True when the Deck's own evaluation matched; false when only the agent's hook reported it. */
  confirmed: boolean;
}

export interface DangerView {
  reevaluation: "done" | "partial" | "unavailable";
  entries: DangerViewEntry[];
}

export interface Approval {
  id: string;
  operator_id: string;
  origin: ApprovalOrigin;
  kind: ApprovalKind;
  title: string;
  question: string;
  /** Computed from title, question, options and danger messages on every read, never stored; empty when the text shows exactly what it holds. */
  text_flags: ApprovalTextFlag[];
  /** Rules the producer says matched; its absence never means the call is safe. Empty for a row that carries none. */
  danger: ApprovalDanger[];
  /** Never set by the broker: the Deck adds it before a row reaches a renderer. */
  danger_view?: DangerView;
  options: string[];
  /** Index into `options` of the answer the agent recommends, null when it names none. Optional on the wire: a broker without the field omits it. */
  recommended?: number | null;
  status: ApprovalStatus;
  /** Where the answer will be delivered. The routing TOKEN is never exposed. */
  reply_route: ApprovalReplyRoute;
  /** A tile notification that a later raise for the same tile may merge into; never acknowledgeable. */
  mergeable: boolean;
  /** A permission was raised on this question's tile: it takes no verdict, only a terminal answer closes it. */
  absorbed_permission: boolean;
  /** Deposited for the operator to read: no answer is awaited, none is accepted, and nothing is pushed to the asker. */
  informational: boolean;
  answered_via: ApprovalVia | null;
  answer_kind: ApprovalAnswerKind | null;
  /** For `answers`, a readable summary of them, one line per question. */
  answer_text: string | null;
  /** AskUserQuestion questions, or null for any other request. */
  questions: ApprovalQuestion[] | null;
  /** Set once answered with answer_kind `answers`. */
  answers: ApprovalAnswers | null;
  created_at: string; // ISO timestamp
  notif_expires_at: string; // ISO timestamp
  answered_at: string | null;
  delivered_at: string | null;
  /**
   * Display only, never a key or a proof: the last 12 characters of the digest
   * of the author instance of an attested question. Absent on any other row.
   */
  author_instance_hint?: string;
  /** Set once status is `closed`; answered_at carries the close time. */
  close_reason?: string;
  closed_by_authority?: InboxCloseAuthority;
  /** Display snapshot of the closing peer, null when its instance was inactive. */
  closed_by_peer_id?: string | null;
}

/** Public projection of a message entry of the durable registry; no token, no digest. */
export interface InboxMessageEntryView {
  entry_id: string;
  message_id: number;
  sent_at: string;
  excerpt: string;
  state: "open" | "responded" | "closed";
  settled_at: string | null;
  close_reason?: string;
  closed_by_authority?: InboxCloseAuthority;
  closed_by_peer_id?: string | null;
}

/** State-only projection of a message entry: no entry id, excerpt or token. */
export interface InboxEntryStateView {
  message_id: number;
  sent_at: string;
  state: "open" | "responded" | "closed";
  settled_at: string | null;
  close_reason?: string;
  closed_by_authority?: InboxCloseAuthority;
  closed_by_peer_id?: string | null;
}

export interface InboxCloseResponse {
  entry: InboxMessageEntryView | Approval;
}

/** One open entry of a run; `author` is a display snapshot and authorizes nothing. */
export interface InboxListItem {
  id: string;
  type: "message" | "question" | "information";
  author: string | null;
  created_at: string;
  /** At most 280 code points. */
  text: string;
  closable: boolean;
  /** Message entries only: the Deck's local key, removed before an agent sees the item. */
  message_id?: number;
  sent_at?: string;
}

export interface InboxListResponse {
  /** A page may hold fewer than its size: continue while next_cursor is not null. */
  entries: InboxListItem[];
  next_cursor: string | null;
}

export interface OperatorInboxReplyResponse {
  ok: true;
  message_id: number | null;
  replayed?: true;
}

export interface ApprovalAddRequest {
  auth?: ApprovalAuthProof;
  /**
   * Required with a v1 proof: the private token of the asking instance, inside
   * the signed body. The answer is routed to that instance and to no other.
   */
  instance_token?: string;
  origin?: Partial<ApprovalOrigin>;
  kind?: ApprovalKind;
  title?: string;
  question?: string;
  options?: string[];
  /** Index into `options` as the agent sent it; validated broker-side. */
  recommended?: number | null;
  session_ref?: string;
  tile_ref?: string;
  /** Defaults to 'pty'. 'channel' additionally needs reply_peer_id; 'hook' needs merge 'never'. */
  reply_route?: ApprovalReplyRoute;
  /**
   * Peer to deliver the answer to, resolved broker-side against the group in
   * `origin.group_id`. Only a peer_id travels — never an instance_token.
   */
  reply_peer_id?: string;
  ttl_hours?: number;
  /** Absent, null or unrecognised normalises to 'tile' broker-side. */
  merge?: ApprovalMerge;
  /**
   * The answer belongs on the tile: the row is created absorbed (or marked so
   * when it merges into a pending non-permission row), and a remote verdict is
   * refused. Absent or null reads as false; an older broker ignores it.
   */
  tile_only?: boolean;
  /** An information: only on an attested channel question with merge 'never', no options and no questions. */
  informational?: boolean;
  /** Guard rules that matched the call: kind 'permission' only. Absent reads as none; an older broker ignores it. */
  danger?: ApprovalDanger[];
  /**
   * AskUserQuestion questions: kind 'question', merge 'never', and a hook route
   * or a channel route to an active peer. `multi_select` defaults to false.
   */
  questions?: Array<{
    question: string;
    header?: string;
    options: Array<{ label: string; description?: string }>;
    multi_select?: boolean;
  }>;
}

export interface ApprovalAddResponse {
  /**
   * The de-duplication branch returns only the fields a producer actually
   * reads (every current one reads just `id`), not the full row: widening
   * the dedup match to a differently-scoped row (card 874e9053) must not
   * also widen what a caller can read off SOMEONE ELSE's approval.
   */
  approval: Approval | Pick<Approval, "id" | "status">;
  /**
   * Only for reply_route 'hook', and only in this response: a session must
   * present it on every wait and withdraw of that row. The broker keeps its
   * hash only.
   */
  producer_secret?: string;
}

export interface ApprovalWaitRequest {
  auth?: ApprovalAuthProof;
  id?: string;
  /** Capped at 30 on a hook-route row. */
  timeout_sec?: number;
  /** Required from a session on a hook-route row: the secret its add returned. */
  producer_secret?: string;
}

/** Either the settled approval, or `pending: true` when the long poll expired. */
export interface ApprovalWaitResponse {
  approval?: Approval;
  pending?: boolean;
}

export interface ApprovalClaimRequest {
  auth?: ApprovalAuthProof;
  id?: string;
  via?: ApprovalVia;
  answer_kind?: ApprovalAnswerKind;
  answer_text?: string;
  /** Settle as acknowledged instead of answering; exclusive with answer_kind. */
  acknowledge?: boolean;
  /** Settle as answered on the tile itself (status answered_terminal); via deck only, exclusive with the others. */
  terminal?: boolean;
  /**
   * Give a hook-route request back to the native menu on its tile: status
   * answered_terminal, answer_kind null, which the waiting module reads as no
   * verdict. Hook route only, exclusive with the others.
   */
  handback?: boolean;
  /** With answer_kind 'answers' only: one array of labels per question text. */
  answers?: ApprovalAnswers;
}

export interface ApprovalClaimResponse {
  approval: Approval;
}

/**
 * The session closes its own pending guarded row (merge 'never') without a
 * verdict, e.g. once the dialog was answered on the tile itself.
 */
export interface ApprovalWithdrawRequest {
  auth?: ApprovalAuthProof;
  id?: string;
  /** Required from a session on a hook-route row: the secret its add returned. */
  producer_secret?: string;
}

export interface ApprovalWithdrawResponse {
  approval: Approval;
}

export interface ApprovalListRequest {
  auth?: ApprovalAuthProof;
  project_key?: string;
  status?: ApprovalStatus;
  /** Only approvals answered but not yet applied by the producer. */
  undelivered_only?: boolean;
  /**
   * The Deck run asking. An attested channel question belongs to the run that
   * raised it and is returned to that run only; without it none is returned.
   */
  run_ref?: string;
}

export interface ApprovalListResponse {
  approvals: Approval[];
}

export interface ApprovalDeliveredRequest {
  auth?: ApprovalAuthProof;
  ids?: string[];
  run_ref?: string;
}

export interface ApprovalDeliveredResponse {
  marked: number;
}

/**
 * Inbox block of a token mint. A run root binds a token to one Deck run and
 * group; a mandate is a distinct token whose scope the broker copies from its
 * run parent, so the caller never chooses a scope.
 */
export type ApprovalTokenInbox =
  | { version: 1; kind: "run"; run_ref: string; group_id: string }
  | {
      version: 1;
      kind: "mandate";
      parent_token_id: string;
      caller_ref: string;
      authority: "author" | "lead" | "supervisor";
      /** The tile the mandate acts for: an instance proved under it must be registered from that tile. */
      desk_session: string;
    };

/** Deck mints a restricted per-session token (never the operator key). */
export interface ApprovalTokenMintRequest {
  auth?: ApprovalAuthProof;
  session_public_key?: string;
  session_ref?: string;
  renew_only?: boolean;
  project_key?: string;
  token?: string;
  ttl_hours?: number;
  inbox?: ApprovalTokenInbox;
}

export interface ApprovalTokenMintResponse {
  token_id: string;
  expires_at: string;
  capabilities?: { renew_only?: boolean; inbox_provenance?: 1 };
}

export interface ApprovalTokenRevokeRequest {
  auth?: ApprovalAuthProof;
  session_ref?: string;
  token_id?: string;
}

export interface ApprovalTokenRevokeResponse {
  revoked: number;
}
