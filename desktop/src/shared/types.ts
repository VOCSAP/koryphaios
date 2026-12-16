// Types shared across the main, preload and renderer processes.

import type { LotAdoptRefusal, LotConflictInput, LotConflictSnapshot, LotEffectsReading, LotOwnEffectsReading } from './roadmap-lot-conflict'
import type { WindowsPtyInfo } from './windows-pty'
import type { CompanionCandidateRef, CompanionCandidateView, ConfirmResult } from './companion-pairing'
import type { NotesBadge, NotesCardRow } from './notes-window'

export type SessionStatus = 'starting' | 'running' | 'exited'

/** Tile layout mode. '1x1' is a horizontal carousel; the rest are cols x rows grids. */
export type DisplayMode = '1x1' | '1x2' | '2x2' | 'custom'

/** Persisted definition of a peer session. PTY scrollback is NOT persisted. */
export interface SessionDef {
  id: string
  name: string
  /** Working directory the peer terminal is launched in. */
  cwd: string
  /** Base command override; empty => the resolved launchCommand (launch-config). */
  command: string
  /**
   * Route this tile's launch through the clodex wrapper binary: at every spawn
   * the claude token of the resolved base command is rewritten to
   * `clodex-claude`, which execs the same binary against a local OpenAI-backed
   * proxy. A marker rather than a pre-wrapped `command`, so the tile keeps
   * following the configured launch command and survives a workspace
   * round-trip (which rebuilds `command` as ''). Persisted, hence untrusted on
   * the way back in: every reader re-validates it as the exact string.
   */
  bridge?: 'clodex'
  /** Tokens, integer 200000..872000; absent means 200000. Applies to a bridged tile only; persisted, so re-validated on read. */
  clodexContextTokens?: number
  /** Extra launch args appended after --session-id on a fresh launch. */
  args: string
  /** Current claude --session-id. Changes on every fork-resume. Empty until first spawn. */
  sessionId: string
  /**
   * Every real (discovered, non-placeholder) session id this tile has ever
   * adopted, oldest first. Reset on a fresh PTY spawn/fork-resume (a genuinely
   * new claude process gets its own fresh registration and owes nothing to
   * the previous one); grown by one on each in-process rotation (a /clear)
   * that this tile picks up. Never leaves the process: templates and
   * workspaces copy SessionDef through an explicit field list, so this is
   * absent from both without either needing to know it exists.
   */
  sessionIdHistory?: string[]
  /** Display colour (hex) framing the tile + sidebar swatch. Auto-assigned, overridable. */
  color: string
  /**
   * Reasoning effort level (`--effort`), e.g. 'low' | 'medium' | 'high' |
   * 'xhigh' | 'max'. Empty/undefined => not specified (Claude's default). Stored
   * here (not folded into `args`) so it can be re-passed on every fork-resume,
   * since --effort is not auto-restored the way --agent/--model are.
   */
  effort?: string
  /**
   * Kebab-cased role label (^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$);
   * empty/undefined means no role. Its own field, not folded into args, so it
   * can be re-emitted fresh on both a plain spawn and a fork-resume.
   * Captured in workspaces and templates, and normalised with sanitizeRole at
   * each boundary a hostile file crosses (session creation, workspace restore).
   * It opens no capability: an authorization decision keyed on it needs that
   * premise reopened first. A restore keeps the role team-lead on the first
   * session only, a rule applied apart from the uniqueness of `lead`.
   */
  role?: string
  /**
   * Per-tile allow-list for the core claude-peers MCP surface, exported as
   * CLAUDE_PEERS_TOOLS. undefined omits the env var entirely, which means the
   * full surface: never normalise it to `[]` or `''`, that would mean zero
   * tools. Set only from an embedded profile's `EmbeddedAgent.peerTools`;
   * tool names are not validated at this layer.
   */
  peerTools?: string[]
  /**
   * Per-session override for quota auto-resume (PLAN C1). undefined = follow
   * the global `AppConfig.autoResumeQuota`; true/false forces it for this tile.
   */
  autoResume?: boolean
  /**
   * Initial prompt submitted as Claude's positional argument on a FRESH launch
   * (PLAN C2). Never re-played on resume (--resume restores the conversation);
   * kept in the def so an expired-never-used session restarts with it.
   */
  prompt?: string
  /**
   * Deck-created worktree this session runs in (PLAN C4): its absolute path
   * and branch. undefined = normal session in the shared working dir. Drives
   * the sidebar branch badge and the "also remove the worktree?" close flow.
   */
  worktree?: { path: string; branch: string }
  /**
   * The Home-rail SUPERVISOR session (PLAN C5): hidden from the Agents view,
   * excluded from workspace/template capture, and the only session launched
   * with the deck-control MCP (via mcpConfig below).
   */
  supervisor?: boolean
  /**
   * The window's TEAM-LEAD: the peer that announces (dispatch, integration
   * notices) target. Explicit flag, unique per window, captured in workspaces
   * and templates; a restore keeps it on the first session only. 👑 badge.
   */
  lead?: boolean
  /**
   * Set on the tile a lead move demoted: a restore does not mint it the lead
   * bridge its `--agent team-lead` args would otherwise earn, unless it holds
   * the crown again. Cleared when the crown returns.
   */
  leadToolsWithdrawn?: true
  /**
   * Path of a generated .mcp config file passed as `--mcp-config` on BOTH
   * fresh and resume spawns (like --effort, it is not restored by
   * --fork-session). Set only for the supervisor (deck-control bridge).
   */
  mcpConfig?: string
  /**
   * `--strict-mcp-config` on BOTH fresh and resume (--fork-session does not
   * restore it): the tile loads only the servers of its own mcpConfig. Set
   * only from an embedded profile. Such a tile is never captured into a
   * workspace or template, because its mcpConfig is a runtime-only mint.
   */
  strictMcpConfig?: boolean
  /**
   * Tool names for `--disallowedTools` on BOTH fresh and resume (--fork-session
   * does not restore it). Set from an embedded profile, and carried by a saved
   * workspace or template so a restored read-only tile keeps its denial. Every
   * name passes isToolNameList before it reaches a command line.
   * undefined or empty = no denial.
   */
  disallowedTools?: string[]
  /**
   * Path of a generated system-prompt extension passed as
   * `--append-system-prompt-file` on BOTH fresh and resume. Set only for the
   * supervisor: its role anchor, regenerated from a CODE CONSTANT at every
   * spawn (never operator/repo-configurable -- PLAN C8 security decision).
   */
  appendSystemPromptFile?: string
  createdAt: number
}

/** The broker's view of a tile's claude-peers registration. */
export type PeerStatus = 'active' | 'dormant'

/** Live runtime view of a session, sent to the renderer. */
export interface SessionRuntime extends SessionDef {
  status: SessionStatus
  exitCode: number | null
  pid: number | null
  /** Display peer_id resolved from the claude-peers status-line cache, if any. */
  peerId: string | null
  /** Broker status of that peer_id; null when the broker has not reported one. */
  peerStatus: PeerStatus | null
  /**
   * FREQUENCY-based activity predicate (card f8082208 / docs/
   * DESIGN-ACTIVITY-PREDICATE.md), ternary and never a boolean: 'unknown'
   * is the honest default for an agent-kind whose OSC 0 emission is
   * unmeasured (codex, gemini, a bare shell, sandbox) rather than a
   * silent 'idle'. See desktop/src/main/detect/activity.ts.
   */
  activity: 'working' | 'idle' | 'unknown'
  /**
   * Restore-time flag: the persisted claude session id has no transcript on disk
   * (expired / pruned), so it was not resumed. The tile shows a "start new"
   * overlay instead of a dead terminal. Always false for live/fresh sessions.
   */
  expired: boolean
  /** True while the session sits at a usage-limit (quota) screen (quota.ts). */
  rateLimited: boolean
  /** Epoch ms of the announced quota reset, or null when unknown/not limited. */
  resumeAt: number | null
  /** True while the session waits for the operator (permission/question, C11). */
  needsAttention: boolean
  /** What holds needsAttention: a wait screen, an open hook approval row, or both. Absent when it is false. */
  attentionSource?: 'pty' | 'hook' | 'both'
  locked?: boolean
  /**
   * Frozen at spawn from the command actually used, never recomputed afterward,
   * so it cannot flip out from under an already-live session if the global
   * launch command changes while it runs.
   * The Deck's own quota-resume detector only stays off for such a session
   * while it follows the global default; an explicit per-session override
   * always wins. Never persisted.
   */
  claudeLaunch: boolean
  /**
   * Model and context-window fill last reported by the tile's own statusLine
   * run, null until the first report or when the tile does not carry the
   * Deck statusLine (sandbox, non-claude command). Never persisted.
   */
  liveStatus: SessionLiveStatus | null
  /** Host PTY backend the terminal must emulate; null off Windows. */
  windowsPty: WindowsPtyInfo | null
  /** Whether the Skills sequences can run in this tile, and the first reason they cannot. */
  skillEligibility: SkillEligibility
  /** Counts the spawns of this tile id in this app run; a restore that keeps the id steps it. Never persisted. */
  spawnGeneration: number
  /** Work running behind the tile's turns; null when nothing can report it (unserved or exited tile). Never persisted. */
  backgroundCounts: SessionBackgroundCounts | null
}

export interface SessionBackgroundCounts {
  /** Sub-agents started and not yet stopped, replaced by the list of each main turn that ends with a Stop. */
  subagents: number
  /** Background shell and monitor tasks listed by the last main turn that ended with a Stop. */
  shells: number
}

/** One statusLine report, validated main-side before it reaches the renderer. */
export interface SessionLiveStatus {
  /** Claude Code's `model.display_name` (e.g. "Opus"), charset-restricted. */
  model: string
  /** Claude Code's `model.id`, charset-restricted, for the tooltip. */
  modelId: string
  /** `context_window.used_percentage`, clamped to [0, 100]; null early in a session and right after /compact. */
  contextPct: number | null
  /** `context_window.context_window_size` in tokens, null when absent. */
  contextWindow: number | null
  /** Tokens held in the context, null until measured. Refreshed without a broadcast: no view shows it. */
  contextTokens: number | null
  /** Epoch ms the statusLine run wrote this report. */
  at: number
}

/** Lightweight workspace row for the restore picker (no sessions payload). */
export interface WorkspaceSummary {
  id: string
  name: string
  pinned: boolean
  scopeName: string
  sessionCount: number
  updatedAt: number
  /** True if another live owner currently holds this workspace's lock. */
  locked: boolean
  /** True if this is the workspace the running app currently owns. */
  current: boolean
  /** True if this id is stored in both project folders: neither copy is restored, deleted or pruned. */
  conflict: boolean
}

/** A discovered team template (global or project-local). `path` is its id. */
export interface TemplateSummary {
  path: string
  name: string
  source: 'global' | 'local'
  sessionCount: number
}

/**
 * A discovered reusable prompt (PLAN C22), global or project-local; `path` is
 * its id. Carries the full text: snippets are short by contract (the store
 * skips files over its size cap) and the tile menu inserts them directly.
 */
export interface SnippetSummary {
  path: string
  name: string
  source: 'global' | 'local'
  text: string
}

/**
 * Trust mode for supervisor-initiated spawns (PLAN TS4): 'hands-free' spawns
 * without app-level confirmation (the consent rule lives in the supervisor's
 * system prompt), 'team-review' shows ONE recap dialog per plan (all-or-
 * nothing), 'full-control' confirms each agent individually.
 */
export type SupervisorSpawnMode = 'hands-free' | 'team-review' | 'full-control'

export const SUPERVISOR_SPAWN_MODES: SupervisorSpawnMode[] = [
  'hands-free',
  'team-review',
  'full-control'
]

/**
 * Gate for the peer-JOIN announcement ONLY (broadcast fired from
 * service.on('peer-resolved') in main/index.ts): 'off' suppresses it
 * entirely, 'lead' targets only the active team-lead/supervisor session(s)
 * (silent if none, never a broadcast fallback), 'all' keeps the historical
 * broadcast-to-everyone behaviour. Does not affect any other announce path
 * (roadmap-stop, operator megaphone, spawn-ack).
 */
export type JoinAnnounceLevel = 'off' | 'lead' | 'all'

export const JOIN_ANNOUNCE_LEVELS: JoinAnnounceLevel[] = ['off', 'lead', 'all']

/** Look of a sidebar row's background-work counts: 'glyph' tints the glyph
 *  and the number, 'pill' fills a pill. */
export type CountBadgeStyle = 'glyph' | 'pill'

export const COUNT_BADGE_STYLES: CountBadgeStyle[] = ['glyph', 'pill']

/**
 * Hand-kept mirror of Approval and ApprovalOrigin from repo-root
 * shared/types.ts, not imported: desktop/tsconfig.web.json's include list
 * rejects a repo-root file (TS6307), while tsconfig.node.json already lists it.
 * Keep the fields in sync by hand if the broker's shape moves -- nothing
 * enforces that automatically.
 */
export type ApprovalStatus =
  | 'pending'
  | 'answered'
  | 'expired_notif'
  | 'abandoned'
  | 'acknowledged'
  | 'answered_terminal'
  | 'closed'
export type InboxCloseAuthority = 'author' | 'lead' | 'supervisor'
export type ApprovalKind = 'permission' | 'question' | 'plan'
export type ApprovalVia = 'deck' | 'avatar' | 'telegram' | 'discord' | 'ntfy'
export type ApprovalReplyRoute = 'channel' | 'pty' | 'hook'
export type ApprovalAnswerKind = 'allow' | 'deny' | 'text' | 'answers'
export type ApprovalTextFlag = 'bidi' | 'control' | 'invisible'

export interface ApprovalQuestionOption {
  label: string
  description: string
}

export interface ApprovalQuestion {
  question: string
  header: string
  options: ApprovalQuestionOption[]
  multi_select: boolean
}

/** Per question text: chosen labels in display order, then at most one free text. */
export type ApprovalAnswers = Record<string, string[]>

/** The pending question an 'inbox:open' asks the panel to open. */
export interface InboxOpenTarget {
  approvalId: string
}

export interface ApprovalOrigin {
  host: string
  os_user_hash: string
  project_key: string
  group_id: string
  from_peer: string
  session_ref: string
  tile_ref: string
}

/** A guard rule the producer reports as matching the call: a signal, never a verdict. */
export interface ApprovalDanger {
  id: string
  source: 'kory' | 'user' | 'repo'
  message: string
}

/** One risky-pattern signal as the Deck shows it: its text never comes from the agent when the Deck holds the rule. */
export interface DangerViewEntry {
  /** `<source>/<rule id>`. */
  id: string
  source: 'kory' | 'user' | 'repo'
  /** Kory's built-in text for a kory rule, the rule author's text otherwise; null for a kory id this Deck does not know. */
  message: string | null
  /** 'deck' when `message` is the text of a rule the Deck holds (or there is none); 'agent' when it is the text the agent's hook sent. */
  messageFrom: 'deck' | 'agent'
  /** False only for a kory id absent from the built-in rules. */
  known: boolean
  /** True when the Deck's own evaluation matched; false when only the agent's hook reported it. */
  confirmed: boolean
}

export interface DangerView {
  /**
   * 'done': every applicable rule was evaluated by the Deck. 'partial': some
   * could not be (timeout, invalid pattern, a rule with `paths`). 'unavailable':
   * the call could not be rebuilt from the request text.
   */
  reevaluation: 'done' | 'partial' | 'unavailable'
  entries: DangerViewEntry[]
}

export interface Approval {
  id: string
  operator_id: string
  origin: ApprovalOrigin
  kind: ApprovalKind
  title: string
  question: string
  text_flags: ApprovalTextFlag[]
  /** As the agent's hook sent it: forgeable, never displayed. The renderer shows `danger_view`. */
  danger: ApprovalDanger[]
  /** Set by the Deck on permission rows before they reach a renderer. */
  danger_view?: DangerView
  options: string[]
  /** Index into `options` of the answer the agent recommends, null when it names none. Optional on the wire: a broker without the field omits it. */
  recommended?: number | null
  status: ApprovalStatus
  reply_route: ApprovalReplyRoute
  mergeable: boolean
  absorbed_permission: boolean
  /** Deposited to be read: nobody waits for it and only an acknowledgement settles it. */
  informational: boolean
  answered_via: ApprovalVia | null
  answer_kind: ApprovalAnswerKind | null
  answer_text: string | null
  questions: ApprovalQuestion[] | null
  answers: ApprovalAnswers | null
  created_at: string
  notif_expires_at: string
  answered_at: string | null
  delivered_at: string | null
  /** Display only, never a key or a proof: the last 12 characters of the digest of the author instance of an attested question. */
  author_instance_hint?: string
  /** Set once status is 'closed'; answered_at carries the close time. */
  close_reason?: string
  closed_by_authority?: InboxCloseAuthority
  closed_by_peer_id?: string | null
}

/** One notification channel as the Settings screen sees it. */
export interface ApprovalChannelStatus {
  kind: 'telegram' | 'discord' | 'ntfy'
  configured: boolean
  connected: boolean
  bot_label: string
  /** Last 4 characters of the token — never the token itself. */
  token_hint: string
  paired: number
  paired_labels: string[]
}

export interface ApprovalEnrolmentPayload {
  v: 1
  privateKey: string
  publicKey: string
  userSalt: string
}

export interface ChoregosMod {
  name: string
  globallyActive: boolean
}

export type ThalposRefusal =
  | 'disabled'
  | 'not-installed'
  | 'plugin-too-old'
  | 'cli-too-old'
  | 'autostart-off'
  | 'settings-unreadable'
  | 'installed-unreadable'
  | 'status-unavailable'

/** Whether the thalpos keep-warm plugin can be started by the Deck, read from the user-scope Claude Code files. */
export type ThalposStatus = { usable: true; maxHours: number } | { usable: false; reason: ThalposRefusal }

export interface AppConfig {
  /** Default working directory used as the base for new sessions. */
  projectDir: string
  /** Command launched inside each peer terminal (e.g. the `claudepeers` alias). */
  peerCommand: string
  /** Shell used to wrap the command so login/interactive aliases resolve. Empty = auto. */
  shell: string
  /** Load the interactive shell / profile (alias resolution) with start-marker stripping. */
  interactiveShell: boolean
  /** Start the clodex proxy at launch when its wrapper is installed and no server answers. */
  clodexAutoStart: boolean
  /** Extra arguments appended to a newly spawned clodex proxy. */
  clodexProxyArgs: string
  enabledMods: Record<string, boolean>
  /** Number of columns in the tile grid (legacy; custom mode uses gridCols/gridRows). */
  columns: number
  /** Tile layout mode. */
  displayMode: DisplayMode
  /** Columns for the custom display mode (>= 1). */
  gridCols: number
  /** Rows for the custom display mode (>= 1). */
  gridRows: number
  /** Sidebar width in px (resizable, persisted). */
  sidebarWidth: number
  /** Agents sidebar collapsed to its narrow rail. Persisted on the same channel
   *  as `sidebarWidth`: both describe the SAME geometry, so splitting their
   *  lifecycle (width remembered, fold forgotten) would reopen the panel the
   *  operator had folded. */
  sidebarCollapsed: boolean
  /** Roadmap filter panel folded to its rail (card 7a2e76c6). Persisted for the
   *  same reason as `sidebarCollapsed`: a fold that forgets itself at every
   *  launch re-opens the panel the operator had deliberately closed. */
  roadmapFiltersCollapsed: boolean
  /** Graph chats panel folded to its rail (card 67c21dd5). Same lifecycle as
   *  `roadmapFiltersCollapsed`: a fold that resets at every launch is the
   *  defect this field exists to avoid. */
  graphListCollapsed: boolean
  /** Ask for operator context in a modal after every single element pick
   *  (browser view and external design-endpoint picks). `false` restores the
   *  immediate paste-on-click flow; the dialog's "don't ask again" box and the
   *  Settings toggle both write this flag. Persisted like the folds above:
   *  a choice that resets at every launch is the defect this avoids. */
  pickContextPrompt: boolean
  /** Workflow-lane canvas height in px (resizable via its top-edge handle, persisted). */
  wfLaneHeight: number
  theme: 'dark' | 'light'
  fontSize: number
  /** UI language: '' = auto (OS), 'en' or 'fr'. Resolved by main/i18n.ts. */
  locale: string
  /** Rotating palette (hex) for auto-assigned session colours; editable in Settings (D12). */
  palette: string[]
  /** Attention-glow colour (hex) of the rail glyphs; '' = theme default (gold). */
  glowColor: string
  /** Look of the subagent and background-shell counts on a sidebar row. */
  countBadgeStyle: CountBadgeStyle
  /** Remember custom (shared) scope secrets on this machine, encrypted (D8). */
  rememberScopeSecrets: boolean
  /**
   * Auto-resume sessions stopped by the usage limit: when a tile shows the
   * rate-limit screen, inject "continue" once the printed reset time passes
   * (quota.ts). Global default, overridable per session (SessionDef.autoResume).
   */
  autoResumeQuota: boolean
  /**
   * Case-insensitive substring suggesting the team-lead at spawn (PLAN C10):
   * when the agent/session name matches AND no lead exists, the create menu
   * pre-checks the team-lead box. Suggestion only -- the flag stays explicit.
   */
  leadPattern: string
  /** System notification when a session waits for the operator (PLAN C11). */
  notifyAttention: boolean
  /** A short Kory sound when the operator is awaited: an approval, a question, a tile that waits. */
  notifySound: boolean
  /**
   * Launch Claude Code tiles with the Deck statusLine (`--settings`) that
   * feeds the session list's model badge and context ring. It replaces Claude
   * Code's footer hints in the tile; read at each spawn.
   */
  liveStatusLine: boolean
  /**
   * Set THALPOS_AUTOSTART in the env of each non-sandbox Claude tile so the
   * thalpos plugin keeps the prompt cache warm from the first turn. Only
   * effective while the user-scope thalpos detection is usable; read at each spawn.
   */
  thalposAutostart: boolean
  /** Remote approvals: notify a phone when a session blocks, and accept the
   * answer back. Opt-in; a project can only restrict it, never enable it. */
  mobileApprovals: boolean
  /** Confirmation level for supervisor-initiated spawns (PLAN TS4). */
  supervisorSpawnMode: SupervisorSpawnMode
  /** Spawn the Home supervisor on the first visit of a run; off leaves only the manual start button. */
  startSupervisorOnLaunch: boolean
  /** Live-session ceiling for agent-initiated spawns (deck-control); operator gestures are not capped. */
  agentSpawnCap: number
  /** Context sizes past which the lead is alerted, in tokens. */
  contextAlertThresholds: import('./context-thresholds').ContextThresholds
  /** File types Ctrl/Cmd+click on a terminal link may launch (dot-prefixed, lower case). */
  linkOpenExtensions: string[]
  /** Never launched by a terminal link: a bare name matches any path segment, a `~/` or absolute path matches that file or directory and what is under it. */
  linkOpenExclusions: string[]
  /** Gate for the peer-join announcement broadcast; default 'off'. */
  joinAnnounceLevel: JoinAnnounceLevel
  /** Show the floating "?" help-assistant button (PLAN C9). */
  helpButton: boolean
  /** Normalize Claude Code hard-wrapped terminal selections before copying. */
  normalizeTerminalCopy: boolean
  /**
   * Inference target of the help assistant AND the resume digest (lot A):
   * any provider of the unified catalog (frontier CLI or local endpoint).
   * Default: claude/haiku (cheap + fast).
   */
  helpTarget: import('./graph').ModelTarget
  /** Inference target of the roadmap context wand (was pinned haiku, C21). */
  wandTarget: import('./graph').ModelTarget
  /** Last URL loaded in the embedded browser view (PLAN D1); restored on open. */
  browserUrl: string
  /**
   * Pinned models of the unified pickers (C29), as `providerId:modelId` keys
   * in pin order. Favorites of vanished providers are kept (they come back).
   */
  modelFavorites: string[]
  /**
   * Roles the operator added through the create menu's "Other…" entry (card
   * a2f61172), on top of the app's built-in list (shared/role.ts). Lives in the
   * operator-GLOBAL config, never in a project file: a role is an operator
   * gesture, and a cloned repo must not be able to suggest one.
   */
  roleChoices: string[]
  /** OpenAI-compatible local endpoints (Ollama, LiteLLM…) added in Settings (C29). */
  localProviders: import('./models').LocalProviderConfig[]
  /**
   * Guard-rule toggle keys the operator switched OFF: `kory/<id>`,
   * `user/<id>`, `repo/<project_key>/<id>`. A list of DISABLED keys, so a
   * rule added later, in any source, is active by default. Sanitized main-side
   * (store.ts, setConfig); change it through `rulesSetEnabled`.
   */
  ttsrDisabled: string[]
}

export interface SessionSkillAddendum {
  start: string
  end: string
  stop: string
}

export interface SessionSkillStorage {
  mode: 'kory' | 'custom'
  instructions: string
}

export type SessionSkillMoment = 'start' | 'end' | 'stop'
export type SessionSkillStopMode = 'soft' | 'hard'

/** Why a tile cannot run the Skills sequences, in the order the conditions are checked. */
export type SkillIneligibility = 'not-claude' | 'sandbox' | 'not-lead' | 'no-lead-plugin' | 'no-signals'
export type SkillEligibility = { eligible: true } | { eligible: false; reason: SkillIneligibility }

/**
 * Why an injection was refused whole -- neither the pre-paste Escape nor the
 * paste was written. 'refused-modal': the screen looks like a dialog where both
 * gestures are destructive. 'screen-unavailable': there is no screen to
 * inspect. 'needs-attention' and 'rate-limited': the tile's runtime flags say
 * the agent is waiting on the operator or on its quota.
 */
export type InjectRefusal = 'refused-modal' | 'screen-unavailable' | 'needs-attention' | 'rate-limited'

export type DirectiveOutcome = 'written' | 'no-terminal' | 'busy-timeout' | InjectRefusal

export type SequenceInjectionRefusal = Exclude<DirectiveOutcome, 'written'>

export type SequenceStopReason =
  | 'empty-plan'
  | 'unknown-command'
  | 'dialogue-command'
  | 'bad-nonce'
  | 'step-too-long'
  | 'bad-args'
  | `injection-${SequenceInjectionRefusal}`
  | 'no-command-run'
  | 'no-turn-start'
  | 'foreign-command'
  | 'foreign-turn'
  | 'unexpected-turn'
  | 'turn-overlap'
  | 'turn-mismatch'
  | 'turn-aborted'
  | 'turn-refused'
  | 'turn-error'
  | 'compact-failed'
  | 'session-ended'
  | 'seq-gap'
  | 'seq-regressed'
  | 'signal-refused'
  | 'source-changed'
  | 'step-mismatch'
  | 'quiescence-unknown'
  | 'operator-cancelled'
  | 'revoked'

/** Progress of the Skills sequence of one tile; carries no command text. */
export interface SessionSequenceView {
  tileId: string
  /** The tile's `spawnGeneration` when the sequence started: a view of an older spawn is not the new tile's. */
  spawnGeneration: number
  moment: SessionSkillMoment
  /** The stop mode of a `stop` sequence; absent on `start` and `end`. */
  mode?: SessionSkillStopMode
  /** The step in flight, or the next one while waiting; the step count once done. */
  step: number
  total: number
  phase: 'running' | 'waiting-background' | 'done' | 'stopped'
  /** The background task count the sequence waits on; null otherwise. */
  background: number | null
  /** Why the sequence stopped; null while it runs or when it is done. */
  reason: SequenceStopReason | null
  /** Unique per sequence run in this Deck run: a dismissed view is refused by it, never by its phase, since a run can stop without ever running. */
  run: number
  /** Directives queued behind this sequence, oldest first; each leaves the list when its own turn starts. */
  waitingDirectives: SequenceWaitingDirective[]
}

/** A directive name, never its typed text: a compact prompt stays in the main process. */
export type SequenceWaitingDirective = RoadmapDirective | 'clear_reload' | 'keep_warm' | 'keep_warm_stop'

export type SessionSkillRefusal =
  | 'bad-request'
  | 'unknown-tile'
  | 'not-eligible'
  | 'settings-unreadable'
  | 'command-refused'
  | 'bad-plan'
  | 'no-source'
  | 'sequence-active'

/** `detail` names a rule or a tile condition, never a command line. */
export type SessionSkillRunResult = { status: 'started' } | { status: 'refused'; reason: SessionSkillRefusal; detail?: string }

/** Slash command lines (`/name [args]`) the Deck types around the native skill of each moment. */
export interface SessionSkillCommands {
  start: string[]
  end: string[]
  stop: string[]
}

export interface SessionSkillSettings {
  version: 3
  addendum: SessionSkillAddendum
  storage: SessionSkillStorage
  commands: SessionSkillCommands
}

/** A selectable language for the settings picker: stable code + native label. */
export interface LocaleOption {
  /** Locale tag ('en', 'fr', …). */
  code: string
  /** Native display name (endonym), e.g. 'English', 'Français'. */
  label: string
}

/** Active locale + flattened translation dict, sent to the renderer. */
export interface I18nPayload {
  locale: string
  dict: Record<string, string>
  /** Languages offered in Settings, derived from the present locale files. */
  available: LocaleOption[]
}

/**
 * Launch config shapes for the IPC contract. Structurally identical to the ones
 * in main/launch-config.ts (kept separate so that module stays import-free for
 * its bun unit tests). Keep the two in sync.
 */
export interface LaunchPreset {
  label: string
  args: string
  prompt?: string
}

/** One selectable Anthropic model for the create dropdown. `id` feeds `--model`. */
export interface ModelOption {
  /** Value passed to `--model` (alias like 'opus' or a full model id). */
  id: string
  /** Human label shown in the dropdown. */
  label: string
}

export interface LaunchConfig {
  launchCommand: string
  presets: LaunchPreset[]
  /** Selectable models for the create dropdown (local config + built-in default). */
  models: ModelOption[]
  /** Command run in the background inside a fresh worktree (PLAN C4), e.g. "bun install". */
  worktreeInit?: string
}

export interface CreateSessionInput {
  name?: string
  cwd?: string
  /** Base command override; empty => the resolved launchCommand. */
  command?: string
  /**
   * Launch the tile through the clodex wrapper binary instead of `claude`
   * itself: the claude token of the resolved launch command is rewritten to
   * `clodex-claude`, which execs the same binary against a local
   * OpenAI-backed proxy. Re-validated MAIN-side as an enum (anything but the
   * exact string 'clodex' is ignored), so the only value a companion can send
   * is this one, and it grants nothing: the wrapper accepts every claude flag
   * and falls back to plain claude when no proxy is running, so the worst case
   * is a tile launched through a pass-through wrapper.
   */
  bridge?: 'clodex'
  /** SessionDef.clodexContextTokens; refused main-side outside 200000..872000. */
  clodexContextTokens?: number
  /** Chosen subagent (becomes `--agent <name>` and seeds the default name). */
  agent?: string
  /** Chosen model (becomes `--model <id>`). */
  model?: string
  /** Reasoning effort (`--effort <level>`); empty => unspecified. */
  effort?: string
  /** Operator-chosen role (SessionDef.role); empty/undefined => no role. */
  role?: string
  /**
   * MAIN-only (Card 3c085f1a): CLAUDE_PEERS_TOOLS allow-list (SessionDef.peerTools),
   * threaded from an embedded profile's EmbeddedAgent.peerTools by
   * deck-control.ts's spawnEntry. undefined => no restriction (see SessionDef's
   * own doc for the three-state contract this must not collapse).
   */
  peerTools?: string[]
  /** Free launch args: parsed and rendered token by token for a claude base, appended as shell text otherwise. */
  args?: string
  /** Initial prompt submitted on the fresh launch (positional arg, PLAN C2). */
  prompt?: string
  /**
   * Branch name: create a fresh worktree under <projectDir>/.worktrees and run
   * the session in it (PLAN C4). Empty/undefined = normal session. The ipc
   * layer creates the worktree and fills `worktree` before the service spawns.
   */
  worktreeBranch?: string
  /** Filled by the MAIN process after worktree creation, or sent by the renderer to adopt an existing worktree. */
  worktree?: { path: string; branch: string }
  /** MAIN-only (PLAN C5): mark the created session as the supervisor. */
  supervisor?: boolean
  /** Designate the created session as the window's team-lead (PLAN C10). */
  lead?: boolean
  /**
   * Deliberately the only channel for a team-lead deck-control bridge too:
   * there is no separate teamLeadDeckBridge marker field, and there must never
   * be one.
   * CreateSessionInput is the exact JSON shape a companion/phone client can
   * populate verbatim, and sessions:create is remote-reachable, so any boolean
   * here that grants a capability is one a remote caller can set on itself.
   * The operator-route bridge decision travels as a separate function parameter
   * instead.
   * sessions:create strips it from the renderer's request: a launch config is
   * written main-side only, since it names the MCP servers the tile loads.
   */
  mcpConfig?: string
  /**
   * MAIN-only: SessionDef.strictMcpConfig. Set only from an embedded profile;
   * it only narrows what the tile loads. sessions:create strips it from the
   * renderer's request, so a client cannot opt a tile out of saved workspaces.
   */
  strictMcpConfig?: boolean
  /**
   * SessionDef.disallowedTools. Posed by the profile or a validated saved
   * recipe; sessions:create strips it from the renderer's request. create()
   * refuses a list holding a name outside isToolNameList.
   */
  disallowedTools?: string[]
  /** MAIN-only (PLAN C8): --append-system-prompt-file path (supervisor anchor). */
  appendSystemPromptFile?: string
  /** Optional explicit colour (hex); falls back to the rotating palette. */
  color?: string
  /**
   * Operator-authored join-announce note (advanced create), broadcast to the
   * group once this session's peer_id resolves. Empty/undefined => the default
   * agent/model/effort summary is composed instead.
   */
  announce?: string
}

// ----- Roadmap (PLAN C3) -----
// Mirror of the core shared/types.ts roadmap entities (the desktop tree cannot
// import repo-root shared/, same convention as broker-client.ts). Keep in sync.

// 'directive' (CT1): a control card the Deck executes by injecting its
// `directive` command into `target_peer_ids`' terminals when it reaches the
// head of the dispatch queue. Not a work item; agents never run directives.
export type RoadmapKind = 'feature' | 'bug' | 'debt' | 'idea' | 'chore' | 'directive'
export type RoadmapPriority = 'must' | 'should' | 'could' | 'wont'
export type RoadmapLevel = 'low' | 'medium' | 'high'
export type RoadmapStatus = 'idea' | 'planned' | 'in_progress' | 'done' | 'archived'
/** The context/token-economy command a `directive` card runs (CT1, mirror of core). */
export type RoadmapDirective = 'clear' | 'compact' | 'magic_compact'
/**
 * Who the card is waiting on (mirror of core), orthogonal to status and to
 * priority. 'ready-for-agent' means specified enough for an AFK agent to take
 * as written; 'wontfix' is held consistent with priority 'wont' by refusal
 * broker-side, never derived here.
 */
export const ROADMAP_TRIAGE_ROLES = [
  'needs-triage',
  'needs-info',
  'ready-for-agent',
  'ready-for-human',
  'wontfix'
] as const
/** Derived from the list, never written twice: the validator and the type cannot drift apart. */
export type RoadmapTriage = (typeof ROADMAP_TRIAGE_ROLES)[number]

export interface RoadmapItem {
  id: string
  project_key: string
  kind: RoadmapKind
  title: string
  description: string
  rationale: string
  /** Implementation briefing for the agent picking the item up later (PLAN C20). */
  context: string
  priority: RoadmapPriority
  value: RoadmapLevel
  effort: RoadmapLevel
  status: RoadmapStatus
  /** Triage role; null while the card has never been triaged. */
  triage: RoadmapTriage | null
  tags: string[]
  depends_on: string[]
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
  /** Last real content change, ISO UTC; null when unknown (mirror of core RoadmapItem). */
  content_updated_at: string | null
  content_rev?: number
  /** Operational-state digest an atomic dispatch sends back with content_rev; absent on a broker that does not serve it. */
  dispatch_state_tag?: string
  deleted_at: string | null
  /** Dispatch-queue position (PLAN C15), 1-based; null = not queued. */
  queue: number | null
  /** Lot the card belongs to (mirror of core RoadmapItem); the broker serves a named lot's rank as null. */
  lot_id?: string | null
  /** Agent work-lock (PLAN K2): an agent is ACTIVELY working on the item. */
  locked: boolean
  /** peer_id snapshot of the lock owner; null when unlocked. */
  locked_by: string | null
  /** ISO timestamp of the lock; null when unlocked. */
  locked_at: string | null
  /**
   * Card e344fa79 lineage: the lock owner's OWN group_id -- `locked_by` alone
   * is only unique PER GROUP (peers.UNIQUE(peer_id, group_id)), so a
   * legitimate homonym peer_id registered in a different group can satisfy a
   * bare `locked_by` comparison. Mirrors root shared/types.ts's field of the
   * same name (broker.ts's rowToRoadmapItem pick-list). null when unlocked,
   * or when the row predates this column (fail-open migration state on the
   * broker's own sweep -- see matchesLockOwner in shared/roadmap-lock.ts).
   * The Deck-side consumer is desktop/src/main/idle-lock.ts's ownsIdleLock,
   * which -- unlike the broker -- fails CLOSED on null: never auto-releases
   * a lock it cannot positively attribute to its own group.
   */
  locked_group: string | null
  /** kind 'directive' (CT1): the app-executed command; null otherwise. */
  directive: RoadmapDirective | null
  /** kind 'directive' (CT1): peer_ids the command is injected into; [] otherwise. */
  target_peer_ids: string[]
  /**
   * Card edefff05: the last OPERATOR (human, via the Ed25519 credential) who
   * SIGNED a write on this card. Attribution, NOT ownership -- ownership of
   * an active work-lock stays `locked_by`/`locked_at` above. Undefined until
   * an operator signs a write on this card, and again after a stale-lock
   * sweep (releaseStaleLocks), which resets this column to NULL the same way
   * it resets locked_by. An ordinary agent's write PRESERVES the existing
   * value. A signed reorder does not stamp it (queue write, not an
   * authorship event on the card -- see handleRoadmapReorder).
   */
  operator_id?: string
  /**
   * Card c33a5968: operator-only "park" flag. Stays visible on the board;
   * every write path that would move the card toward status='in_progress' or
   * locked=true is refused broker-side while this is true. Toggling it
   * requires a signed operator write (broker-enforced) -- no Deck UI action
   * to set/clear it exists yet, this is the read-direction field only.
   */
  inactive: boolean
  /**
   * Replica-side reconciliation state against the upstream broker:
   * 'conflict' when both sides changed the content since their common base
   * and the operator has not arbitrated yet. Always 'clean' on a broker that
   * is not a replica, so every non-replica Deck renders exactly as before.
   */
  sync_state: RoadmapSyncState
  /**
   * Replica-side scope of the work-lock. 'remote' mirrors a lock held
   * upstream by a third party (the local guard then blocks local agents);
   * 'contested' means this Deck holds it locally while someone else holds it
   * upstream. null when unlocked or on a non-replica broker.
   */
  lock_scope: RoadmapLockScope | null
  /**
   * Upstream-side `"<peer_id>@<replica_id>"` holders who hold this card
   * locally while it is locked here by someone else. Visibility only, never
   * a lock guard input.
   */
  lock_contested_by: string[]
}

/** Mirror of the core RoadmapSyncState (DESIGN-OFFLINE-REPLICA §3.1). */
export type RoadmapSyncState = 'clean' | 'conflict'

/** Mirror of the core RoadmapLockScope (DESIGN-OFFLINE-REPLICA §5.1). */
export type RoadmapLockScope = 'local' | 'global' | 'contested' | 'remote' | 'release_pending'

/**
 * The sixteen columns whose divergence between a replica and its upstream IS
 * a conflict, mirroring the core ROADMAP_SYNC_CONTENT_FIELDS. `queue`, the
 * lock columns, the attribution/timestamp columns and `operator_id` are
 * deliberately absent: they travel with a card without defining its content.
 * Nothing imports the core list here, so the two are pinned equal by a
 * cross-file guard test instead of by the compiler.
 */
export const ROADMAP_SYNC_CONTENT_FIELDS = [
  'kind',
  'title',
  'description',
  'rationale',
  'context',
  'priority',
  'value',
  'effort',
  'status',
  'triage',
  'tags',
  'depends_on',
  'deleted_at',
  'directive',
  'target_peer_ids',
  'inactive'
] as const

export type RoadmapSyncContentField = (typeof ROADMAP_SYNC_CONTENT_FIELDS)[number]

/** The content snapshot the replica stores as its base and merges three ways. */
export type RoadmapSyncContent = Pick<RoadmapItem, RoadmapSyncContentField>

/** An upstream row: the item plus the two upstream revision counters. */
export type RoadmapSyncRow = RoadmapItem & {
  rev: number
  content_rev: number
}

/** Which broker the Deck is actually talking to (mirror of core RoadmapSyncMode). */
export type RoadmapSyncMode = 'local' | 'upstream' | 'replica'

/**
 * Why a replica pass reports offline: 'transport' (no HTTP response, or an
 * unclassified one -- just retry), 'stale_upstream' (404, an upstream that
 * predates replication), 'refused' (403 -- an upstream-side config gap).
 */
export type RoadmapSyncOfflineReason = 'transport' | 'stale_upstream' | 'refused'

export const ROADMAP_QUEUE_OUTBOX_REASONS = [
  'queue_rev',
  'locked_upstream',
  'mutation_reused',
  'lot_mismatch',
  'lot_closed',
  'invalid',
  'not_found',
  'forbidden'
] as const

/** A queue mutation the upstream refused (mirror of core RoadmapQueueOutboxRefusal). */
export interface RoadmapQueueOutboxRefusal {
  project_key: string
  mutation_id: string
  reason: (typeof ROADMAP_QUEUE_OUTBOX_REASONS)[number]
  /** HTTP status of the refusal. */
  status: number
  message: string
  item_id?: string
  /** ISO timestamp. */
  at: string
}

/**
 * Replication health, polled on the inbox tick. Every field beyond `mode` is
 * replica-only and optional: a non-replica broker answers `{ mode }` alone.
 */
/**
 * The replica health the RENDERER sees. Deliberately narrower than the
 * broker's own payload: no `upstream_url`. This travels on 'roadmap:sync',
 * which a paired companion receives, and the upstream broker's address is host
 * configuration -- the same thing the peersConfig channels are blocked for.
 * The host operator reads it in Settings > Broker, which is host-only.
 */
export interface RoadmapSyncStatus {
  mode: RoadmapSyncMode
  online?: boolean
  /** ISO timestamp of the last online/offline transition. */
  since?: string
  /** Set only when online === false. */
  offline_reason?: RoadmapSyncOfflineReason | null
  last_error?: string | null
  last_sync_at?: string | null
  cursor?: number
  /** Cards in sync_state 'conflict', every project. */
  conflicts?: number
  /** Cards modified locally and waiting to be pushed upstream. */
  pending_push?: number
  /**
   * Cards whose last push the upstream REFUSED with a validation error (a 4xx
   * that is not the 409 conflict): the link is up, the change is not going
   * anywhere, and `last_error` names the latest refusal. Distinct from
   * `pending_push`, which is only waiting.
   */
  refused?: number
  /**
   * Lock claims and releases the upstream refused the same way, published with
   * the same pass snapshot: a lock that never reached the upstream is a card
   * two machines can both believe they hold.
   */
  refused_locks?: number
  /** Lot facts this broker could not write or the upstream refused; absent while there is none. */
  lot_blocked_facts?: number
  /** Stored lot facts this broker cannot serve; absent while there is none. */
  lot_unreadable_facts?: number
  /** Upstream receiving offline lots only, every project. 'unreadable' is served and not understood, never "none". */
  lot_conflicts?: { open_shape: number; open_fact: number; refused: number } | 'unreadable'
  /** Replica with offline lots only; 'unreadable' as above. */
  lot_offline?: RoadmapLotOfflineView | 'unreadable'
  /** Lots holding one execution under two origins; absent while there is none, 'unreadable' as above. */
  lot_quarantine?: RoadmapLotQuarantineStatus | 'unreadable'
  /**
   * Local dispatch-queue positions overwritten by the upstream order since the
   * broker started (the queue rides with each push, but every pulled row other
   * than the exact echo of an acknowledged push takes the rank back). Cumulative
   * and monotonic, so the delta between two polls
   * is what the operator is told about -- never the lifetime total.
   */
  queue_replaced?: number
  /**
   * Queue mutations waiting for the upstream, the latest it refused, and the
   * last failure to deliver one (null once a send went through). Waiting alone
   * is the normal state between two passes; `last_failure` is what says the
   * order is not reaching the other machines.
   */
  queue_outbox?: { pending: number; refused: RoadmapQueueOutboxRefusal[]; last_failure: string | null }
  locks?: { local: number; global: number; contested: number; remote: number }
}

/** Mirror of core RoadmapLotQuarantineSource. A 'push-refused' lot takes sends, the two others take no new work. */
export type RoadmapLotQuarantineSource = 'pull' | 'push-refused' | 'startup'

/** Mirror of core RoadmapLotQuarantineStatus. */
export interface RoadmapLotQuarantineStatus {
  /** Every quarantined lot, of which `lots` names the first ones. */
  total: number
  lots: { project_key: string; lot_id: string; source: RoadmapLotQuarantineSource }[]
}

/** Mirror of core RoadmapQueueBlockCode. */
export type RoadmapQueueBlockCode =
  | 'lot_delta_invalid'
  | 'lot_delta_too_large'
  | 'lot_directive'
  | 'lot_unknown_card'
  | 'lot_conflict_too_wide'
  | 'mutation_reused'
  | 'receipt_unreadable'
  | 'replay_failed'

/** Mirror of core RoadmapLotResolutionRefusalCode. */
export type RoadmapLotResolutionRefusalCode =
  | 'lot_offline_unsupported'
  | 'lot_resolution_unproven'
  | 'lot_resolution_misbound'
  | 'lot_resolution_too_large'
  | 'lot_resolution_misrouted'
  | 'lot_resolution_invalid'
  | 'lot_resolution_reused'
  | 'lot_resolution_pending'
  | 'lot_resolution_stale'
  | 'lot_resolution_blocked'
  | 'lot_directive'
  | 'lot_conflict_unknown'
  | 'lot_conflict_merged'
  | 'lot_conflict_stale'
  | 'lot_conflict_too_wide'

/** Mirror of core RoadmapLotOfflineStatus, each list cut beside the length the broker told. */
export interface RoadmapLotOfflineView {
  /** The open project's lots the journal writes to; absent when none was asked about, or the broker tells none. */
  unshared?: { project_key: string; lot_id: string; waiting: number; blocked: number }[]
  /** Beside `unshared`: the lots the broker counts, listed or not. */
  unshared_total?: number
  /** Beside `unshared`, when the broker cut its list: a lot it does not list is unknown. */
  unshared_truncated?: true
  /** Beside `unshared`: journal entries whose lots cannot be read, counted in no lot; absent while none. */
  unshared_unreadable?: number
  sharing: 'supported' | 'unsupported'
  blocked: { project_key: string; mutation_id: string; lot_ids: string[]; code: RoadmapQueueBlockCode }[]
  blocked_total: number
  conflicts: { project_key: string; lot_id: string; conflict_id: string }[]
  conflicts_total: number
  resolutions: {
    project_key: string
    conflict_id: string
    resolution_id: string
    state: 'pending' | 'refused'
    code: RoadmapLotResolutionRefusalCode | null
  }[]
  resolutions_total: number
}

/** One card the operator must arbitrate: the two sides plus their common base. */
export interface RoadmapSyncConflict {
  local: RoadmapItem
  remote: RoadmapSyncRow
  /** Content the two sides diverged from; null when the card had never been synced. */
  base: RoadmapSyncContent | null
}

/** Operator arbitration of one conflict (mirror of core RoadmapSyncResolution). */
export type RoadmapSyncResolution = 'remote' | 'local' | 'merge_reopen'

export type LotConflictDetailRead =
  | { kind: 'read'; input: LotConflictInput; effects: LotEffectsReading; own?: LotOwnEffectsReading; broker_id: string }
  /** A replica holding the summary alone: its principal gave no detail. */
  | { kind: 'unavailable' }
  /** The broker knows no such conflict. */
  | { kind: 'unknown' }
  | { kind: 'too_wide' }

/** `new_lot` leaves a lot closed on the principal as it is and moves the branch's open work out of it. */
export type LotResolutionChoice = { kind: 'keep' } | { kind: 'adopt'; branch: number } | { kind: 'new_lot'; branch: number }

/** What the operator was shown of a conflict. */
export interface LotResolutionSeen {
  revision: number
  facts_seq: number | null
}

/** `branch` names a branch by its identity: its index moves as the conflict does. */
export type LotProposalChoice = { kind: 'keep' } | { kind: 'adopt' | 'new_lot'; branch: string }

/** A resolution a window or a paired client proposes; the Deck operator takes it up or dismisses it. */
export interface LotProposal {
  id: string
  conflict_id: string
  choice: LotProposalChoice
  /** What the proposer was shown of the conflict. */
  seen: LotResolutionSeen
}

export type LotProposalResult = { ok: true; proposal: string } | { ok: false; code: 'invalid_request' | 'conflict_unknown' }

/** Why a resolution could not be composed from a fresh reading. */
export type LotResolutionComposeRefusal =
  | { code: 'refused_by_choices'; reasons: LotAdoptRefusal[] }
  | { code: 'read_moved' | 'nothing_closed' | 'too_large' }
  | { code: 'principal_closed'; lot_ids: string[] }
  | { code: 'card_elsewhere' | 'card_unknown'; card_ids: string[] }

/** Why the broker blocks a resolution; `unrecognised` stands for every reason this Deck does not know. */
export type LotResolutionBlockReason =
  | 'identity'
  | 'unknown_base'
  | 'remote_absent'
  | 'closed_vs_work'
  | 'name'
  | 'color'
  | 'closure'
  | 'membership'
  | 'waves'
  | 'purged'
  | 'open_execution'
  | 'open_send'
  | 'locked'
  | 'card_state'
  | 'source'
  | 'default_queue'
  | 'fact_provenance'
  | 'unrecognised'

export type LotResolutionFailure =
  | {
      ok: false
      /**
       * `no_answer`: the broker may have the decision, which the same preview sends again unchanged.
       * `preview_unknown`: the preview expired, was answered, or gave way to a newer one.
       */
      code:
        | 'invalid_request'
        | 'preview_unknown'
        | 'detail_unavailable'
        | 'detail_unknown'
        | 'detail_too_wide'
        | 'unsupported'
        | 'no_answer'
        | 'failed'
    }
  | { ok: false; code: 'composition'; refusal: LotResolutionComposeRefusal }
  | { ok: false; code: RoadmapLotResolutionRefusalCode; reasons?: LotResolutionBlockReason[]; revision?: number; merged_into?: string }
  /** The decision was refused under no code this Deck knows; `status` is the HTTP status of that answer. */
  | { ok: false; code: 'refused'; status: number }

/** A resolution as it would be signed: what each lot it changes becomes, and the purged lots it brings back. */
export type LotComposeResult =
  | {
      ok: true
      /** Names what main composed and holds: signing it takes this alone. */
      preview: string
      resolution_id: string
      seen: LotResolutionSeen
      writes: { lot_id: string; before: LotConflictSnapshot | null; after: LotConflictSnapshot }[]
      restored: { lot_id: string; members: string[] }[]
    }
  | LotResolutionFailure

export type LotResolveResult = { ok: true; outcome: 'resolved' | 'pending'; replayed: boolean } | LotResolutionFailure

/** The open lot conflicts of the Deck's project, as last read. */
export interface RoadmapLotListState {
  conflicts: { conflict_id: string; revision: number }[]
  /** False when a bound cut the reading, or when nothing was ever read. */
  complete: boolean
  /** The last read failed: `conflicts` is what an earlier one told. */
  stale?: true
}

/** Payload of the 'roadmap:sync' broadcast: replication health + this project's conflicts. */
export interface RoadmapSyncEvent {
  status: RoadmapSyncStatus
  conflicts: RoadmapSyncConflict[]
  /** The last read of the card conflicts failed: `conflicts` is what an earlier one told. */
  conflicts_stale?: true
  /** Present while the broker announces lot conflicts or offline lots. */
  lot_list?: RoadmapLotListState
  /** Name of the machine the Deck runs on; absent when the system gives none. */
  host?: string
}

/**
 * Read-only view of the claude-peers CORE config file (the one server.ts,
 * cli.ts and every non-Kory session read), for the Settings > Broker panel.
 * The bearer token is reported as a yes/no marker and never as a value.
 */
export interface PeersConfigSummary {
  /** Deployment shape this config describes, as deckBrokerMode resolves it. */
  mode: DeckBrokerMode
  /** Configured remote broker, env override included; null in local mode. */
  brokerUrl: string | null
  /** Whether a bearer token is configured. NEVER the token itself. */
  hasToken: boolean
  /** The `offline_replica` opt-in as it stands IN THE FILE. */
  offlineReplica: boolean
  /**
   * Whether THIS machine's broker answers other machines' replication
   * requests (`serve_replicas`, env override included). Read-only here: it
   * decides what the broker serves, not what this Deck consumes, and a broker
   * in replica mode never serves replicas whatever it says.
   */
  serveReplicas: boolean
  /**
   * Environment variables that override the file, so the panel can explain why
   * a control is disabled instead of silently refusing the operator's click.
   */
  forcedByEnv: {
    /** CLAUDE_PEERS_BROKER_URL is set. */
    brokerUrl: boolean
    /** CLAUDE_PEERS_OFFLINE_REPLICA is set: the checkbox cannot decide the mode. */
    offlineReplica: boolean
  }
}

/** Which deployment shape the claude-peers config describes (mirror of core BrokerMode). */
export type DeckBrokerMode = 'local' | 'remote' | 'replica'

export interface RoadmapListFilters {
  kind?: RoadmapKind
  status?: RoadmapStatus
  priority?: RoadmapPriority
  tag?: string
  include_archived?: boolean
}

/** Create (no id) or partial patch (id set); the main process stamps by='deck'. */
export interface RoadmapUpsertFields {
  id?: string
  kind?: RoadmapKind
  title?: string
  description?: string
  rationale?: string
  context?: string
  /** Compare-and-swap: any write carrying it is refused as a stale save if the card's content_rev moved. */
  expected_content_rev?: number
  priority?: RoadmapPriority
  value?: RoadmapLevel
  effort?: RoadmapLevel
  status?: RoadmapStatus
  /** Triage role; explicit null clears it back to untriaged. */
  triage?: RoadmapTriage | null
  tags?: string[]
  depends_on?: string[]
  /** kind 'directive' (CT1): the command to inject (required when kind='directive'). */
  directive?: RoadmapDirective | null
  /** kind 'directive' (CT1): the peer_ids to target. */
  target_peer_ids?: string[]
  /** Queue position (C15): positive integer to queue, null to unqueue. */
  queue?: number | null
  /** Explicit lock control (K2): false releases, true claims for the author. */
  locked?: boolean
  /** Bypass the broker's lock guard (K2); 'deck' writes never need it. */
  force?: boolean
  /**
   * Card 442084b7: operator-only park flag (see RoadmapItem.inactive's own
   * doc comment). Deliberately absent from the MCP-facing roadmap_update
   * tool schema (server.ts) -- only this Deck-signed relay carries it. The
   * `by: DECK_AUTHOR` stamp alone is not what satisfies the broker's
   * refusesInactiveToggle operator-proof requirement -- an unsigned
   * `by: 'deck'` is refused 401 upstream of that guard (broker.ts's
   * resolveRoadmapAuthor, reserved-name branch). The actual proof carrier is
   * `signedAsOperator()` (desktop/src/main/roadmap-service.ts), which
   * `upsertRoadmap` runs the whole body through before every POST -- without
   * that signer this field would 401, not silently write unsigned.
   */
  inactive?: boolean
  /** Set only by the main-process idle-lock watcher (mirror of core RoadmapChangeOrigin). */
  change_origin?: 'idle_lock_sweep'
}

/**
 * Editor-side item draft the context wand grounds its briefing on (PLAN C21).
 * Plain strings from the form -- never a saved item (the wand result itself
 * only fills the textarea; saving stays an explicit operator action).
 */
export interface RoadmapWandDraft {
  title: string
  kind: string
  description: string
  rationale: string
  /** Current content of the context textarea ('' when starting fresh). */
  context: string
  /** Replace an unmarked draft or append an addendum to a marked context. */
  mode: "replace" | "append"
}

/** An ambiguous target is unreached but remains distinct from an absent target. */
export interface UnreachedDirectiveTarget {
  peerId: string
  reason: 'no-live-target' | 'ambiguous'
}

/** Execution outcome for one directive card; it never recomputes liveness. */
export interface DirectiveDispatch {
  /** The directive card's id. */
  id: string
  /** The card's title, as journaled. */
  title: string
  /**
   * The command actually executed, or `null` when the card carried no valid
   * one and was refused before any target resolution happened. That null is
   * the discriminant for "nothing was resolved": on that path `injected` and
   * `unreached` are both empty because no bucket was ever computed, not
   * because every requested id was reached.
   */
  directive: RoadmapDirective | null
  /** The live tiles whose command was written, one entry per tile. */
  injected: { tileId: string; peerId: string }[]
  /** Requested peer_ids that reached no tile, each with its reason. */
  unreached: UnreachedDirectiveTarget[]
  /** Targets whose injection settled without writing to the terminal. */
  refused?: {
    tileId: string
    peerId: string
    reason:
      | 'refused-modal'
      | 'screen-unavailable'
      | 'needs-attention'
      | 'rate-limited'
      | 'busy-timeout'
      | 'no-terminal'
      | 'error'
  }[]
  /** Targets whose injection did not settle before the report deadline. */
  pending?: { tileId: string; peerId: string }[]
}

/** Result of a queue dispatch to the team-lead (PLAN C15). */
export interface DispatchResult {
  sent: boolean
  /** Title of the dispatched item when sent (single-item dispatch). */
  title?: string
  /**
   * Wave dispatch (roadmap card 5852c074): when the sent wave had more than
   * one non-directive member, `count` is the member count and `titles` its
   * item titles in wave order. Absent (or count === 1) for the ordinary
   * single-item dispatch, so existing single-item UI reads stay unchanged.
   */
  count?: number
  titles?: string[]
  /**
   * Why nothing was sent: 'empty-queue' | 'no-lead' | 'error', or the broker's refusal
   * ('card-changed' | 'card-locked' | 'queue-changed' | 'ineligible' | 'write-failed' | 'cancelled-before-execution'
   * | a 'lot_*' code for a named lot)
   * when `delivery` is 'not-sent', or 'unconfirmed' when it is 'unknown'.
   */
  reason?: string
  /**
   * What the broker confirmed. 'sent': cards written and announced in one commit.
   * 'not-sent': nothing was written or announced. 'unknown': the answer was lost and
   * could not be settled, the order may or may not have reached the lead; never resent.
   * Absent on the pre-atomic path (a broker without the route) and when no request was made.
   */
  delivery?: 'sent' | 'not-sent' | 'unknown'
  /**
   * Directive cards the Deck executed itself during this dispatch, one entry
   * per card whose execution resolved, in execution order. Independent of sent,
   * which only describes the announce to the team-lead.
   * A card whose execution threw is absent from this array rather than present
   * with empty lists -- an empty unreached would read as everything was
   * reached.
   */
  directives?: DirectiveDispatch[]
  /**
   * The NORMAL (announced) wave members actually tracked by this dispatch
   * (card bf76d37f), in wave order. `titles` above names them for the UI;
   * this carries their IDENTITY, which the dispatch-request outcome needs and
   * a title cannot supply. Absent when the wave announced nothing, exactly
   * like `directives` is absent when nothing was executed.
   */
  dispatched?: DispatchedWaveMember[]
  /** Pre-atomic path only: members announced to the team-lead whose card closed before the unqueue write; none of them is tracked. */
  skipped?: DispatchedWaveMember[]
  /** Cards this dispatch did not send: named by a refusal, or left out when the wave was re-read for the single retry. */
  notSent?: DispatchedWaveMember[]
  /** Cards of a delivery that stayed unknown after resolve. */
  unconfirmed?: DispatchedWaveMember[]
}

/** Identity of one announced wave member (card bf76d37f). */
export interface DispatchedWaveMember {
  id: string
  title: string
  kind: string
}

// DispatchRequest and its related types import directly from repo-root
// shared/types.ts instead of being mirrored here: they are main-side only, and
// tsconfig.node.json already lists that file, unlike the renderer-facing shapes
// this file does mirror.

/** Result of a direct assignment to one chosen peer (PLAN K6). */
export interface AssignResult {
  /** The card moved to in_progress and the peer's message is stored, confirmed by the broker. */
  sent: boolean
  /** Same meaning as DispatchResult.delivery; absent on the pre-atomic path. */
  delivery?: 'sent' | 'not-sent' | 'unknown'
  /** Why nothing was sent: the broker's refusal, 'unconfirmed', or 'error'. */
  reason?: string
  /** Pre-atomic path only: the announce was delivered but the card changed before it moved to in_progress. */
  writeSkipped?: boolean
  /**
   * Set with reason 'earlier-assignment-sent': this click sent nothing, it only
   * confirmed an earlier unconfirmed assignment of the card, which went to this peer.
   */
  earlierTo?: string
}

/** Result of an operator stop on an in_progress item (PLAN K3). */
export interface StopResult {
  /** The item was unlocked and moved back to planned. */
  stopped: boolean
  /** How the stop notice went out: coordinated by the supervisor, broadcast to the group, or not delivered (no active peer). */
  via: 'supervisor' | 'broadcast' | 'none'
  /** Why nothing was stopped; absent when stopped is true. */
  reason?: 'not-found' | 'card-changed'
}

// ----- multi-tile stop broadcast (card aaf4537d, lot 3) -----
// Wire contract shared with agent-stop.ts (main) and AgentStopControls.tsx
// (renderer, lot 4) BY VALUE -- duplicated here rather than imported from
// main/agent-stop.ts, same convention as the rest of this file (shared/
// stays free of a dependency on main/, see BUN.md "pure module" rule).
// Renaming a field here means checking both those files too.

/** pause/hard: bare ESC on the process, not idle-gated. soft: idle-gated conversation-turn injection. */
export type StopMode = 'pause' | 'soft' | 'hard'

export interface StopOutcome {
  /** Tile id. Always present -- unlike peerId, which is null until the peer registers. */
  id: string
  peerId: string | null
  /**
   * 'written' guarantees only that the pty write succeeded, not that the
   * terminal submitted it or the agent received or acted on it -- soft stop is
   * a request, not a guarantee.
   * 'refused-modal', 'screen-unavailable', 'needs-attention' and 'rate-limited'
   * are each reachable from two different guards (soft's own injectCommand
   * guard, pause's own interrupt gate); 'hard' is deliberately left ungated
   * and never produces them.
   */
  result:
    | 'interrupted'
    | 'written'
    | 'busy-timeout'
    | 'no-terminal'
    | 'error'
    | 'refused-modal'
    | 'screen-unavailable'
    | 'needs-attention'
    | 'rate-limited'
}

export interface StopReport {
  mode: StopMode
  outcomes: StopOutcome[]
  /** Requested peerIds with no SINGLE live, peer-resolved tile to stop -- absent, dormant, malformed, or matching several live tiles. Omitted when empty. */
  missing?: string[]
  /** Absent/partial in 'soft' mode: a soft stop asks, it does not touch the lock table. */
  locks: { parked?: number; released?: number; error?: string }
}

export interface StopState {
  live: number
  busy: number
  /**
   * Live tiles whose activity is 'unknown' (card f8082208): counted
   * separately from both `busy` and idle, never folded into either -- see
   * docs/DESIGN-ACTIVITY-PREDICATE.md section 5.
   */
  unknown: number
  paused: number
  parkedCards: number
}

/**
 * 'written' means `/exit` was typed and submitted, never that the tile closed:
 * with background work running, Claude Code answers with a modal and stays up.
 * 'sequence-active': a Skills sequence holds the tile, nothing was typed.
 * 'not-claude': the tile does not run Claude Code, nothing was typed.
 */
export type ExitOutcome = DirectiveOutcome | 'sequence-active' | 'not-claude' | 'error'

export interface ExitReport {
  outcomes: { id: string; name: string; result: ExitOutcome }[]
  /** Requested tile ids that are unknown, exited or the supervisor; nothing was typed into them. */
  missing: string[]
}

export interface RoadmapListResponse {
  items: RoadmapItem[]
  /**
   * Present iff the request set `with_facets: true` (card 3b0fda5f). Raw,
   * unsanitized wire shape -- only searchRoadmap()'s sanitizeFacets() reads
   * this; listRoadmap() never sets with_facets so this stays undefined there.
   */
  facets?: unknown
}

export type RoadmapDateField = 'created' | 'updated'

export type RoadmapDateFilter = { field: RoadmapDateField } & (
  | { since: string; before?: string }
  | { since?: string; before: string }
)

/** `project_key` is stamped by the main process, never sent by the renderer. */
export interface RoadmapQuery {
  kind?: RoadmapKind
  status?: RoadmapStatus
  priority?: RoadmapPriority
  tag?: string
  include_archived?: boolean
  kinds?: RoadmapKind[]
  statuses?: RoadmapStatus[]
  priorities?: RoadmapPriority[]
  efforts?: RoadmapLevel[]
  values?: RoadmapLevel[]
  triages?: RoadmapTriage[]
  tags?: string[]
  q?: string
  q_deep?: boolean
  date?: RoadmapDateFilter
  with_facets?: boolean
}

/** One value of a facet dimension and how many reference-set items carry it. */
export interface RoadmapFacetBucket {
  value: string
  count: number
}

/**
 * Mirror of the core shared/types.ts RoadmapFacets. Keep in sync. Sanitized
 * main-side (roadmap-service.ts's sanitizeFacets) as a pick-list, never a
 * spread -- see RoadmapSearchResult's `facets: RoadmapFacets | null` for why
 * this can never be optional on the wire the Deck actually consumes.
 */
export interface RoadmapFacets {
  kind: RoadmapFacetBucket[]
  priority: RoadmapFacetBucket[]
  effort: RoadmapFacetBucket[]
  value: RoadmapFacetBucket[]
  status: RoadmapFacetBucket[]
  /**
   * The only dimension whose column is NULLABLE: a never-triaged card lands in
   * no bucket, so these five counts sum to LESS than `reference_total` and the
   * difference is the untriaged population. Not a bucket, because the broker
   * refuses a `triages` value outside the enum.
   */
  triage: RoadmapFacetBucket[]
  tags: RoadmapFacetBucket[]
  reference_total: number
}

/**
 * `facets` is `RoadmapFacets | null`, deliberately never optional/undefined:
 * a newer Deck talking to an older, not-yet-upgraded broker on a shared
 * deployment is a real scenario, and the filter panel must be able to tell
 * "0 cards match" (a real zero-count bucket) apart from "the broker didn't
 * send counters at all" (render without a counter, never a false "(0)").
 */
export interface RoadmapSearchResult {
  items: RoadmapItem[]
  facets: RoadmapFacets | null
}
export interface RoadmapUpsertResponse {
  item: RoadmapItem
}
export interface RoadmapContextAppendResponse {
  item: RoadmapItem
}
export interface RoadmapArchiveResponse {
  item: RoadmapItem
}
/** Atomic queue rewrite (Workflow lane): the queued items after, in order. */
export interface RoadmapReorderResponse {
  items: RoadmapItem[]
}

export interface RoadmapLot {
  /** Unique within its project; two lots may share a name. */
  id: string
  project_key: string
  name: string
  created_by: string
  /** ISO 8601 UTC. */
  created_at: string
  /** ISO 8601 UTC; null while the lot is open. */
  closed_at: string | null
  /** Palette slot, 0 to 7; null once the lot is closed. */
  color: number | null
}

export interface RoadmapLotExecutionView {
  epoch: number
  state: 'running' | 'interrupted'
  group_id: string
  controller_peer_id: string
  started_at: string
  interrupted_at: string | null
  interrupted_reason: string | null
  /** This operator holds it, from this window or another. */
  own: boolean
}

export interface RoadmapLotOpenSend {
  card_id: string
  /** 0 on the default queue. */
  epoch: number
  mode: 'wave' | 'assign'
  target_peer_id: string
  sent_at: string
  claimed_at: string | null
  /** This operator sent it. */
  own: boolean
}

export interface RoadmapLotQueuedCard {
  card_id: string
  queue: number
  content_rev: number
  dispatch_state_tag: string
}

export interface RoadmapLotState {
  lot_id: string
  closed_epoch: number
  execution: RoadmapLotExecutionView | null
  open_sends: RoadmapLotOpenSend[]
  queue: RoadmapLotQueuedCard[]
  /** What an order of the lot signs; absent from a broker without the order route. */
  queue_rev?: number
  /** Absent from a broker without offline lots. */
  branches?: RoadmapLotBranches
  /** Cards still open here that the upstream of a replica holds closed. */
  done_elsewhere?: RoadmapLotDoneElsewhere[]
}

export interface RoadmapLotDoneElsewhere {
  card_id: string
  status: 'done' | 'archived'
}

export interface RoadmapLotForeignBranch {
  execution_ref: string
  /** As its start fact declares it, unattested: shown as declared, never trusted nor filtered on. */
  origin_broker_id: string
  /** As that fact declares it, unattested and outside the digest; absent from a start that carries no readable date. */
  started_at?: string
}

/** The executions of a lot this broker cannot order; `digest` is what a confirmation signs. */
export interface RoadmapLotBranches {
  concurrent: string[]
  /** The broker's count, above the list's length when it cut the list; the same holds for the two other lists. */
  concurrent_total: number
  awaiting: string[]
  awaiting_total: number
  /** The executions of other brokers the digest names. */
  foreign: RoadmapLotForeignBranch[]
  foreign_total: number
  digest: string
  confirmed: boolean
  suspended: boolean
  /** An execution of the lot is claimed under two origins, which no confirmation lifts. */
  quarantined?: true
  /** The broker told a field this Deck does not read, so the digest cannot be confirmed here. */
  unread_fields?: true
}

/**
 * Why a lot gesture did not happen. The `lot_*` codes are the broker's;
 * 'no_lead' (no session to hand the lot to), 'branches_truncated' and
 * 'branches_unread' (the lot holds more executions, or more fields, than the
 * operator is shown), 'branches_awaiting' (an execution rests on facts the
 * broker does not hold) and 'unsupported' (the broker has no such route) are
 * the Deck's; 'failed' covers everything else, a lost answer included, after
 * which the write may or may not be committed.
 */
export type LotGestureCode =
  | 'lot_invalid_request'
  | 'lot_unauthorized'
  | 'lot_replica_read_only'
  | 'lot_unknown'
  | 'lot_unknown_card'
  | 'lot_unknown_send'
  | 'lot_closed'
  | 'lot_mismatch'
  | 'lot_directive'
  | 'lot_card_locked'
  | 'lot_card_terminal'
  | 'lot_card_inactive'
  | 'lot_queue_incomplete'
  | 'lot_queue_stale'
  | 'lot_open_send'
  | 'lot_execution_open_sends'
  | 'lot_execution_held'
  | 'lot_execution_interrupted'
  | 'lot_execution_not_started'
  | 'lot_execution_unproven'
  | 'lot_execution_grantee'
  | 'lot_execution_controller'
  | 'lot_execution_stale'
  | 'lot_execution_replica'
  | 'lot_execution_concurrent'
  | 'lot_frontier_too_wide'
  | 'lot_executions_full'
  | 'lot_broker_mismatch'
  | 'lot_quarantined'
  | 'no_lead'
  | 'branches_truncated'
  | 'branches_unread'
  | 'branches_awaiting'
  | 'unsupported'
  | 'failed'

export interface LotGestureRefusal {
  ok: false
  code: LotGestureCode
  /** The cards whose send is open, when the broker named them. */
  openCardIds?: string[]
}

export type LotGestureResult<T extends object = object> = ({ ok: true } & T) | LotGestureRefusal

/** Navigation rail views: Home (C5), Agents, Browser (D1), Files (GX6), Git (GX3), Roadmap (C3), Graph (C26), Worktrees (C6), Sandbox (SBX4), Journal (C14). */
export type DeckView =
  | 'home'
  | 'agents'
  | 'browser'
  | 'files'
  | 'git'
  | 'roadmap'
  | 'graph'
  | 'worktrees'
  | 'sandbox'
  | 'journal'

// ----- Sandbox mode (PLAN-SANDBOX SBX1–SBX5) -----

/** Container engine detected on the host (docker preferred, podman fallback). */
export type SandboxEngineName = 'docker' | 'podman'
/** ok = CLI + daemon answer; daemon-down = CLI present, Desktop/VM stopped. */
export type SandboxEngineState = 'ok' | 'daemon-down' | 'missing'
/** Rail-view container actions (main re-validates name + label on every call). */
export type SandboxContainerAction = 'start' | 'stop' | 'remove' | 'rebuild'

/**
 * Where the agents' filesystem comes from. `mount` bind-mounts the real
 * project (work lands on disk directly); `copy` mounts a throwaway host-side
 * clone instead, so the real tree is untouchable and work leaves through git.
 */
export type SandboxWorkMode = 'mount' | 'copy'

/** Operator-editable per-project sandbox settings (app-state, never the repo). */
export interface SandboxSettingsPatch {
  enabled?: boolean
  mode?: SandboxWorkMode
  ports?: number[]
  copyIgnored?: string[]
}

/**
 * Minimal glob → RegExp: `**` crosses separators, `*` and `?` do not.
 * Deliberately DUPLICATED from `globToRegExp` in
 * `desktop/src/main/sandbox-copy.ts` rather than imported: that file pulls in
 * `node:fs`/`node:path` and is main-process only, while this one is bundled
 * into the renderer too (SandboxView's client-side pre-check). Keep the two
 * bodies identical — a divergence here is exactly the canonicalization-drift
 * bug that let `*.*`, `**\/**`, `?*`, `**\/*.*` and `**\\*` slip past
 * `isUnboundedGlob` while `selectCopyPaths` already treated them as whole-tree
 * matches (audit 94f8cc0c rework).
 */
export function globToRegExp(pattern: string): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` should also match zero segments (docs/**/x matches docs/x).
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      continue
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(out + '$')
}

/**
 * Expand one operator-entered glob into the RegExp set a path is tested
 * against — same normalize (trim + backslash-to-slash, so a Windows-typed
 * `**\*` means the same thing as `**\/*`) and same slash-free-glob expansion
 * (`PLAN-*.md` also matches at any depth, like `selectCopyPaths` does) that
 * the actual copy matcher applies. Duplicated in `sandbox-copy.ts` for the
 * same cross-process-boundary reason as `globToRegExp` above; the two must
 * stay in lock-step or `isUnboundedGlob` below drifts from what
 * `selectCopyPaths` actually selects again.
 */
function expandCopyGlob(glob: string): RegExp[] {
  const g = glob.trim().replace(/\\/g, '/')
  if (!g) return []
  return (g.includes('/') ? [g] : [g, `**/${g}`]).map(globToRegExp)
}

/**
 * Ordinary-file witnesses: a root file, a nested file, a deeply-nested file.
 * A glob matching ALL of these constrains the file name not at all — it is
 * equivalent to a whole-tree match.
 */
const UNBOUNDED_WITNESS_PATHS: readonly string[] = ['README.md', 'src/app.ts', 'a/b/c/deep.txt']

/**
 * Dotfile witnesses at the same three depths. `.*` matches none of the
 * ordinary witnesses above (no ordinary file starts with a literal dot) but
 * sweeps every one of these — an unconstrained secret-shaped class of its
 * own (`.env`, `.aws/credentials`, `.ssh/id_rsa`), checked as an alternative
 * "everything" rather than folded into the ordinary set above.
 */
const UNBOUNDED_DOTFILE_WITNESS_PATHS: readonly string[] = ['.hidden', 'src/.env', 'a/b/.secret']

/**
 * Same two shapes (ordinary / dotfile) but with every FLAT (zero-nesting)
 * entry dropped. `*\/**` and `**\/*\/*` require at least one path segment of
 * nesting before they match anything, so they miss `README.md`/`.hidden`
 * above entirely and read as "bounded" against the flat sets alone --
 * despite `selectCopyPaths` pulling in every nested file in the tree under
 * them, `.secret`/`.env` included (round-2 rework, reviewer-measured against
 * a 20-file corpus: 10 matched, none named by the deny-list). Rooted globs
 * like `src/**` also require nesting but are anchored to one real directory,
 * so they correctly stay bounded against these same witnesses.
 */
const UNBOUNDED_NESTED_WITNESS_PATHS: readonly string[] = ['src/app.ts', 'a/b/c/deep.txt']
const UNBOUNDED_NESTED_DOTFILE_WITNESS_PATHS: readonly string[] = ['src/.env', 'a/b/.secret']

/**
 * True when glob, expanded exactly like selectCopyPaths would, matches every
 * witness in one of the four sets above -- equivalent to a whole-(sub)tree
 * match.
 * Derived from the matcher itself rather than a literal list of known-bad
 * strings, since a list can only ever name forms someone already thought of.
 * A widening list of witness depths, not a closed proof -- a deeper nesting
 * floor can still escape every set above. Rejected by the write path only,
 * never stripped from an already-persisted store at load time.
 */
export function isUnboundedGlob(glob: string): boolean {
  const patterns = expandCopyGlob(glob)
  if (patterns.length === 0) return false
  const matchesAll = (witnesses: readonly string[]): boolean =>
    witnesses.every((w) => patterns.some((re) => re.test(w)))
  return (
    matchesAll(UNBOUNDED_WITNESS_PATHS) ||
    matchesAll(UNBOUNDED_DOTFILE_WITNESS_PATHS) ||
    matchesAll(UNBOUNDED_NESTED_WITNESS_PATHS) ||
    matchesAll(UNBOUNDED_NESTED_DOTFILE_WITNESS_PATHS)
  )
}

/**
 * Prefix of the Error thrown by writeSandboxSettings on an unbounded glob.
 * SandboxView pre-checks with isUnboundedGlob before ever sending the patch,
 * so this rarely round-trips — but when it does (a future drift between this
 * file's copy of the matcher and sandbox-copy.ts's, or any other bypass of
 * the pre-check), it is NOT translated: patchSandbox goes through the
 * store's shared `guarded()` helper (store.ts), which reports and toasts the
 * raw `sandbox-unbounded-glob:<globs>` string before any per-field handler
 * could intercept it, unlike 'sandbox-live-sessions'/'sandbox-container-running'
 * which SandboxView's `fail()` does translate (those never go through
 * `guarded()` in the first place).
 */
export const SANDBOX_UNBOUNDED_GLOB_ERROR = 'sandbox-unbounded-glob:'

/** Result of a supervisor `deck_sandbox_exec` (output clipped main-side). */
export interface SandboxExecResponse {
  code: number
  stdout: string
  stderr: string
}

/**
 * Reserved utility-PTY id of the sandbox login terminal (SBX3). Shared so the
 * auth dialog's xterm and the main-side spawn target the same channel id;
 * never collides with session ids (those are UUIDs).
 */
export const SANDBOX_AUTH_PTY_ID = 'sandbox-auth'

/** Reserved utility-PTY id of the sandbox image build terminal (M2). */
export const SANDBOX_BUILD_PTY_ID = 'sandbox-build'

/**
 * Sandbox image tags (f29b1917) — they live here (not sandbox-command.ts,
 * which re-exports them) because the Docker view needs both to offer the
 * base <-> custom switch without duplicating the strings.
 */
export const SANDBOX_IMAGE_DEFAULT_TAG = 'koryphaios-sandbox'
export const SANDBOX_IMAGE_CUSTOM_TAG = `${SANDBOX_IMAGE_DEFAULT_TAG}-custom`

/**
 * Card 9e529177 arbitrage A10: mount-mode protection sub-policy (6e3863ef)
 * surfaced for the operator. 'not-applicable' (copy mode -- the sub-policy
 * has no meaning, workSource is an ephemeral clone) is a DISTINCT state from
 * 'applied' with `appliedCount: 0` (mount mode, nothing matched) -- modeled
 * here so the renderer can never conflate "sans objet en mode copie" with
 * "0 chemin protégé". `skipped` is operator-only (paths NOT protected): the
 * agent-facing renderProtectionNotice() text must never carry this, by
 * design (sandbox-protect.ts) -- only the human sees what was skipped.
 */
export type SandboxProtectionStatus =
  | { status: 'not-applicable' }
  | { status: 'applied'; appliedCount: number; skipped: { rel: string; reason: string }[] }

/** `reveal` shows the target in the file manager; `open` launches its default app (files only). */
export type LinkIntent = 'reveal' | 'open'
export type LinkRefusal = 'invalid' | 'network-path' | 'not-found' | 'not-allowed' | 'failed'
export type LinkOutcome = { ok: true } | { ok: false; reason: LinkRefusal }
/** `busy`: another preview of this window is still being read; `unavailable`: no image to show, whatever the cause. */
export type ImagePreviewResult =
  | { ok: true; dataUrl: string; width: number; height: number }
  | { ok: false; reason: 'unavailable' | 'busy' }

/** Full sandbox state of THIS window's project (Docker rail view + gates). */
export interface SandboxStatus {
  engine: SandboxEngineName | null
  engineState: SandboxEngineState
  engineVersion: string | null
  /** Operator toggle for this project (sandbox.json, never a repo file). */
  enabled: boolean
  /** Bind-mount the real project, or mount an ephemeral clone (M3). */
  mode: SandboxWorkMode
  /** Deterministic kory-sbx-<hash12> container of this project. */
  containerName: string
  containerState: 'running' | 'stopped' | 'missing'
  /** Credentials present in the shared auth volume; null = cannot probe. */
  authed: boolean | null
  image: string
  /** Image found locally; null = not probed yet (engine down). */
  imagePresent: boolean | null
  /** Ports published at create (127.0.0.1 only); rebuild to apply changes. */
  ports: number[]
  /**
   * Globs selecting extra files duplicated into the clone on top of the
   * tracked ones (copy mode) -- matches any file under the project root,
   * not only ones actually gitignored.
   */
  copyIgnored: string[]
  /** Host path of the ephemeral clone, or null outside copy mode. */
  copyDir: string | null
  /** Configured globs that matched no file (typo surfacing). */
  copyUnmatched: string[]
  /**
   * Matched files (or, for a glob whose whole target is a walk-skipped bulk
   * dir, the glob text itself) blocked by the copy deny-list -- distinct
   * from copyUnmatched: a refusal, not a typo. Render as a count, not a raw
   * dump: an unbounded glob can list a very large number of entries.
   */
  denied: string[]
  /** Operator-config entries projected into the container, or null. */
  projection: string | null
  /**
   * False once the operator removes the projection: the global config is
   * scrubbed from the container and stops being copied at start.
   * Generate re-enables it.
   */
  projectionEnabled: boolean
  /**
   * Entry names present in ~/.claude/sandbox-overrides (the overlay wins over
   * the host copy at projection time). Host-side state, live even with no
   * container: this is what tells the Docker view "Generate" actually wrote
   * something -- `projection` above only changes at the NEXT container start.
   */
  overlay: string[]
  /** Projected hooks that cannot run in the Linux container + stray overrides. */
  hookWarnings: string[]
  /** Broker reachable FROM the container (real curl probe); null = unknown. */
  brokerBridge: boolean | null
  /** kory-roadmap registered in the user scope of the container's CLI; null = unknown. */
  roadmapMcp: boolean | null
  /** Days between this container's creation and a NEWER image, else null. */
  driftDays: number | null
  busy: boolean
  /** Card 9e529177: mount-mode protection sub-policy state, see SandboxProtectionStatus. */
  protection: SandboxProtectionStatus
  /**
   * A closed, cumulable set of reasons rather than a single boolean or
   * free-form string: a generic message would let an operator read a false,
   * low-urgency cause off an actual security incident.
   * Both reasons can be true at once on the same old container; the view
   * renders one line per reason present. Empty when no rebuild is needed,
   * always empty when no container exists yet.
   */
  rebuildReasons: SandboxRebuildReason[]
  /** Last lifecycle error, operator-readable, or null. */
  error: string | null
}

/**
 * Card e35b2791 round 2: 'missing-protection-binds' = the mount-mode `:ro`
 * protection plan (card 9e529177) has paths the container's Mounts don't
 * carry read-only yet. 'shared-run-dir' = the container's `/kory-run` mount
 * still points at the pre-e35b2791 directory shared read-write by every
 * sandboxed project on the machine (card e35b2791's own fix). A closed union
 * on purpose -- a free-form string would end up constructed at one call site
 * and read/compared at another, drifting silently.
 */
export type SandboxRebuildReason = 'missing-protection-binds' | 'shared-run-dir'

/** One kory-sbx container in the cross-project rail listing. */
export interface SandboxContainerInfo {
  name: string
  /** Raw engine state (running / exited / created…). */
  state: string
  image: string
  /** Engine-reported age ("2 days ago"), display only. */
  age: string
  /** Host project dir from the kory.project label. */
  project: string
  /** True for THIS window's project container. */
  current: boolean
}

// ----- Embedded browser (PLAN D1, experimental) -----

/**
 * One candidate CSS selector for a picked element, best-first. `qa` = test
 * attribute ([data-testid=…] and friends), `id` = #id, `css` = structural path.
 */
export interface ElementSelector {
  type: 'qa' | 'attr' | 'id' | 'css'
  value: string
}

/**
 * Payload sent by the webview guest preload (browser-inspect.ts) over
 * `ipcRenderer.sendToHost('deck:element-selected', …)` when the operator picks
 * a DOM element in inspect mode. Composed into a prompt for the paired agent.
 * The same shape travels over the design endpoint (D2b) when the pick comes
 * from an EXTERNAL app running the deck-design client script.
 */
export interface ElementPick {
  tagName: string
  id: string
  classes: string[]
  /** Trimmed innerText, capped (guest side) to keep prompts small. */
  text: string
  /** Candidate selectors, best-first; [0] feeds the prompt. */
  selectors: ElementSelector[]
  /** Rendered size in CSS px at pick time. */
  width: number
  height: number
  pageUrl: string
  // ----- Enriched context (Chantier OD1, DESIGN-ORCA-DOOP-ADOPTION.md §3.1).
  // All OPTIONAL: an older external deck-design.js bundle (pre-OD1) posts a
  // pick without these, and both consumers (BrowserView/App prompt
  // composition, design-endpoint's sanitizePick) must keep working on their
  // absence -- never defaulted to an empty object/array, stays undefined.
  /** Viewport CSS px at pick time, rounded. */
  x?: number
  y?: number
  /** True when `position: fixed|sticky` anywhere in the element's ancestry. */
  isFixed?: boolean
  /** Explicit `role` attribute; omitted (not '') when absent. */
  role?: string
  /** aria-label > aria-labelledby (resolved) > alt > title, first non-empty, trimmed, capped. */
  accessibleName?: string
  /** Allowlisted attributes only (PICK_ATTRIBUTE_ALLOWLIST + aria-*), values capped/redacted. */
  attributes?: Record<string, string>
  /** Computed styles, filtered of their default values -- signal only. */
  styles?: Record<string, string>
  /** outerHTML, capped; omitted entirely (not truncated) when it contains a secret. */
  html?: string
  /** Trimmed text of nearby sibling elements. */
  nearbyText?: string[]
  /** Readable ancestor labels, outermost first. */
  ancestors?: string[]
  // Both optional for the same reasons noted above, plus a third: React 19
  // drops its dev-only fiber debug metadata entirely, so even a dev build of a
  // React 19+ app yields neither field.
  // Absent outside React, in a production build, or on React 19+ is the
  // expected common case, never an error.
  reactComponents?: string
  /** `path/to/Component.tsx:42:7`, from React's dev-only debug source metadata. */
  sourceFile?: string
}

/** An external-app pick forwarded by the design endpoint (PLAN D2b). */
export interface DesignPickEvent {
  /** Free-text app label sent by the client script ('' when omitted). */
  source: string
  pick: ElementPick
}

// ----- Annotate review (Chantier OD5, DESIGN-ORCA-DOOP-ADOPTION.md §3.5) -----
// One pick = one prompt, generalized to a REVIEW: the operator pins up to
// PICK_BUDGET.annotationsMaxPerPage elements, each with its own comment +
// intent + priority, then sends ONE structured Design Feedback message
// (shared/pick-prompt.ts's formatAnnotationsReport). Mirror of orca's
// BrowserAnnotationIntent/Priority (MIT, shared/browser-grab-types.ts) --
// values travel in the report text verbatim (agent-facing), only their UI
// labels go through i18n.

/** What the operator wants done with the pinned element. */
export type PickAnnotationIntent = 'fix' | 'change' | 'question' | 'approve'

/** How urgent the annotation is. */
export type PickAnnotationPriority = 'blocking' | 'important' | 'suggestion'

/**
 * A region of the page the operator DREW over in draw mode (one completed
 * stroke), in viewport CSS px at draw time: the stroke's bounding box. Unlike
 * an ElementPick it names no DOM node -- the agent gets bounds, the tool, and
 * the cropped screenshot with the stroke burned in.
 */
export interface PickRegion {
  x: number
  y: number
  width: number
  height: number
  /** Stroke tool that produced the region. */
  tool: 'freehand' | 'circle'
  /** Sanitized page URL at draw time (sanitizePickUrl). */
  pageUrl: string
  /** Guest window scroll at pin time (web mode); absent on older regions and in window mode. */
  scrollX?: number
  scrollY?: number
}

/**
 * One pinned item of an in-progress design review, editable in the panel
 * until sent or discarded. Its TARGET is exactly one of `pick` (an element
 * from inspect mode) or `region` (a stroke from draw mode); both optional at
 * the type level because a persisted review written by an older build only
 * knows `pick`, and the loader validates the exactly-one invariant. Consumers
 * read the target through `annotationLabel` / the report composer in
 * shared/pick-prompt.ts, never by assuming `pick` is there.
 */
export interface PickAnnotation {
  id: string
  comment: string
  intent: PickAnnotationIntent
  priority: PickAnnotationPriority
  /** The pinned element (inspect mode). Exactly one of `pick` / `region`. */
  pick?: ElementPick
  /** The drawn region (draw mode). Exactly one of `pick` / `region`. */
  region?: PickRegion
  /** Best-effort auto screenshot path (captureElementShot for an element, the stroke crop for a region); absent on failure. */
  screenshotPath?: string
}

/**
 * Operator context attached to ONE single pick through the pick-context
 * dialog (the modal that opens after a click in inspect mode). `comment` may
 * be empty; `intent`/`priority` are absent unless the operator chose them, so
 * a dialog sent untouched yields exactly the pre-dialog prompt.
 */
export interface PickNote {
  comment: string
  intent?: PickAnnotationIntent
  priority?: PickAnnotationPriority
}

/**
 * Persisted design-review draft (main/review-state-service.ts): the embedded
 * browser's pending PickAnnotation[] survive a window reload or app restart.
 * Defined here (not in the main-process service) so the renderer can type
 * loadReview()/saveReview() without importing main code -- the service
 * re-exports both symbols for its own (main-side) callers and tests.
 */
export const REVIEW_STATE_VERSION = 1

export interface PersistedReview {
  version: 1
  pageUrl: string
  annotations: PickAnnotation[]
}

/** One capturable OS window/screen for the browser view's Window mode (D2a). */
export interface WindowSource {
  id: string
  name: string
  /** Small preview (PNG data URL) for the picker. */
  thumbnail: string
}

// ----- Broker reachability (PLAN O5) -----
// Mirror of main/broker-client.ts BrokerStatusEvent (kept import-free).

export interface BrokerStatusEvent {
  up: boolean
  /** Epoch ms of the last up/down transition. */
  since: number
  /** Message of the failure that opened the outage (null while up). */
  lastError: string | null
  /** The operator stopped the local broker on purpose; stopped_at is null when the marker is unreadable. */
  manualStop: BrokerManualStop | null
}

export interface BrokerManualStop {
  stopped_at: string | null
}

/** Outcome of the banner's Start button; the error is already in the journal. */
export type BrokerStartResult = { ok: true } | { ok: false; error: string }

export type OperatorTrustState =
  | 'unknown'
  | 'compatible'
  | 'unconfigured'
  | 'not-trusted'
  | 'incompatible'
  | 'identity-unreadable'
  | 'invalid'
  | 'unreachable'

export interface OperatorTrustStatusEvent {
  state: OperatorTrustState
  fingerprint?: string
}

/**
 * Whether the host Claude CLI has kory-roadmap in its user scope. Only
 * 'missing' and 'wrong-scope' are shown to the operator; 'unknown' is a probe
 * that could not tell (CLI absent, no answer in time) and stays in the journal.
 */
export type HostRoadmapMcpStatus = 'registered' | 'wrong-scope' | 'missing' | 'unknown'

// ----- Activity journal (PLAN C14) -----
// Mirror of main/journal.ts shapes (kept import-free for bun tests).

export type JournalKind =
  | 'session'
  | 'quota'
  | 'attention'
  | 'worktree'
  | 'announce'
  | 'dispatch'
  | 'review'
  | 'checkpoint'
  | 'graph'
  | 'error'

export interface JournalEntry {
  id: number
  /** Epoch ms. */
  at: number
  kind: JournalKind
  text: string
}

/** One row of the Worktrees view (PLAN C6): git state + attached session. */
export interface WorktreeRow {
  path: string
  branch: string | null
  /** The repo's main working tree (never removable from the Deck). */
  main: boolean
  /** Uncommitted changes count. */
  dirty: number
  /** Last commit "subject (relative date)", or null. */
  lastCommit: string | null
  /** Live Deck session running in this worktree, if any (orphan otherwise). */
  sessionId: string | null
  sessionName: string | null
}

// ----- Diff / review (PLAN C13) -----
// Mirror of main/diff-service.ts shapes (that module stays import-free for its
// bun unit tests). Keep in sync.

export interface DiffFile {
  path: string
  /** Added lines; null for binary and untracked files. */
  additions: number | null
  deletions: number | null
  untracked: boolean
}

export interface SessionDiff {
  /** Working tree vs HEAD + untracked files. */
  uncommitted: DiffFile[]
  /** Commits of the branch vs `base` (merge-base); null when no base. */
  branch: DiffFile[] | null
  base: string | null
  /** Raw unified diff, capped (see truncated). */
  text: string
  truncated: boolean
}

/** Unified diff of a single file (PLAN GX1). */
export interface FileDiff {
  path: string
  text: string
  truncated: boolean
}

// ----- File explorer (PLAN GX4/GX5) -----
// Mirror of main/explorer-service.ts shapes (that module stays import-free
// for its bun unit tests). Keep in sync.

/** One browsable root of the 📁 view (project dir, worktree or session cwd). */
export interface ExplorerRoot {
  path: string
  label: string
  main: boolean
}

export interface ExplorerEntry {
  name: string
  dir: boolean
  /** Byte size (0 for directories). */
  size: number
}

export interface ExplorerFile {
  /** UTF-8 content, '' for binary files, capped main-side. */
  content: string
  truncated: boolean
  binary: boolean
  size: number
}

/** One question/answer pair of the help popup (replayed for continuity, C9). */
export interface HelpExchange {
  question: string
  answer: string
}

/**
 * Code selection attached to a help question or a roadmap draft (PLAN GX7):
 * what the operator selected in the Files viewer. Travels to the assistant
 * through the SYSTEM side (context file), never the command line.
 */
export interface HelpSelection {
  /** Root-relative path of the viewed file. */
  file: string
  startLine: number
  endLine: number
  text: string
}

/**
 * One message an agent sent to the reserved 'operator' peer (PLAN C12), drained
 * from the broker by the main-process poll and pushed to the renderer inbox.
 */
export interface InboxMessage {
  /** Broker message id (unique, monotonic — safe as a React key). */
  id: number
  /** Sender peer_id snapshot ('<gone>' when the peer row was purged). */
  from: string
  text: string
  /** ISO timestamp (broker sent_at). */
  sentAt: string
}

/**
 * Result of a Courrier reply. 'already-replied' is this operator's own earlier
 * reply, 'closed' an entry closed without an answer, 'settled' any other
 * terminal state of the entry.
 */
export type InboxReplyOutcome = 'sent' | 'already-replied' | 'closed' | 'settled' | 'author-gone' | 'unavailable'

/**
 * Unified Courrier entry (ask_operator lot, Etape A): the three families the
 * inbox panel renders are STRUCTURALLY distinct, not flagged by a boolean —
 * `kind` discriminates a plain peer message (repliable, uncorrelated,
 * `onInboxMessages`/'inbox:new'), a non-repliable event (no recipient, no
 * current producer yet), and a correlated blocking question whose answer
 * unblocks a waiting agent (`onPendingApprovals`/'approvals:pending'). The
 * union is a client-side (renderer) merge of two independent wire channels —
 * neither channel carries this shape itself.
 */
export type InboxEntry =
  | { kind: 'message'; message: InboxMessage }
  | { kind: 'event'; id: string; text: string; at: string }
  | { kind: 'approval'; approval: Approval }
  | { kind: 'closed-question'; approval: Approval }

/** Business state of one message entry of the run, as the broker's registry reports it. */
export interface InboxEntryState {
  state: 'open' | 'responded' | 'closed'
  settledAt: string | null
  closeReason?: string
  closedByAuthority?: InboxCloseAuthority
  closedByPeerId?: string | null
}

/**
 * What main holds of the run's settled entries, pushed whole on every change.
 * 'pending': no run read has succeeded yet; 'unsupported': the broker answers
 * without entry states; 'ready': `messages` is the broker's snapshot, keyed by
 * `inboxEntryKey`.
 */
export interface InboxArchiveSnapshot {
  status: 'pending' | 'unsupported' | 'ready'
  messages: Record<string, InboxEntryState>
  closedQuestions: Approval[]
}

/**
 * The subset of InboxEntry an ACK is meaningful for. Acknowledging a
 * blocking question would leave its agent waiting forever without ever
 * answering it, so `inboxAck` is typed to make that call SITE unrepresentable
 * (a TS error, not a runtime guard) rather than merely absent from the UI.
 */
export type AckableInboxEntry = Extract<InboxEntry, { kind: 'message' | 'event' }>

/**
 * The three Courrier read-states (card 8fdac3dd: "trois etats, a ne surtout
 * pas fondre en deux"). All three are durable across a Deck restart: an
 * entry absent from `inboxAckState()`'s map is 'unread' by construction (no
 * explicit 'unread' key is ever written), 'seen' means opened but not yet
 * resolved, 'acked' means dismissed. Never valid for a family-3 entry — see
 * `AckableInboxEntry`.
 */
export type InboxAckStatus = 'seen' | 'acked'

/**
 * THE single producer of the ack-state storage key (main's ipc.ts and
 * inbox-store.ts, and the renderer reading `inboxAckState()`'s map, must all
 * call this — not reimplement it). Widened past the bare broker id on
 * review: `InboxMessage.id` is an integer minted by the BROKER's own DB,
 * which can be wiped/reinstalled/swapped independently of this Deck's local
 * ack file. A key of just the id would then silently let a stale ack mask a
 * brand new message reusing a low id after a reset. `sentAt` is the
 * broker's own timestamp and is not reissued on a DB reset, so it
 * disambiguates a replayed id.
 */
export function inboxEntryKey(entry: AckableInboxEntry): string {
  // Runtime-validated, not just TS-narrowed: IPC's structured clone has no
  // type system of its own, so a hand-built payload bypassing the compiler
  // could still arrive shaped like an approval. Reject rather than fall
  // through to a garbage `evt:undefined:undefined` key.
  if (entry && entry.kind === 'message' && typeof entry.message?.id === 'number') {
    return `msg:${entry.message.sentAt}:${entry.message.id}`
  }
  if (entry && entry.kind === 'event' && typeof entry.id === 'string') {
    return `evt:${entry.at}:${entry.id}`
  }
  throw new Error('inboxEntryKey: unrecognized entry shape')
}

/**
 * One pending graph draft: an agent-escalated question parked durably on the
 * broker, waiting for the operator to open it in the graph view. Unlike the
 * inbox drain, the poll is non-destructive — a Deck restart loses nothing.
 */
export interface DeckGraphDraft {
  id: string
  from: string
  title: string
  prompt: string
  /** ISO timestamp (broker created_at). */
  createdAt: string
}

/** Result of opening a draft: the created graph doc + its pre-filled node. */
export interface GraphDraftOpenResult {
  docId: string
  nodeId: string
}

// ----- IPC channel payloads -----

export interface PtyDataEvent {
  id: string
  data: string
  /** Rank of this output in its tile; absent on a terminal whose output is not kept. */
  seq?: number
  /** Geometry of the terminal when this output was produced; set with `seq`. */
  cols?: number
  rows?: number
}

/** Output produced at one terminal geometry. */
export interface PtyReplaySegment {
  cols: number
  rows: number
  data: string
}

export interface PtyReplayPage {
  segments: PtyReplaySegment[]
  /** Rank of the last output included whole, the next call's `afterSeq`. */
  lastSeq: number
  /** Bytes already given of the output after `lastSeq`, too large for one page: the next call's `skip`. */
  skip: number
  /** Output following `afterSeq` is gone: what the viewer shows does not join this page. */
  truncated: boolean
  more: boolean
}

export interface PtyExitEvent {
  id: string
  exitCode: number
}

export interface SessionThinkingEvent {
  id: string
  /** Ternary activity state (card f8082208) -- see SessionRuntime.activity. */
  state: 'working' | 'idle' | 'unknown'
}

export interface SessionAttentionEvent {
  id: string
  waiting: boolean
  /**
   * Set when the operator dismissed the flag by hand rather than answering
   * the prompt. Consumers must NOT read `waiting: false` as "the operator
   * responded" when this is true: the remote approval, if any, is still
   * open. Mirrors AttentionEvent in main/attention.ts, which is the producer
   * side; ipc.ts rebroadcasts that same object on `session:attention`, so
   * this declaration is what carries the distinction to the renderer and to
   * the companion app.
   */
  manual?: boolean
}

export interface ApprovalNotAppliedEvent {
  /** The tile's display name. */
  tile: string
  /** The approval title the operator answered. */
  title: string
  /** Why the keystrokes were withheld. */
  reason: string
}

export interface SessionQuotaEvent {
  id: string
  /** True while at the limit screen; false when the episode ends. */
  limited: boolean
  /** Epoch ms of the announced reset, or null when unknown/cleared. */
  resetAt: number | null
  /** Set on the event fired right after the auto-continue was injected. */
  resumed?: boolean
}

/** A network interface address a companion listener may be bound to. */
export interface CompanionInterface {
  iface: string
  address: string
  /** The one the OS routing table prefers: offered first, never bound unasked. */
  isDefault: boolean
}

export interface CompanionInterfaceChoice {
  iface: string
  address: string
}

/** What the operator chose for one start; never persisted. */
export interface CompanionSelection {
  lan: CompanionInterfaceChoice
  vpn?: CompanionInterfaceChoice
}

/** `interface-lost`: the address is gone. `port-unavailable`: it is back, its port is not. */
export type CompanionEndpointState = 'listening' | 'interface-lost' | 'port-unavailable'

export interface CompanionEndpoint {
  role: 'lan' | 'vpn'
  iface: string
  url: string
  state: CompanionEndpointState
}

/** `companionStart` rejects with an Error whose message is one of these. */
export type CompanionStartError =
  | 'companion-selection-invalid'
  | 'companion-interface-unavailable'
  | 'companion-bind-failed'

/** The typed surface exposed on `window.api` by the preload script. */
/** Companion LAN bridge status, main to renderer. */
export interface CompanionInfo {
  running: boolean
  /** https origin of the served UI on the LAN endpoint; carries no secret. */
  url: string | null
  /** Name of the LAN endpoint's network interface; null when stopped. */
  lanInterface: string | null
  /** The endpoints of this arming, LAN first; empty when stopped. */
  endpoints: CompanionEndpoint[]
  /** Pairing token while armed; null once consumed or stopped. */
  pairingToken: string | null
  /**
   * SHA-256 of the served certificate, lowercase hex. `qr` carries it as the
   * endpoint's `serverCertFingerprint` so the native client pins this host.
   * Not a secret: every visitor is shown the certificate.
   */
  certFingerprint: string
  /** The v2 QR JSON (deckId, armEpoch, endpoints, token); null once the token is consumed or when stopped. */
  qr: string | null
  clients: number
}

/** `locked`: too many failed local decisions since the last arming. */
export type CompanionDecisionResult = ConfirmResult | { ok: false; reason: 'locked' }

/** Non-secret metadata for a paired companion device (Lot 2: list + revoke). */
export interface CompanionDevice {
  /** Stable, non-secret id for this run — safe to show / pass to revoke. */
  id: string
  /** Last address the device connected from. */
  addr: string
  /** When the device first paired this run (ms epoch). */
  pairedAt: number
  /** Last hello (pair or resume) from this device (ms epoch). */
  lastSeenAt: number
}

// ----- Usage limits (usage modal) -----

/** Frontier CLIs whose subscription quota gauges the usage modal can show. */
export type UsageProviderId = 'claude' | 'codex' | 'antigravity'

/**
 * One quota window gauge. `key` picks the i18n label family; `label` carries
 * provider-supplied detail (model or pool name) appended to it when present.
 */
export interface UsageWindow {
  key: 'session' | 'week' | 'week-model'
  label: string | null
  /** 0–100, already clamped main-side. */
  usedPercent: number
  /** Epoch ms of the window reset, or null when the provider omitted it. */
  resetsAt: number | null
}

/** Claude extra-usage credit block (null members = not exposed by the plan). */
export interface UsageCredits {
  enabled: boolean
  used: number | null
  limit: number | null
  utilization: number | null
}

export interface UsageProviderReport {
  provider: UsageProviderId
  /**
   * 'ok' = gauges present · 'not-connected' = CLI installed but no usable
   * credentials · 'error' = fetch failed (detail in `error`). Providers whose
   * CLI is not installed are simply absent from the snapshot.
   */
  status: 'ok' | 'not-connected' | 'error'
  plan: string | null
  windows: UsageWindow[]
  credits: UsageCredits | null
  /** True when values come from a local fallback snapshot (may be stale). */
  stale: boolean
  /** Raw detail for the 'error' status (already user-safe, no tokens). */
  error: string | null
}

export interface UsageSnapshot {
  fetchedAt: number
  providers: UsageProviderReport[]
  /**
   * Providers this app run actually drew down (live tiles + inference
   * targets) — the amphora gauge averages ITS remaining session quota over
   * these (falling back to every reporting provider when empty).
   */
  usedProviders: UsageProviderId[]
}

// ----- guard rules (TTSR): Settings > Rules, `rules:*` channels -----

/** One guard rule as listed by `rulesList`. */
export interface TtsrRuleRow {
  /** `<source>/<id>`: the name the session hook reports when the rule fires. */
  qualifiedId: string
  source: import('./ttsr-types').TtsrSource
  /**
   * Key to pass to `rulesSetEnabled`. A repo rule's key embeds its project
   * key, so the same id in two projects is two toggles.
   */
  toggleKey: string
  /** The operator's "Active" checkbox: false when `toggleKey` is in `ttsrDisabled`. */
  enabled: boolean
  /**
   * What the hook actually applies: `enabled` and, for a repo rule, its file
   * approved. Supervisor tiles apply Kory rules only, whatever this says.
   */
  active: boolean
  /** The rule as written in its file (Kory rules: read-only built-ins). */
  rule: import('./ttsr-types').TtsrRule
}

/**
 * State of a rules file. Global file: 'absent' | 'invalid' | 'valid'. Repo
 * file: 'absent' | 'invalid' | 'pending' (valid, hash not approved for this
 * project) | 'approved'. An invalid file loads NO rule at all.
 */
export type TtsrFileStatus = 'absent' | 'invalid' | 'valid' | 'pending' | 'approved'

export interface TtsrFileState {
  /** Absolute path of the file on this machine. */
  path: string
  status: TtsrFileStatus
  /** sha256 of the file bytes (the approval unit), null when absent or unreadable. */
  hash: string | null
  /** Every validation error (`status === 'invalid'`), empty otherwise. */
  errors: string[]
  /** File text as read, for the editor (kept when invalid so it can be fixed), null when absent. */
  text: string | null
  /**
   * Repo file only: hash of the approved file this project root applied
   * before, when the file on disk is no longer it (changed: `status` is
   * 'pending' or 'invalid'; deleted: 'absent'). Absent otherwise.
   */
  previousHash?: string
  /**
   * Repo file only: true when `status` is 'absent' because a file this root
   * applied was removed. The rules it held no longer apply; the UI shows the
   * removal instead of a plain "no file".
   */
  removedApproved?: boolean
}

/** One project of the live tiles, with its repo rules file. */
export interface TtsrRepoProject {
  /**
   * Canonical project root (git toplevel of the tiles' cwd). Pass it back
   * verbatim to `rulesSaveRepo` / `rulesApproveRepo`.
   */
  projectDir: string
  /** Approvals and repo toggles are keyed by it; two worktrees may share it. */
  projectKey: string
  /** Desk session ids of the tiles running in this project. */
  sessionIds: string[]
  file: TtsrFileState
  /** The file's rules when it is valid (pending or approved), [] otherwise. */
  rules: TtsrRuleRow[]
}

/** Full state of the three sources; also the payload of `onRulesChanged`. */
export interface TtsrRulesList {
  kory: TtsrRuleRow[]
  global: { file: TtsrFileState; rules: TtsrRuleRow[] }
  projects: TtsrRepoProject[]
}

/**
 * Save of a rules file. Written: its new hash, `approved` true when the rules
 * are in effect (always for the global file; a repo file saved over a pending
 * or invalid base stays pending). Refused: 'invalid' (validation or timing
 * errors), 'stale' (the file on disk is no longer the one the editor opened:
 * reload), 'pending' (the repo file on disk holds unapproved content: review
 * and approve it first), 'io' (unreadable file, unsafe path, write failure).
 */
export type TtsrSaveResult =
  | { ok: true; hash: string; approved: boolean }
  | { ok: false; reason: 'invalid' | 'stale' | 'pending' | 'io'; errors: string[] }

/**
 * Approval of a repo file. 'stale': the file changed since the hash was read
 * (re-read the list and ask again); 'invalid' / 'absent': nothing to approve.
 */
export type TtsrApproveResult = { ok: true } | { ok: false; reason: 'stale' | 'invalid' | 'absent' }

export interface TtsrTestOptions {
  /** Tool simulated; defaults to the rule's first tool, must be one of its tools. */
  tool?: import('./ttsr-types').TtsrTool
  /** Project-relative path ("desktop/src/x.ts") checked against the rule's `paths`. */
  filePath?: string
}

/**
 * Result of `rulesTest`. `ok: false`: the rule itself is invalid (same
 * validator as the files). `timedOut`: the regex exceeded the deadline on the
 * sample, a sign of catastrophic backtracking. `pathMatched` is null when no
 * `filePath` was given or the rule has no `paths`.
 */
export type TtsrTestResult =
  | { ok: false; errors: string[] }
  | { ok: true; timedOut: true }
  | {
      ok: true
      timedOut: false
      matched: boolean
      /** First match: its offset in the sample and the matched text (cut to 200 chars). */
      match: { index: number; text: string } | null
      pathMatched: boolean | null
    }

/** The dev server this Deck runs (serve.json), with the directory it was last started for. */
export interface ServeChannelState {
  status: 'idle' | 'starting' | 'ready' | 'failed' | 'stopping'
  url?: string
  port?: number
  pid?: number
  error?: string
  dir: string | null
}

export type ServeStartRefusal = 'dir' | 'sandbox' | 'config' | 'refused' | 'busy' | 'quitting' | 'failed'

/** A refusal is never reported as a start: `ok` is true only when this call launched the run. */
export type ServeChannelStartResult =
  | { ok: true; dir: string; state: ServeChannelState }
  | { ok: false; reason: ServeStartRefusal; message: string; state: ServeChannelState }

/** `exact` is false when serve.json does not exist yet and a folder above it was shown instead. */
export type ServeRevealResult = { ok: true; exact: boolean } | { ok: false; reason: 'dir' | 'outside' | 'missing' | 'failed' }

export type NotificationSoundKind = 'permission' | 'question' | 'attention'

/** Why relaunching a tile needs the operator's word: mid-turn, activity unreadable, or an answer awaited. */
export type LaunchConfirmReason = 'busy' | 'unknown' | 'attention'

export interface LaunchConfirmTile {
  id: string
  name: string
  reason: LaunchConfirmReason
}

/** The answer of a relaunch that may cut a turn: done, or nothing changed and these tiles need confirming. */
export type SessionRelaunchOutcome =
  | { status: 'done'; session: SessionRuntime }
  | { status: 'needs-confirmation'; tiles: LaunchConfirmTile[] }

export interface DeckApi {
  // sessions
  listSessions(): Promise<SessionRuntime[]>
  createSession(input: CreateSessionInput): Promise<SessionRuntime>
  removeSession(id: string): Promise<void>
  renameSession(id: string, name: string): Promise<void>
  setSessionColor(id: string, color: string): Promise<void>
  restartSession(id: string): Promise<SessionRuntime>
  /**
   * Sets the role of a session and relaunches it when live, so the new process
   * registers with it; a role empty once sanitized clears it. Rejects on an
   * unknown id, the supervisor, a tile that does not run Claude Code, a role
   * change already in progress on the tile, or a refused relaunch; resolves
   * untouched when the role is already this one. A live tile is waited on to
   * finish its turn; when it is still mid-turn at the deadline, or its
   * activity is unreadable, or it awaits an answer, nothing is changed and the
   * answer is `needs-confirmation`: call again with those tile ids in
   * `confirmedTiles` to relaunch anyway.
   */
  setSessionRole(id: string, role: string, confirmedTiles?: string[]): Promise<SessionRelaunchOutcome>
  /** Per-session quota auto-resume override (true/false); see SessionDef.autoResume. */
  setSessionAutoResume(id: string, enabled: boolean): Promise<void>
  /**
   * Manual escape hatch for a stuck "needs you" flag (attention.ts, card
   * 4f0143ff): clears SessionRuntime.needsAttention and the detector's
   * per-session buffer. No-op if the session is not currently flagged.
   */
  clearAttention(id: string): Promise<void>
  /**
   * Designate a session as the window's team-lead (unique, PLAN C10): it gets
   * the lead bridge and is relaunched, the previous lead loses its bridge and
   * is relaunched; an exited tile is not relaunched. Rejects on an unknown id,
   * the supervisor, a sandboxed or non-Claude tile, a tile with its own MCP
   * config, a lead move or role change in progress, a bridge that cannot be
   * minted, or a refused relaunch of the winner (nothing changed). A refused
   * relaunch of the previous lead rejects after the crown has moved. Resolves
   * untouched when the tile already is the lead. Both tiles are waited on to
   * finish their turn, with the same `needs-confirmation` answer and
   * `confirmedTiles` as `setSessionRole`; nothing moves before it is settled.
   */
  setLead(id: string, confirmedTiles?: string[]): Promise<SessionRelaunchOutcome>
  /** Runs the Skills sequence of one moment in a team-lead tile; says whether it started or why it was refused. `mode` is required for `stop`. */
  runSessionSkill(id: string, moment: SessionSkillMoment, mode?: SessionSkillStopMode): Promise<SessionSkillRunResult>
  /** Cancels the tile's running sequence; false when none runs. */
  cancelSessionSequence(id: string): Promise<boolean>
  /** Types the sequence's next step without waiting for background tasks; false when none runs. */
  overrideSessionQuiescence(id: string): Promise<boolean>
  setSessionLocked(id: string, locked: boolean): Promise<void>
  /** The colour the next auto-assigned session would receive (create preview). */
  peekNextColor(): Promise<string>
  /** Reorder the session list (sidebar drag-and-drop); drives sidebar + tiles. */
  reorderSessions(ids: string[]): Promise<void>
  /** "New (clear)": close all sessions and return the window to the empty state. */
  newClear(): Promise<void>

  // pty io
  ptyInput(id: string, data: string): void
  ptyResize(id: string, cols: number, rows: number): void

  // config
  getConfig(): Promise<AppConfig>
  setConfig(patch: Partial<AppConfig>): Promise<AppConfig>
  getSessionSkills(): Promise<SessionSkillSettings>
  setSessionSkills(value: SessionSkillSettings): Promise<SessionSkillSettings>
  listMods(): Promise<ChoregosMod[]>
  getThalposStatus(): Promise<ThalposStatus>
  pickDirectory(): Promise<string | null>
  /** Read-only summary of the claude-peers core config (never the token value). */
  getPeersConfig(): Promise<PeersConfigSummary>
  /**
   * Flip the `offline_replica` opt-in in the claude-peers core config file.
   * Returns the summary RE-READ from disk, so the panel shows the file and not
   * the value the renderer hoped for.
   */
  setOfflineReplica(value: boolean): Promise<PeersConfigSummary>

  // i18n
  getI18n(): Promise<I18nPayload>

  // workspaces (persistence / restore)
  listWorkspaces(): Promise<WorkspaceSummary[]>
  saveWorkspace(name?: string): Promise<WorkspaceSummary | null>
  /**
   * Card 07134c6a: widened from Promise<boolean> to a discriminated outcome
   * -- a bare boolean could not say WHY a restore did not apply, so the
   * renderer had to guess, and guessed wrong for 3 of 6 real causes.
   * `applied: true` on success; `applied: false` carries the real reason.
   */
  restoreWorkspace(id: string): Promise<import('./workspace-restore-outcome').WorkspaceRestoreOutcome>
  deleteWorkspace(id: string): Promise<void>
  currentWorkspace(): Promise<string | null>

  // create-menu data
  listAgents(): Promise<string[]>
  getLaunchConfig(): Promise<LaunchConfig>
  saveLaunchConfig(cfg: LaunchConfig): Promise<void>

  // announce (outbound megaphone): broadcast a free-text operator message to all
  // peers in the active group. Returns the number of peers it reached.
  announce(text: string): Promise<number>

  // roadmap (shared per-project backlog, PLAN C3)
  roadmapList(filters: RoadmapListFilters): Promise<RoadmapItem[]>
  /**
   * Card 3b0fda5f: the filter/search UI's plural+FTS5+facets query. Distinct
   * from roadmapList (never touched by this card -- helpSnapshot() keeps
   * calling roadmapList with an empty filter, unaffected by this addition).
   */
  roadmapSearch(query: RoadmapQuery): Promise<RoadmapSearchResult>
  roadmapUpsert(fields: RoadmapUpsertFields): Promise<RoadmapItem>
  roadmapArchive(id: string): Promise<RoadmapItem>
  /**
   * Workflow lane: atomically rewrite the dispatch queue to this id order.
   * `waves` (roadmap card 42edc88b phase 1) is optional and additive: groups
   * of `ids` sharing a queue position (a tie). Omitted by every current
   * caller -- the lane UI still derives a flat order.
   */
  roadmapReorder(ids: string[], waves?: string[][]): Promise<RoadmapItem[]>
  /** Send the first queued item to the team-lead (PLAN C15). */
  roadmapDispatch(): Promise<DispatchResult>
  // Named lots. Every one but list and state is refused to a paired companion.
  /** Every lot of the project, closed ones included; `writable` is false on a replica. */
  roadmapLotList(): Promise<LotGestureResult<{ lots: RoadmapLot[]; writable: boolean }>>
  /** A lot's execution, open sends and queue; the default queue's id is accepted. */
  roadmapLotState(lotId: string): Promise<LotGestureResult<{ state: RoadmapLotState }>>
  roadmapLotCreate(name: string): Promise<LotGestureResult<{ lot: RoadmapLot }>>
  roadmapLotRename(lotId: string, name: string): Promise<LotGestureResult<{ lot: RoadmapLot }>>
  /** Closes the lot for good; `released` are the unfinished cards that left it. */
  roadmapLotDelete(lotId: string): Promise<LotGestureResult<{ lot: RoadmapLot; released: string[] }>>
  /** All or nothing; `from` and `to` are lot ids, null standing for no lot. */
  roadmapLotMove(ids: string[], from: string | null, to: string | null): Promise<LotGestureResult<{ items: RoadmapItem[] }>>
  /** Replaces a named lot's queue (empty clears it) under the `queue_rev` read in its state. */
  roadmapLotOrder(
    lotId: string,
    waves: string[][],
    expectedQueueRev: number
  ): Promise<LotGestureResult<{ queueRev: number; items: RoadmapItem[] }>>
  /** Hands an interrupted execution to this window's lead. Sends nothing. */
  roadmapLotResume(lotId: string, expectedEpoch: number): Promise<LotGestureResult<{ epoch: number }>>
  /**
   * Ends the execution, not the lot. With open sends it answers
   * 'lot_execution_open_sends' and their cards; passing exactly those settles them.
   */
  roadmapLotCloseExecution(
    lotId: string,
    expectedEpoch: number,
    confirmCardIds?: string[]
  ): Promise<LotGestureResult<{ settled: string[] }>>
  /** Sets one card's open send aside; epoch 0 on the default queue. */
  roadmapLotRemoveSend(lotId: string, expectedEpoch: number, cardId: string): Promise<LotGestureResult<{ settled: number }>>
  /** Lets a lot go on beside the executions of other brokers; `digest` is the one of the state the operator read. */
  roadmapLotConfirmBranch(lotId: string, digest: string): Promise<LotGestureResult<{ digest: string }>>
  /** Sends the lot's head wave to the lead, starting its execution when none is open. */
  roadmapLotDispatch(lotId: string): Promise<DispatchResult>
  /** Context wand (PLAN C21): read-only haiku pass drafting the context field. */
  roadmapWand(draft: RoadmapWandDraft): Promise<string>
  /** Operator stop on an in_progress item (PLAN K3): notify agents + unlock. */
  roadmapStop(id: string): Promise<StopResult>
  /** Assign an item to one live peer via a targeted announce (PLAN K6). */
  roadmapAssign(id: string, peerId: string): Promise<AssignResult>
  /** Pick a plan file and spawn a one-shot import agent (PLAN C7). */
  importPlan(): Promise<boolean>
  /**
   * Offline replica: arbitrate ONE replication conflict. `choice` is
   * re-validated main-side against the three known resolutions before it
   * reaches the broker. Returns the card as it stands after the arbitration.
   */
  resolveRoadmapConflict(id: string, choice: RoadmapSyncResolution): Promise<RoadmapItem>
  /** The detail of one lot conflict of the Deck's project, for reading. */
  roadmapLotConflict(conflictId: string): Promise<LotConflictDetailRead>
  /** The operator's choice on a lot conflict as it would be signed; nothing is written. */
  roadmapLotResolutionCompose(conflictId: string, choice: LotResolutionChoice): Promise<LotComposeResult>
  /** Signs and sends the composition a preview names, nothing of it taken from the window. */
  roadmapLotResolve(preview: string): Promise<LotResolveResult>
  /** The replication state of the last poll that answered, null before one. */
  roadmapSyncCurrent(): Promise<RoadmapSyncEvent | null>
  /** Deposits a proposed resolution of a lot conflict the Deck knows; nothing is composed or signed. */
  roadmapLotPropose(conflictId: string, choice: LotProposalChoice, seen: LotResolutionSeen): Promise<LotProposalResult>
  /** The proposals held for the Deck's project, the one deposited longest ago first. */
  roadmapLotProposals(): Promise<LotProposal[]>
  /** Deck only; false when no proposal bears this id any more. */
  roadmapLotProposalDismiss(id: string): Promise<boolean>
  /**
   * Fleet-wide stop broadcast (card aaf4537d lot 3): pause/soft/hard every
   * live tile at once. Companion-tier 3 (trust-changing, remote-blocked).
   *
   * `peerIds` absent targets every live tile (header button); present and
   * non-empty targets only those peers (e.g. escalating soft-stop
   * stragglers to hard without also releasing cards of agents who already
   * complied); present-and-empty is refused main-side, never "everyone".
   */
  agentsStop(mode: StopMode, peerIds?: string[]): Promise<StopReport>
  /** Live/busy/paused tile counts (card aaf4537d lot 3). Companion-tier 0. */
  agentsStopState(): Promise<StopState>
  /** Types `/exit` into each listed live tile; an empty list is refused. Companion-tier 3. */
  agentsExit(tileIds: string[]): Promise<ExitReport>

  // worktrees (PLAN C4/C6)
  /** Remove a worktree dir (branch is kept; git refuses dirty trees). */
  removeWorktree(path: string): Promise<void>
  /** All worktrees of the project with git status + attached session. */
  listWorktrees(): Promise<WorktreeRow[]>
  /** Create a fresh worktree on a NEW branch (init hook runs in background). */
  createWorktree(branch: string): Promise<void>

  // activity journal (PLAN C14)
  /** Entries oldest-first; pass a kind to filter, null/undefined for all. */
  journalList(kind?: JournalKind | null): Promise<JournalEntry[]>
  /** Save the journal as plain text (save dialog); returns the path or null. */
  journalExport(): Promise<string | null>

  // error reporting (PLAN O4): renderer failures land in main.log + journal.
  reportError(scope: string, message: string): void

  // broker reachability (PLAN O5): drives the red banner.
  getBrokerStatus(): Promise<BrokerStatusEvent>
  /** Force an immediate broker poll (banner Retry button). */
  retryBroker(): Promise<void>
  /** Clear the operator's stop marker and start the loopback broker (banner Start button). */
  startBroker(): Promise<BrokerStartResult>
  onBrokerStatus(cb: (status: BrokerStatusEvent) => void): () => void
  getOperatorTrustStatus(): Promise<OperatorTrustStatusEvent>
  retryOperatorTrust(): Promise<OperatorTrustStatusEvent>
  onOperatorTrustStatus(cb: (status: OperatorTrustStatusEvent) => void): () => void
  /** Verdict of the host kory-roadmap probe; `force` re-probes unless one is already running (banner Retry). */
  hostRoadmapMcpStatus(force?: boolean): Promise<HostRoadmapMcpStatus>

  // diff / review (PLAN C13)
  /** Full diff picture of a dir (uncommitted + branch-vs-main for worktrees). */
  collectDiff(dir: string): Promise<SessionDiff>
  /** Diff of ONE repo-relative file of the dir (Git rail view, PLAN GX2). */
  collectFileDiff(dir: string, path: string): Promise<FileDiff>
  /** Spawn a one-shot review agent on the dir's diff (reports to the lead). */
  reviewDiff(dir: string): Promise<boolean>

  // file explorer (PLAN GX5): READ-ONLY, roots re-validated main-side.
  /** Browsable roots: project dir + worktrees + live session cwds. */
  explorerRoots(): Promise<ExplorerRoot[]>
  /** Entries of one directory (lazy tree; `rel` is root-relative). */
  explorerList(root: string, rel: string): Promise<ExplorerEntry[]>
  /** Read one file (capped, binary-sniffed). */
  explorerRead(root: string, rel: string): Promise<ExplorerFile>

  // guard rules (TTSR): Settings > Rules. Every write is tier 3 (never remote).
  /** The three sources, their files' state and every rule's toggle. */
  rulesList(): Promise<TtsrRulesList>
  /**
   * Flip one rule's "Active" toggle (a `TtsrRuleRow.toggleKey`); rejects a
   * malformed key. Recompiles every tile; returns the new list.
   */
  rulesSetEnabled(toggleKey: string, enabled: boolean): Promise<TtsrRulesList>
  /**
   * Validate then write the operator's global rules file (whole JSON text).
   * `expectedHash`: the file hash the editor was opened on (`null`: absent);
   * refused as 'stale' when the file on disk differs.
   */
  rulesSaveGlobal(text: string, expectedHash: string | null): Promise<TtsrSaveResult>
  /**
   * Validate then write a project's repo rules file in force
   * (`.claude/koryphaios/rules.json`, else `.claude/claude-peers/rules.json`).
   * `projectDir` is re-validated main-side (a live tile's project root or an
   * allowed work dir). `expectedHash` as for `rulesSaveGlobal`;
   * `expectedPath`: the `TtsrFileState.path` the editor was opened on, refused
   * as 'stale' when the file in force resolves elsewhere now, whatever its
   * hash. The new hash is approved in the same call only when the base was
   * absent or the file this root applies; a pending base is refused
   * ('pending'), an invalid base is overwritten but the result stays pending
   * (`approved: false`).
   */
  rulesSaveRepo(projectDir: string, text: string, expectedHash: string | null, expectedPath: string): Promise<TtsrSaveResult>
  /** Approve a pending repo file; refused unless `hash` is the file's CURRENT hash. */
  rulesApproveRepo(projectDir: string, hash: string): Promise<TtsrApproveResult>
  /**
   * Validate one rule object (the fields of a rules-file entry) and run it
   * against `sampleText` placed in the rule's field, the regex isolated in a
   * worker with a hard deadline.
   */
  rulesTest(rule: unknown, sampleText: string, opts?: TtsrTestOptions): Promise<TtsrTestResult>

  // embedded browser (PLAN D1): absolute path of the webview guest preload.
  getBrowserPreloadPath(): Promise<string>
  /** Screenshot of the browser webview (by webContents id) as a PNG data URL. */
  captureBrowser(webContentsId: number): Promise<string | null>
  /** Persist an annotated screenshot; returns the absolute file path. */
  saveAnnotation(dataUrl: string): Promise<string | null>
  /** Persist a finished REC screen recording; returns the absolute file path. */
  saveRecording(data: Uint8Array, ext: 'mp4' | 'webm'): Promise<string | null>
  /** Capturable OS windows/screens for the Window mirror mode (D2a). */
  listCaptureWindows(): Promise<WindowSource[]>
  /** Full-size still of one window/screen; null when gone. */
  captureWindow(id: string): Promise<{ dataUrl: string; title: string } | null>

  // persisted design-review draft (main/review-state-service.ts): pending
  // annotations survive a window reload / app restart. Renderer wiring
  // (load at mount, save on change) lands separately against this API.
  /** Load the persisted review, if any (absent/never-saved returns null). */
  loadReview(): Promise<PersistedReview | null>
  /** Re-validated main-side before writing (hostile input #3); throws on an invalid shape. */
  saveReview(state: PersistedReview): Promise<boolean>
  /** Delete the persisted review, if any. */
  clearReview(): Promise<void>

  // supervisor (PLAN C5): spawn (or return) the Home supervisor session.
  // 'auto' is the Home view's first visit and resolves null when the operator
  // turned startSupervisorOnLaunch off; an absent trigger is a manual start.
  ensureSupervisor(trigger?: 'auto' | 'manual'): Promise<SessionRuntime | null>

  // help assistant (PLAN C9): one throwaway `claude -p` question, view-aware.
  // `selection` (PLAN GX7): optional Files-view snippet, injected into the
  // app-composed snapshot (system side).
  askHelp(
    question: string,
    view: DeckView,
    transcript: HelpExchange[],
    selection?: HelpSelection
  ): Promise<string>
  /** Resume digest (PLAN C17): fixed prompt + globally-configured sources. */
  askDigest(): Promise<string>

  // templates (portable team recipes)
  listTemplates(): Promise<TemplateSummary[]>
  /** Full template content for the composer (PLAN C18); null when unreadable. */
  readTemplateFile(path: string): Promise<import('./template').SessionTemplate | null>
  /** Validate + write a composer-authored template; returns the path. */
  writeTemplateFile(
    name: string,
    local: boolean,
    tpl: import('./template').SessionTemplate,
    /** The file the composer opened: main re-validates it and saves back to it. */
    sourcePath?: string
  ): Promise<string>
  /** Export the current sessions as a template; `local` => project dir, else global. Returns the written path. */
  exportTemplate(name: string, local: boolean): Promise<string | null>
  /**
   * Instantiate a template by path: 'append' adds to current sessions,
   * 'replace' clears first. Returns the spawned count, or null (card
   * 96c98453) when the operator declined the shell-field approval dialog --
   * a deliberate choice, not an error; the handler THROWS for a real
   * anomaly (path outside the allowed dirs, malformed file) instead.
   */
  applyTemplate(path: string, mode: 'append' | 'replace'): Promise<number | null>
  /** Delete a template file by path. Returns true if a file was removed. */
  deleteTemplate(path: string): Promise<boolean>

  // snippets (reusable prompts, PLAN C22): project scope shadows global.
  listSnippets(): Promise<SnippetSummary[]>
  /** Write a snippet (`local` => project dir, else global). Returns the path. */
  saveSnippet(name: string, local: boolean, text: string): Promise<string>
  /** Delete a snippet file by path. Returns true if a file was removed. */
  deleteSnippet(path: string): Promise<boolean>

  // graph chat (EXPLORATION-graph-chat C23-C27), per-project, desktop-local.
  /** All graph docs of the current project, newest first. */
  graphList(): Promise<import('./graph').GraphDoc[]>
  /** Create an empty graph; returns the persisted doc. */
  graphCreate(name: string): Promise<import('./graph').GraphDoc>
  /** Delete a graph by id. Returns true if one was removed. */
  graphDelete(id: string): Promise<boolean>
  /** Validate + persist a whole doc (renderer-side edits). Returns the stamped doc. */
  graphSave(doc: import('./graph').GraphDoc): Promise<import('./graph').GraphDoc | null>
  /** Context inspector: the exact compiled context of a node. */
  graphCompile(
    graphId: string,
    nodeId: string
  ): Promise<{ system: string; prompt: string; merge: boolean }>
  /**
   * Provider catalogs for the model pickers (C29): frontier providers gated
   * on CLI detection, local providers with dynamically discovered models.
   * `refresh` re-probes the CLIs and endpoints.
   */
  modelCatalogs(refresh?: boolean): Promise<import('./models').ProviderCatalog[]>
  /**
   * Subscription usage gauges of the installed frontier CLIs (usage modal):
   * detected providers only, cached main-side; `refresh` bypasses the cache
   * and re-probes the binaries.
   */
  usageRead(refresh?: boolean): Promise<UsageSnapshot>
  /** Run inference on a user node (fan-out targets + optional battle judge). */
  graphInfer(
    graphId: string,
    req: {
      nodeId: string
      targets: import('./graph').ModelTarget[]
      battle: boolean
      judge?: import('./graph').ModelTarget
    }
  ): Promise<import('./graph').GraphDoc>
  /**
   * Open a pending graph draft: marks it opened broker-side, creates a graph
   * doc with the pre-filled (unsubmitted) prompt node, returns both ids for
   * navigation. Inference stays a manual operator action.
   */
  graphDraftOpen(draft: DeckGraphDraft): Promise<GraphDraftOpenResult>
  /** Persisted operator-inbox history (oldest first) for startup hydration. */
  inboxHistory(): Promise<InboxMessage[]>
  /**
   * Answer a pending/expired_notif blocking question as the operator (family
   * 3): claims it broker-side and delivers to the waiting agent. `false`
   * means another channel (phone/telegram/discord) won the race, not a
   * failure — mirrors the existing local-claim semantics in index.ts.
   */
  approvalReply(id: string, text: string): Promise<boolean>
  /**
   * Decline a pending/expired_notif blocking question. This IS an answer
   * (settles the ticket, unblocks the agent with a refusal).
   */
  approvalDecline(id: string): Promise<boolean>
  /**
   * Acknowledge a channel-route question: settles it as read without an
   * answer, which the agent receives as distinct from a refusal. The broker
   * refuses it on a permission or keystroke-route approval.
   */
  approvalAck(id: string): Promise<boolean>
  /**
   * Allow a pending/expired_notif 'permission' approval: mirrors
   * approvalDecline exactly (card c7df3781), the other verdict. Distinct
   * from approvalReply — the CLI's Ink chooser at a permission prompt does
   * not accept free text, so the answer must be `answerKind: 'allow'`
   * (a bare Enter, see buildKeystrokes), never the option's label text.
   */
  approvalAllow(id: string): Promise<boolean>
  /**
   * Answer a structured question (AskUserQuestion) with option labels or one
   * free text per question, keyed by the question text. Rejects when the
   * payload is malformed; `false` when another channel won the race.
   */
  approvalAnswers(id: string, answers: Record<string, string[]>): Promise<boolean>
  /**
   * Give a module-served request back to the native terminal menu, the only
   * place that offers "Yes, always" and the native question screen.
   */
  approvalHandback(id: string): Promise<boolean>
  /**
   * Reply to ONE message of this run's Courrier, addressed by its
   * (id, sentAt) key: the broker settles the entry only with the message it
   * sends, and routes it to the author instance recorded at deposit.
   */
  inboxReply(entry: { id: number; sentAt: string }, text: string): Promise<InboxReplyOutcome>
  /**
   * Persisted local state of every family 1/2 Courrier entry, keyed by the
   * same synthetic key `inboxMarkSeen`/`inboxAck` derive (see
   * `InboxAckStatus`). Read once at startup; an absent key means unread. The
   * THIRD state (seen-but-not-acked) is durable on purpose — the acceptance
   * criterion is "survives a Deck restart", not just "survives a re-render".
   */
  inboxAckState(): Promise<Record<string, InboxAckStatus>>
  /**
   * Mark a family 1/2 Courrier entry seen (viewed, still pending an ack).
   * Never downgrades an already-acked entry back to seen.
   */
  inboxMarkSeen(entry: AckableInboxEntry): Promise<void>
  /**
   * Acknowledge a family 1/2 Courrier entry. Typed to `AckableInboxEntry` so
   * a family-3 (blocking question) entry cannot even be PASSED here — see
   * that type's doc comment.
   */
  inboxAck(entry: AckableInboxEntry): Promise<void>
  /**
   * Manual "delete this one" gesture (Courrier lot 1E, card 1e81ee7b): a
   * THIRD state distinct from Close (inboxMarkSeen/inboxAck's local
   * read-state) and Ack — never a reinterpretation of either. Deletes
   * broker-side (global: every Deck attached to the group sees it gone, not
   * just this window) and from the local journal. Returns the broker's
   * reported deleted count; an empty or unknown-id `ids` is a 0-effect
   * no-op, never an error. Fires `onInboxCleared` so every subscriber
   * (including this window) re-hydrates from `inboxHistory()`.
   */
  inboxDelete(ids: number[]): Promise<number>
  /** Current archive of the run's settled entries; the subscription below keeps it fresh. */
  inboxArchive(): Promise<InboxArchiveSnapshot>

  // companion LAN bridge (PLAN MB1/MB2) — desktop window only; a remote
  // client gets 'remote-blocked' on all three (physical-presence actions).
  companionStart(selection: CompanionSelection): Promise<CompanionInfo>
  /** The addresses a start may select, desktop window only. */
  companionInterfaces(): Promise<CompanionInterface[]>
  companionStop(): Promise<CompanionInfo>
  companionStatus(): Promise<CompanionInfo>
  /** Opens the operator notes window, or brings the open one to the front, on one note when an id is given; desktop window only. */
  openNotes(noteId?: string): Promise<void>
  /** The notes citing a roadmap card (its 8-hex id): open first, then closed, at most 20. Desktop window only: a remote client is rejected with 'remote-blocked'. */
  notesForCard(cardId: string): Promise<NotesCardRow[]>
  /** The open notes of the allowed projects, for the rail. Desktop window only: a remote client is rejected with 'remote-blocked'. */
  notesBadge(): Promise<NotesBadge>
  /** A note was written or seen: read `notesBadge` again. Desktop window only, never pushed to a remote client. */
  onNotesBadgeChanged(cb: () => void): () => void
  approvalChannels(): Promise<ApprovalChannelStatus[]>
  /** The pending list last pushed by `onPendingApprovals`, for a window opened after that push. */
  approvalPendingList(): Promise<Approval[]>
  /**
   * Enrol a channel with the broker; returns what the operator still has to do.
   *
   * Telegram and Discord are enrolled with a bot token. ntfy has no bot: it
   * takes the relay's address (`server`) and an optional access token, and the
   * broker mints the topics — hence one call shape covering both (PLAN N5).
   */
  approvalConnect(
    kind: 'telegram' | 'discord' | 'ntfy',
    args: { token?: string; server?: string }
  ): Promise<{
    kind: string
    label: string
    hint: string
    pairing_code: string
    /** Telegram deep link (t.me/<bot>?start=<code>) — rendered as a QR. */
    deep_link: string
    /** Discord OAuth2 invite URL: the bot must share a server to DM you. */
    invite_url: string
    /**
     * ntfy only: the QR payload the Koryphaios app scans. A CREDENTIAL — it
     * carries the two topics and the access token — so the renderer shows it
     * on demand and drops it, exactly like the multi-PC link code.
     */
    mobile_payload: string
  }>
  approvalDisconnect(kind: 'telegram' | 'discord' | 'ntfy'): Promise<{ removed: number }>
  /** One-shot payload for linking another PC to this operator identity. */
  approvalEnrolmentExport(): Promise<ApprovalEnrolmentPayload | null>
  approvalEnrolmentApply(payload: unknown): Promise<boolean>
  /** Paired devices (Lot 2) — desktop window only. */
  companionDevices(): Promise<CompanionDevice[]>
  /** Revoke one paired device by id (lost-phone kill switch) — desktop only. */
  companionRevoke(id: string): Promise<boolean>
  /** Revoke every paired device; returns the count — desktop only. */
  companionRevokeAll(): Promise<number>
  /** Keys asking to be enrolled, for the local confirmation — desktop only. */
  companionCandidates(): Promise<CompanionCandidateView[]>
  companionConfirm(ref: CompanionCandidateRef): Promise<CompanionDecisionResult>
  companionReject(ref: CompanionCandidateRef): Promise<CompanionDecisionResult>
  onCompanionChanged(cb: (info: CompanionInfo) => void): () => void
  /** A device authenticated (paired/resumed) — for an operator toast. */
  onCompanionDeviceConnected(cb: (e: { addr: string; kind: 'paired' | 'resumed' }) => void): () => void

  // sandbox mode (PLAN-SANDBOX SBX2–SBX5, M2/M3)
  /** `force` re-probes the engine (view refresh, after a Docker install). */
  sandboxStatus(force?: boolean): Promise<SandboxStatus>
  /**
   * Patch this project's sandbox settings (enable, work mode, ports, copied
   * extra-file globs). Rejected main-side while any session is live — the
   * whole set decides WHERE agents run and what travels with them.
   */
  sandboxPatchSettings(patch: SandboxSettingsPatch): Promise<SandboxStatus>
  /** Change the image every sandbox container is created from. */
  sandboxSetImage(image: string): Promise<SandboxStatus>
  /** Create/start the project container (idempotent; never removes anything). */
  sandboxEnsure(): Promise<SandboxStatus>
  /** Build the shipped Dockerfile in a utility terminal; returns its PTY id. */
  /** Build the base image, or the operator's custom image ('custom'). */
  sandboxImageBuild(variant?: 'base' | 'custom'): Promise<string>
  /** Read the operator's custom-image Dockerfile fragment ('' when unset). */
  sandboxCustomGet(): Promise<string>
  /** Persist the custom-image Dockerfile fragment (empty string clears it). */
  sandboxCustomSave(fragment: string): Promise<void>
  /**
   * Write ~/.claude/sandbox-overrides/settings.json from the host settings
   * with host-only hooks stripped. Throws 'overlay-exists' unless force.
   */
  sandboxOverlayGenerate(force: boolean): Promise<{ path: string; removed: string[] }>
  /**
   * Stop projecting the operator config and scrub it from the container
   * (persisted opt-out; Generate re-enables). Rejected while sessions are live.
   */
  sandboxProjectionRemove(): Promise<SandboxStatus>
  /**
   * Delete the image from the local engine. Refused while sessions are live;
   * refused by the engine itself while a container still references it. The
   * shared credentials volume is not affected.
   */
  sandboxImageRemove(): Promise<SandboxStatus>
  /**
   * Open a link in the operator's system browser. http(s) only -- rejected
   * main-side otherwise, because these links come from sandboxed CLIs and
   * remote pages and shell.openExternal launches any registered handler.
   */
  openExternal(url: string): Promise<void>
  /**
   * Act on a link a terminal printed: http(s), `file:`, an absolute path or
   * `~/`. The target is text an agent wrote, so main parses, expands and
   * validates it on every call; a refusal is a value, never a throw.
   */
  openLink(target: string, intent: LinkIntent): Promise<LinkOutcome>
  /**
   * A PNG or JPEG a terminal printed, read by main and returned as a bounded
   * data URL for a hover preview. Only a local file inside a work dir is read,
   * and never on a sandbox project; the renderer decodes it, main never does.
   */
  previewImage(target: string): Promise<ImagePreviewResult>
  /** Kill the image-build terminal (dialog closed mid-build). */
  sandboxBuildStop(): Promise<void>
  /** Wipe the credentials in the shared auth volume ("disconnect"). */
  sandboxAuthPurge(): Promise<SandboxStatus>
  /** Delete + re-create the ephemeral clone (copy mode). */
  sandboxResetCopy(): Promise<SandboxStatus>
  /** Re-run the container→host broker reachability probe. */
  sandboxProbeBridge(): Promise<boolean | null>
  /** Every kory-sbx container on the machine, current project first. */
  sandboxList(): Promise<SandboxContainerInfo[]>
  /** start/stop/remove/rebuild — guarded main-side (live sessions, name shape). */
  sandboxContainerAction(name: string, action: SandboxContainerAction): Promise<void>
  /**
   * First-run login (SBX3): ensures the container, spawns the auth terminal
   * (`claude` in the container) on a reserved utility PTY and returns its id —
   * or null when already authenticated.
   */
  sandboxAuthStart(): Promise<string | null>
  /** Kill the auth terminal (login finished or dialog cancelled). */
  sandboxAuthStop(): Promise<void>
  /** Fire-and-forget container pre-flight (create + projection) off the spawn path. */
  sandboxWarmUp(): Promise<void>
  /** Poll the credentials probe (auth dialog, every ~2 s). */
  sandboxAuthProbe(): Promise<boolean | null>
  onSandboxChanged(cb: (status: SandboxStatus) => void): () => void

  // dev server (serve.json)
  serveStatus(): Promise<ServeChannelState>
  /**
   * Start the serve.json action of `dir`. Main re-validates `dir` against the
   * work-dir allow-set, re-reads serve.json and re-approves it: the renderer
   * never supplies the action itself.
   */
  serveStart(dir: string): Promise<ServeChannelStartResult>
  serveStop(): Promise<ServeChannelState>
  /** Show serve.json of `dir` in the file manager, or the closest existing folder above it; nothing is created. */
  serveReveal(dir: string): Promise<ServeRevealResult>
  /** Show this Deck's serve.log in the file manager. */
  serveRevealLog(): Promise<ServeRevealResult>
  onServeChanged(cb: (state: ServeChannelState) => void): () => void
  /** The model catalogs a surface holds are stale; refetch on the next need. */
  onModelsChanged(cb: () => void): () => void

  /** Recent output of a tile, for a viewer that was not listening when it was produced. */
  ptyReplay(id: string, afterSeq: number, skip: number): Promise<PtyReplayPage | null>

  // events (return an unsubscribe fn)
  onPtyData(cb: (e: PtyDataEvent) => void): () => void
  onPtyExit(cb: (e: PtyExitEvent) => void): () => void
  onSessionsChanged(cb: (sessions: SessionRuntime[]) => void): () => void
  onSessionThinking(cb: (e: SessionThinkingEvent) => void): () => void
  onSessionQuota(cb: (e: SessionQuotaEvent) => void): () => void
  onSessionSequence(cb: (view: SessionSequenceView) => void): () => void
  /** An operator's answer the Deck refused to type into a tile (screen check). */
  onApprovalNotApplied(cb: (e: ApprovalNotAppliedEvent) => void): () => void
  onSessionAttention(cb: (e: SessionAttentionEvent) => void): () => void
  /** Operator-inbox batch drained from the broker (PLAN C12), oldest first. */
  onInboxMessages(cb: (messages: InboxMessage[]) => void): () => void
  /**
   * The local Courrier journal was truncated or had entries removed by
   * `main` itself (Courrier lot 1D session purge on new/restore/apply-
   * replace, or lot 1E's inboxDelete) -- carries no payload, subscribers
   * re-hydrate via `inboxHistory()` rather than reconciling a diff.
   */
  onInboxCleared(cb: () => void): () => void
  /** The whole archive of the run's settled entries, pushed only when it changed. */
  onInboxArchive(cb: (archive: InboxArchiveSnapshot) => void): () => void
  /**
   * Full pending/expired_notif approval list for this operator (family 3,
   * non-destructive broker poll — same replace-whole-state contract as
   * onGraphDrafts, including an empty array being a valid full state).
   */
  onPendingApprovals(cb: (approvals: Approval[]) => void): () => void
  /** Full pending graph-draft list (non-destructive broker poll). */
  onGraphDrafts(cb: (drafts: DeckGraphDraft[]) => void): () => void
  /**
   * Replication health + this project's conflicts, pushed by the main-process
   * poll only when either actually changed. Same replace-whole-state contract
   * as onGraphDrafts: an empty conflicts array is a valid full state.
   */
  onRoadmapSync(cb: (event: RoadmapSyncEvent) => void): () => void
  /** The proposals of the Deck's project, whole, after each deposit or dismissal. */
  onRoadmapLotProposals(cb: (proposals: LotProposal[]) => void): () => void
  /** Core-config summary, re-broadcast after the replica opt-in is written. */
  onPeersConfig(cb: (summary: PeersConfigSummary) => void): () => void
  /** Open the inbox panel; with a target, open that pending question's modal too. */
  onInboxOpen(cb: (target?: InboxOpenTarget) => void): () => void
  /** Notification click: bring a session into view (agents view + selection). */
  onFocusSession(cb: (id: string) => void): () => void
  /** The Deck decided a notification sound is due; the renderer plays it. */
  onNotificationSound(cb: (kind: NotificationSoundKind) => void): () => void
  notificationSoundReady(): void
  /** External-app element pick received by the design endpoint (D2b). */
  onDesignPick(cb: (event: DesignPickEvent) => void): () => void
  onConfigChanged(cb: (config: AppConfig) => void): () => void
  /** Guard rules changed (file edit seen by the poll, toggle, save, approval, tile closed). */
  onRulesChanged(cb: (list: TtsrRulesList) => void): () => void
  /** Fired when the Edit > Settings… menu item (or Ctrl/Cmd+,) is chosen. */
  onMenuSettings(cb: () => void): () => void
  /** Fired when the File > New (clear) menu item is chosen (renderer confirms). */
  onMenuNewClear(cb: () => void): () => void
  /** File menu workspace actions (renderer handles the UI/confirms). */
  onMenuSave(cb: () => void): () => void
  onMenuSaveAs(cb: () => void): () => void
  onMenuRestore(cb: () => void): () => void
  onMenuListWorkspaces(cb: () => void): () => void
  /** File > Template > Use Template…: the picker, to apply a saved team. */
  onMenuUseTemplate(cb: () => void): () => void
  /** File > Template > Edit Template…: the picker in edit intent, a chosen template opens its composer. */
  onMenuEditTemplate(cb: () => void): () => void
  /** File > Template > Save Template…: the dialog that writes the current sessions out as a template. */
  onMenuSaveTemplate(cb: () => void): () => void
  /** Current workspace summary (or null after New clear) for the window title. */
  onWorkspaceCurrent(cb: (ws: WorkspaceSummary | null) => void): () => void
}
