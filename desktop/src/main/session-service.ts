import { EventEmitter } from 'node:events'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { homedir, release } from 'node:os'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type {
  AppConfig,
  CreateSessionInput,
  DirectiveOutcome,
  InjectRefusal,
  PeerStatus,
  PtyReplayPage,
  SessionBackgroundCounts,
  SessionDef,
  SessionLiveStatus,
  SequenceWaitingDirective,
  SessionRuntime,
  SessionSequenceView,
  SessionSkillRefusal,
  SessionSkillRunResult,
  SessionStatus,
  SkillEligibility,
  ThalposStatus
} from '@shared/types'
import { PtyManager, validPtyDimensions } from './pty-manager'
import { PtyReplayRing } from './pty-replay-ring'
import type { ShellDialect } from './session-argv'
import { hasEnabledMods, type LaunchAttemptRegistry, type LaunchModCopy, type LaunchModPlan } from './mod-launch-plan'
import { saveSessions } from './store'
import { fetchTilePeers, type BrokerEndpoint } from './broker-client'
import { PEER_POLL_MS, TilePeerPoller } from './peer-state'
import {
  buildSessionCommand,
  buildSessionCommandLine,
  claudeSettingsIssue,
  createMissingDirTracker,
  encodeInitialPromptKeystrokes,
  modelInArgs,
  sanitizeFlagValue,
  shouldInjectPrompt,
  DECK_LEAD_PLUGIN_DIRNAME,
  DECK_PLUGIN_DIRNAME,
  type SessionCommandInput,
  type SpawnMode
} from './session-command'
import { planTileLaunch } from './windows-launch-target'
import { ThinkingDetector } from './thinking'
import { isClaudeLaunch, isClodexLaunch, withClodexWrapper, withoutClodexWrapper } from './session-kind'
import { buildTileSettings } from './statusline-settings'
import { removeSessionHandoffLaunch, sessionHandoffSupported, type SessionHandoffLaunch } from './session-handoff'
import {
  QuotaDetector,
  type QuotaClearEvent,
  type QuotaLimitEvent,
  type QuotaResumeDueEvent
} from './quota'
import {
  AttentionDetector,
  inspectUnknownDialog,
  screenShowsWait,
  type AttentionEvent,
  type AttentionSource,
  type UnknownDialogPayload
} from './attention'
import { createScreenWitness } from './attention-screen-witness'
import { detectChannelsWarning, screenMayBecomeReadable, StartupAckDetector, type StartupAckEvent } from './startup-ack'
import { OpenIdRegistry } from './open-id-registry'
import {
  listTranscriptIds,
  pickDiscoveredId,
  transcriptExists,
  type TranscriptEntry
} from './session-transcript'
import {
  clearDeskSessionId,
  liveRotationId,
  readDeskSession,
  readDeskSessionId,
  startSlotToken,
  waitForClearDeskSessionRotation
} from './desk-session'
import type { ObserverIds } from './thalpos-state'
import {
  clearStatusFile,
  clearStatusLineCache,
  pollStatusFile,
  readStatusFile,
  statusSilenceMessage,
  statusSilenceOverdue,
  sweepStaleStatusFiles
} from './session-status-file'
import { sameLiveStatus } from '@shared/session-status'
import { classifyInjectGuard, inspectInjectGuard, ScreenGuard } from './xterm-screen'
import { TileInjector, type InTurnInject, type TileHold } from './tile-injector'
import { DIRECTIVE_IDLE_WAIT_MS } from './directive-run'
import { gracefulClose } from './session-close'
import { createOscParser, type OscSnapshot } from './detect/osc'
import { createActivityTracker, ACTIVITY_IDLE_MS, type Activity } from './detect/activity'
import { logInfo, logWarn, reportError } from './log'
import { isRemoteCall } from './remote-call'
import {
  effectiveAgent,
  isTeamLeadAgent,
  resolveMcpConfig,
  wantsDeckLeadPlugin,
  wantsTeamLeadBridge,
  type MintTeamLeadBridge,
  type TeamLeadBridgeInput
} from './team-lead-bridge'
import { DEFAULT_PALETTE, paletteColor } from '@shared/palette'
import { sanitizeRole } from '@shared/role'
import { reconcileOrder } from '@shared/reorder'
import type { JoinAnnounceIntent } from '@shared/announce'
import { peerToolsEnvValue } from './session-env'
import { PermissionLeaseRuntime, type PermissionLeaseHandle } from './permission-lease-runtime'
import { mintDepositCapability } from './deposit-capability'
import { TileTelemetryPublisher } from './peer-telemetry-publisher'
import { TELEMETRY_CAPABILITY_ENV } from '../../../shared/peer-telemetry'
import { windowsPtyFor } from '../shared/windows-pty'
import type { TilePty } from './tile-process-owner'
import { runSequence, type SequenceHandle, type SequenceInput } from './session-turn-runner'
import { readSessionSkills } from './session-skills'
import { assembleSkillSequence, SKILL_MOMENTS, type SkillMoment, type StopMode } from './session-skill-sequence'
import { createTileTurnFeed, type TileTurnFeed } from './tile-turn-feed'
import type { TileRef, TurnSignalServer } from './turn-signal-server'
import { isToolNameList } from '../shared/tool-names'
import { isUnpatchableClaude } from './clodex-bridge'
import { hostClaudeVersion, prewarmClaudeVersion } from './usage-service'
import { assertClodexContextInput, clodexContextEnv, isClodexContextTokens } from '../shared/clodex-context'
import { readFileIfExists, readPatchedClaude, staleClodexProxy, type ClodexDeps, type ClodexStaleCheck } from './clodex-bridge'

type WrapperRemovalSource = 'configured launch command' | 'tile command override' | 'bridged tile'

interface ResolvedCommand {
  command: string
  wrapperRemoved: WrapperRemovalSource | null
  bridgeIssue: string | null
}

interface RuntimeState {
  status: SessionStatus
  exitCode: number | null
  peerId: string | null
  peerStatus: PeerStatus | null
  /**
   * Frequency-based ternary ('working' | 'idle' | 'unknown') driven by the
   * activity tracker.
   * 'unknown' is the default and stays there forever for a session whose
   * agent-kind never paints an OSC 0 title; it never collapses into 'idle'.
   */
  activity: Activity
  /** Restore-time: persisted id had no transcript, so it was not resumed. */
  expired: boolean
  /** True while the session sits at a usage-limit screen (quota.ts). */
  rateLimited: boolean
  /** Epoch ms of the announced quota reset, or null when unknown/not limited. */
  resumeAt: number | null
  /** True while the session waits for the operator: ptyAttention || hookAttention. */
  needsAttention: boolean
  /** A wait screen detected in the PTY (attention.ts, PLAN C11). */
  ptyAttention: boolean
  /** Which detector lit ptyAttention; null while it is down. Runtime-only. */
  ptyAttentionSource: AttentionSource | null
  /** The open unknown-dialog episode, null for a known source. Runtime-only. */
  unknownDialog: { episodeId: string; dialog: UnknownDialogPayload } | null
  /** An open `hook` approval row names this tile: its module waits on a verdict. */
  hookAttention: boolean
  locked: boolean
  mintedCallerId: string | null
  /**
   * True when this session runs the Claude Code CLI itself; frozen at spawn
   * time from the command used to build that spawn, never recomputed while the
   * session stays alive.
   * restart() recomputes it for the new instance.
   */
  claudeLaunch: boolean
  /**
   * One-shot join-announce intent for a FRESH session. Set on create(), null on
   * restore (a resumed peer was already announced). Consumed (cleared) the first
   * time the peer_id resolves, when `peer-resolved` is emitted for the Deck to
   * broadcast. null => no announce.
   */
  announce: JoinAnnounceIntent | null
  /** Last validated statusLine report (model + context fill); null when none or not alive. */
  liveStatus: SessionLiveStatus | null
  /**
   * True while the status file keeps failing to read or decode, so the failure
   * is reported once per episode instead of on every poll tick.
   */
  liveStatusFaulted: boolean
  /** The source allowed to write this spawn's status report is trusted. */
  statusSourceTrusted: boolean
  /** Epoch ms of this spawn; reports older than it belong to the previous process. */
  spawnedAt: number
  /** A status file (valid or refused) was seen since this spawn. */
  liveStatusSeen: boolean
  /** The "no report since spawn" warning was already raised for this spawn. */
  liveStatusSilenceWarned: boolean
  /** Epoch ms of the last needsAttention transition this spawn (0 = none); restarts the silence clock. */
  liveStatusAttentionAt: number
}


/**
 * What /tile-peers needs from the app: read at every tick, since a restore
 * can adopt another scope after construction.
 */
export interface TilePeerScope {
  groupId: string
  secret: string
  endpoint: BrokerEndpoint
}

/** Discovery: poll cadence + deadline to capture Claude's real (minted) session id. */
const DISCOVERY_POLL_MS = 800
const DISCOVERY_DEADLINE_MS = 30_000
/** How often a reserved session id checks whether its killed process has exited. */
const RETIRED_POLL_MS = 250

/**
 * Every poll tick stats one file per id in a tile's sessionIdHistory, so an
 * unbounded list costs unbounded work for a benefit that stays flat: no known
 * path ever rewrites a cache file under anything but the earliest id a tile
 * registered under, and even a path that did would only add one more entry
 * worth checking, not invalidate the earliest one -- so entry 0 is kept
 * forever and only the remainder is capped.
 */
const MAX_SESSION_ID_HISTORY = 10

/** Append `realId`, keeping entry 0 forever and dropping the next-oldest once over the cap. */
function pushSessionIdHistory(history: string[] | undefined, realId: string): string[] {
  const next = history ? [...history, realId] : [realId]
  if (next.length <= MAX_SESSION_ID_HISTORY) return next
  return [next[0]!, ...next.slice(next.length - (MAX_SESSION_ID_HISTORY - 1))]
}

/** The inherited NO_PROXY and no_proxy values kept, plus the loopback hosts: through a proxy the owner of the tile's socket would be the proxy. */
function noProxyWithLoopback(env: NodeJS.ProcessEnv): string {
  const inherited = [env.NO_PROXY, env.no_proxy].filter((value): value is string => value !== undefined && value.trim() !== '')
  return [...new Set(inherited), '127.0.0.1,localhost'].join(',')
}

/**
 * Card 032bdeae: remove()'s gracefulClose budgets. Deliberately SHORTER than
 * gracefulClose's own 1500/1500ms defaults -- a session tile being closed
 * has no reason to wait as long as a directive injection does, and the
 * per-stage isAlive() polling (session-close.ts's own doc) means a session
 * that dies quickly still closes quickly; these are ceilings for one that
 * does not. CLOSE_HARD_DEADLINE_MS is the absolute safety net across BOTH
 * stages combined, independent of them (see gracefulClose's own doc on why
 * it cannot be redundant with the per-stage budgets).
 */
const CLOSE_EXIT_GRACE_MS = 1200
const CLOSE_INTERRUPT_GRACE_MS = 800
const CLOSE_POLL_MS = 100
const CLOSE_HARD_DEADLINE_MS = 3000

/** Dev-channels warning auto-ack: let the dialog finish painting first. */
const STARTUP_ACK_SETTLE_MS = 350
/** A refused ack is retried while the tile's screen only lags the PTY. */
const STARTUP_ACK_RETRY_MS = 250
const STARTUP_ACK_MAX_RETRIES = 40
/**
 * Initial-prompt injection (150eb188): let Claude Code's own TUI finish
 * rendering after the dialog-dismiss Enter before typing into it, mirroring
 * DIRECTIVE_SETTLE_MS's role between an Escape and the text it precedes.
 */
const PROMPT_INJECT_SETTLE_MS = 400
/** Rolling cap for the magic-compact output scanner (CT4). */
const OUTPUT_SCAN_CAP = 65536

export type { DirectiveOutcome, InjectRefusal }

const SANDBOX_BRIDGE_REFUSAL =
  "the tile runs in the sandbox, and the bridge config names the host Electron binary and 127.0.0.1, which inside the container is the container's own loopback"

/**
 * Sandbox wrapper (PLAN-SANDBOX SBX1), injected by index.ts. `wrap` receives
 * the fully-composed session command line + host cwd + session env and returns
 * the replacement PTY command (`docker exec … bash /kory-run/cmd-<id>.sh`),
 * writing the launch script as a side effect. Kept as a narrow interface so
 * this service never imports the engine service (and stays electron-lean).
 */
export interface SandboxWrapper {
  engine: 'docker' | 'podman'
  containerId: string
  wrap(tileId: string, sessionId: string, command: string, cwdHost: string, env: Record<string, string>): string
  cleanup(tileId: string): Promise<void>
}
/** null = sandbox off. MAY THROW when enabled but the container is not ready. */
export type SandboxProvider = () => SandboxWrapper | null

/**
 * Container-side transcript lookup (PLAN-SANDBOX M2 resume). In sandbox mode
 * transcripts live in the auth VOLUME (`~/.claude/projects/...` inside the
 * container), invisible to the host readers — so resume must consult this
 * instead. Returns null when the sandbox is off (host files are authoritative)
 * and NEVER throws: the spawn path stays synchronous, reading a cache the
 * sandbox service refreshes on ensure / before restore.
 */
export type SandboxTranscriptLookup = (cwdHost: string) => TranscriptEntry[] | null

export type SessionHandoffLaunchProvider = (tileId: string, helperPath: string) => SessionHandoffLaunch

/**
 * Coordinates the persisted session list, the live PTYs and the resolved
 * peer_id. Emits `data` / `exit` (forwarded to the renderer verbatim) and
 * `changed` (a fresh SessionRuntime[] whenever status/peer_id moves).
 */
export class SessionService extends EventEmitter {
  private defs: SessionDef[]
  private runtime = new Map<string, RuntimeState>()
  private permissionLeaseHandles = new Map<string, PermissionLeaseHandle>()
  private pty = new PtyManager()
  private replayRing = new PtyReplayRing((id) => this.pty.size(id))
  private readonly windowsPty = windowsPtyFor(process.platform, release())
  private thinkingDetector = new ThinkingDetector()
  private quotaDetector = new QuotaDetector()
  private attentionDetector = new AttentionDetector({
    screenWitness: createScreenWitness({
      read: (id) => this.screenGuard.read(id),
      now: () => Date.now(),
      showsWait: screenShowsWait,
      reportError
    }),
    screenRead: (id) => this.screenGuard.read(id),
    unknownDialogEnabled: (id) => this.runtime.get(id)?.claudeLaunch === true,
    reportError
  })
  private startupAckDetector = new StartupAckDetector()
  private screenGuard = new ScreenGuard(reportError)
  private injector = new TileInjector(this.pty, this.screenGuard, this.runtime, (id) => this.lastOutputAt(id), {
    activityIdleMs: ACTIVITY_IDLE_MS
  })
  /**
   * OSC 0/2/9;4/777 extraction (card 1aa69066/H2, desktop/src/main/detect/osc.ts).
   * One createOscParser() instance per session id -- same session-keyed
   * Map<string, T> shape as ScreenGuard/the four detectors above, so two
   * sessions' continuation state can never collide (multi-identity question,
   * CLAUDE.md). No consumer wired yet (H1/H3/f8082208 are separate chantiers
   * that read oscSnapshot() later); this parser only extracts and retains
   * the last-seen snapshot per session.
   */
  private oscParsers = new Map<string, ReturnType<typeof createOscParser>>()
  /**
   * Activity predicate (card f8082208 / docs/DESIGN-ACTIVITY-PREDICATE.md),
   * one createActivityTracker() instance per session id, same session-keyed
   * Map<string, T> shape as oscParsers/the four detectors above. Fed with
   * osc.ts's own titleSeq counter, never a title string -- see that
   * module's own header for why frequency, not content, decides.
   */
  private activityTrackers = new Map<string, ReturnType<typeof createActivityTracker<NodeJS.Timeout>>>()
  /**
   * Initial prompt awaiting post-spawn keystroke injection (150eb188), keyed
   * by session id. Set only for a fresh spawn with a non-empty def.prompt
   * (startPty); consumed (deleted) by the startup-ack handler below once
   * injected, so it fires at most once per process run. Cleared alongside
   * the other per-session detector state whenever that state is cleared.
   */
  private pendingPrompt = new Map<string, string>()
  private pollTimer: NodeJS.Timeout | null = null
  private peerPoller: TilePeerPoller | null = null

  /**
   * Epoch ms of the last PTY output per session (PLAN K2): the "is the agent
   * really doing something" signal the roadmap lock-release watcher reads.
   * Updated on every data event, so it is kept out of RuntimeState (no
   * broadcast churn).
   */
  private outputAt = new Map<string, number>()
  private utilityPtys = new Set<string>()
  /** Sessions whose dead-PTY write was already reported once (O6, anti-spam). */
  private deadWriteReported = new Set<string>()

  /**
   * Card 032bdeae: session ids currently escalating through remove()'s
   * gracefulClose. Keyed by session id (the OBJECT), not by caller -- a
   * second remove() call on the SAME id while the first is still in flight
   * forces immediate cleanup instead of racing a second write onto the same
   * pty (see remove()'s own comment).
   */
  private closingInFlight = new Set<string>()
  /**
   * Card 032bdeae: ids whose in-flight escalation has been overtaken by a
   * concurrent second remove() call. Read by gracefulClose's
   * `isClosingForced` at each poll tick so the original escalation stops
   * writing further stages and exits immediately. Distinct from
   * `closingInFlight` on purpose: `closingInFlight.has(id)` is true for the
   * WHOLE duration of one's own escalation, so it cannot itself signal "a
   * DIFFERENT caller forced this."
   */
  private forcedClose = new Set<string>()

  /** Live (post-fork) claude session ids open in this process; double-resume guard. */
  private registry = new OpenIdRegistry()
  private deckLeadPluginTiles = new Set<string>()
  private launchAttempts: Pick<LaunchAttemptRegistry, 'cancel' | 'cancelAll' | 'cancelAllExcept' | 'complete' | 'isCurrent'> | null = null
  private verifyModWorkingCopy: ((copy: LaunchModCopy) => { ok: true } | { ok: false; reason: string }) | null = null
  private sessionHandoffLaunchProvider: SessionHandoffLaunchProvider | null = null
  private sessionHandoffLaunches = new Map<string, SessionHandoffLaunch>()
  private thalposDetector: (() => ThalposStatus) | null = null
  private thalposTraced = new Set<string>()
  private peerTelemetryPublisher: TileTelemetryPublisher | null = null
  /**
   * The thalpos observer of each spawned Claude process, keyed by that process's life. `sessionId` is null until
   * the process wrote one, '' once a /resume left it unknown.
   */
  private observers = new Map<object, { tileId: string; observerId: string; peersDir: string; sessionId: string | null }>()
  private removeObserver: (observerId: string) => void = () => {}

  constructor(
    private getConfig: () => AppConfig,
    private getScopeEnv: () => Record<string, string>,
    /** Resolved base command (launch-config) used when a session has no override. */
    private launchCommand = '',
    /** Resolves the embedded plugin directories fresh for every spawn. */
    private getPluginDirs: (
      hasDeckLeadTools: boolean,
      sandboxed: boolean,
      modDirs?: readonly string[],
      modCopies?: readonly LaunchModCopy[],
      cwd?: string
    ) => readonly string[] = () => [],
    /** Home dir for transcript existence checks (injectable for tests). */
    private home: string = homedir(),
    /**
     * Mints the team-lead deck-control bridge when create() decides one is
     * owed; injected as a function so this module stays free of the
     * deck-control/electron import.
     * Sync and nullable: the deck-control server is started proactively by the
     * caller before create() runs; a null return means no bridge for this
     * spawn, not a fatal error.
     */
    private mintTeamLeadBridge: MintTeamLeadBridge = () => null,
    /** Null leaves every tile without a peer_id. */
    private getTilePeerScope: (() => TilePeerScope) | null = null,
    private permissionLeases: PermissionLeaseRuntime | null = null,
    private platform: NodeJS.Platform = process.platform,
    /** One value per Deck process, exported to every tile as KORY_RUN_ANCHOR_ID; '' exports no anchor. */
    private runAnchorId = ''
  ) {
    super()
    // Starts empty: the previous run is recovered explicitly through a
    // workspace restore, not by auto-restoring the legacy sessions.json.
    this.defs = []

    this.pty.on('data', (e: { id: string; data: string }) => {
      this.screenGuard.feed(e.id, e.data)
      this.replayRing.stamp(e)
      this.emit('data', e)
      this.outputAt.set(e.id, Date.now())
      this.thinkingDetector.feed(e.id, e.data)
      this.quotaDetector.feed(e.id, e.data)
      this.attentionDetector.feed(e.id, e.data)
      this.startupAckDetector.feed(e.id, e.data)
      const oscSnap = this.oscParserFor(e.id).feed(e.data)
      this.activityTrackerFor(e.id).observe(oscSnap.titleSeq)
    })
    this.pty.on('exit', ({ id, exitCode }: { id: string; exitCode: number }) => {
      void this.peerTelemetryPublisher?.stop(id)
      this.revokePermissionLease(id)
      this.revokeHold(id, 'pty exited')
      this.clearSessionHandoff(id)
      this.replayRing.exited(id)
      // This listener receives spontaneous exits only.
      const def = this.defs.find((d) => d.id === id)
      void this.cleanupSandbox(id, def?.name ?? id)
      if (def?.sessionId) this.registry.release(def.sessionId)
      this.thinkingDetector.clear(id)
      this.quotaDetector.clear(id)
      this.attentionDetector.clear(id)
      this.startupAckDetector.clear(id)
      this.screenGuard.clear(id)
      this.oscParsers.delete(id)
      this.activityTrackers.get(id)?.stop()
      this.activityTrackers.delete(id)
      this.pendingPrompt.delete(id)

      // A clean exit (/exit -> shell returns 0) auto-closes the tile, the way a
      // terminal tab closes when its shell exits, so it never lingers as a dead,
      // non-interactive zombie. A non-zero exit (crash) is kept on screen in the
      // 'exited' state so the error stays visible and the tile can be restarted.
      if (exitCode === 0) {
        this.deckLeadPluginTiles.delete(id)
        if (def) this.dropStatusFile(def)
        // Emitted while the tile is still listed: listeners resolve its
        // runtime state (minted caller id) before it disappears.
        // name rides along for the journal (C14); the renderer ignores it.
        try {
          this.emit('exit', { id, exitCode, name: def?.name })
        } finally {
          this.utilityPtys.delete(id)
          this.defs = this.defs.filter((d) => d.id !== id)
          this.dropTileFeed(id)
          this.runtime.delete(id)
          this.spawnGenerations.delete(id)
          this.lastSequenceViews.delete(id)
          this.waitingDirectives.delete(id)
          this.persist()
          this.broadcast()
        }
        return
      }

      const r = this.runtime.get(id)
      if (r) {
        r.status = 'exited'
        r.exitCode = exitCode
        // Never creates an 'idle' observation the tracker never made: a session
        // stuck at 'unknown' stays 'unknown' through exit.
        // A session that was 'working' or 'idle' at exit becomes 'idle'.
        if (r.activity !== 'unknown') r.activity = 'idle'
      }
      this.emit('exit', { id, exitCode, name: def?.name })
      this.utilityPtys.delete(id)
      this.broadcast()
    })

    // thinkingDetector.feed()/.clear()/.stop() stay wired, but their
    // transitions are not forwarded anywhere: RuntimeState.activity is driven
    // exclusively by the activity tracker below.
    // Left wired deliberately, to keep its existing test coverage meaningful
    // rather than deleting a placeholder mid-measurement.

    // Quota episodes (ipc -> session:quota). The detector observes/schedules;
    // the injection decision (enabled? alive? still limited?) is made here.
    this.quotaDetector.on('limit', ({ id, resetAt }: QuotaLimitEvent) => {
      const r = this.runtime.get(id)
      if (!r) return
      r.rateLimited = true
      r.resumeAt = resetAt
      this.emit('quota', { id, limited: true, resetAt })
      this.broadcast()
    })
    this.quotaDetector.on('clear', ({ id }: QuotaClearEvent) => {
      const r = this.runtime.get(id)
      if (!r || !r.rateLimited) return
      r.rateLimited = false
      r.resumeAt = null
      this.emit('quota', { id, limited: false, resetAt: null })
      this.broadcast()
    })
    this.quotaDetector.on('resume-due', ({ id }: QuotaResumeDueEvent) => this.autoResume(id))

    // "Needs you" transitions (PLAN C11): runtime flag + event for the system
    // notification in index.ts (ipc -> session:attention).
    this.attentionDetector.on('attention', (event: AttentionEvent) => {
      const { id, waiting } = event
      const r = this.runtime.get(id)
      if (!r) return
      const unknown = event.source === 'unknown-dialog'
      if (unknown) {
        if (waiting ? r.unknownDialog?.episodeId === event.episodeId : r.unknownDialog?.episodeId !== event.episodeId) return
      } else if (waiting ? r.ptyAttention && r.ptyAttentionSource === 'known' : !r.ptyAttention || r.ptyAttentionSource === 'unknown-dialog') {
        return
      }
      r.ptyAttentionSource = waiting ? (unknown ? 'unknown-dialog' : 'known') : null
      r.unknownDialog = waiting && unknown ? { episodeId: event.episodeId!, dialog: event.dialog! } : null
      this.applyAttention(id, r, waiting, r.hookAttention)
      this.emit('attention', event)
      this.broadcast()
    })

    // Auto-acks the development-channels dialog once per process run for every
    // spawn; liveness is re-checked at send time.
    // Also the sync point for the initial-prompt keystroke injection, once the
    // dialog has cleared.
    // A launch override that omits --dangerously-load-development-channels
    // never shows the dialog, so neither the ack nor the pending-prompt
    // injection fires; falls back to manual typing.
    this.startupAckDetector.on('ack', ({ id }: StartupAckEvent) => {
      this.attentionDetector.purgeScreenMemory(id)
      const life = this.pty.life(id)
      const typeAck = (retriesLeft = STARTUP_ACK_MAX_RETRIES) => {
        const r = this.runtime.get(id)
        if (!r || r.status === 'exited') return
        const retry = retriesLeft < STARTUP_ACK_MAX_RETRIES
        if (!this.mayTypeAutomatically(id, life, 'startup acknowledgement', retry)) {
          if (!this.startupAckMayRetry(id, life)) {
            if (retry) this.mayTypeAutomatically(id, life, 'startup acknowledgement')
            return
          }
          if (retriesLeft === 0) {
            logWarn('attention', `startup acknowledgement abandoned for ${id}: the screen stayed unreadable after ${STARTUP_ACK_MAX_RETRIES} retries`)
            return
          }
          setTimeout(() => typeAck(retriesLeft - 1), STARTUP_ACK_RETRY_MS)
          return
        }
        if (retry && this.startupWarningGone(id)) {
          logInfo('attention', `startup acknowledgement not typed into ${id}: the warning is no longer on screen`)
          return
        }
        if (!this.pty.write(id, '\r')) return
        const name = this.defs.find((d) => d.id === id)?.name
        this.emit('startup-ack', { id, name })

        const prompt = this.pendingPrompt.get(id)
        if (!prompt) return
        setTimeout(() => {
          const r2 = this.runtime.get(id)
          if (!r2 || r2.status === 'exited') return
          if (!this.mayTypeAutomatically(id, life, 'deferred prompt')) return
          if (this.pty.write(id, encodeInitialPromptKeystrokes(prompt))) this.pendingPrompt.delete(id)
        }, PROMPT_INJECT_SETTLE_MS)
      }
      setTimeout(() => typeAck(), STARTUP_ACK_SETTLE_MS)
    })
  }

  /**
   * Swap the resolved base launch command (PLAN C19: a PROJECT-sourced
   * launchCommand only lands here after operator approval). Affects future
   * spawns only; live PTYs keep running what they started with.
   */
  setLaunchCommand(command: string): void {
    this.launchCommand = command
  }

  setLaunchAttemptRegistry(registry: Pick<LaunchAttemptRegistry, 'cancel' | 'cancelAll' | 'cancelAllExcept' | 'complete' | 'isCurrent'>): void {
    this.launchAttempts = registry
  }

  setModWorkingCopyVerifier(verify: (copy: LaunchModCopy) => { ok: true } | { ok: false; reason: string }): void {
    this.verifyModWorkingCopy = verify
  }

  // ----- guard rules -----

  /**
   * Paths of the tile's compiled guard-rules file and of the hook's trace
   * log, '' for none. Injected by index.ts (the rules service), called once
   * per spawn before the sandbox wrap; the provider never throws (it traces
   * and returns '').
   */
  private ttsrFiles: (def: SessionDef) => { file: string; log: string } = () => ({ file: '', log: '' })

  setTtsrProvider(provider: (def: SessionDef) => { file: string; log: string }): void {
    this.ttsrFiles = provider
  }

  // ----- sandbox mode (PLAN-SANDBOX SBX1/SBX3) -----

  /** Injected after construction (index.ts) — a setter, like setLaunchCommand. */
  private getSandboxWrapper: SandboxProvider = () => null
  private sandboxCleanup = new Map<string, () => Promise<void>>()
  private sandboxCleanupInFlight = new Map<string, Promise<void>>()
  private restartInFlight = new Map<string, Promise<SessionRuntime>>()
  /** Tile id -> session id kept reserved for a killed process that has not exited yet. */
  private retiredHolds = new Map<string, string>()
  private roleChanges = new Set<string>()
  private leadMove: ReadonlySet<string> | null = null
  private revokeLeadBridge: (id: string) => void = () => {}

  /** Container-side transcript lookup; default = "sandbox off, use the host". */
  private sandboxTranscripts: SandboxTranscriptLookup = () => null
  /** Peers dir the sandbox containers write into, or null when sandbox is off. */
  private sandboxPeersDir: () => string | null = () => null

  private getStatusLineSettings: () => string = () => ''
  private writeTileSettingsFile: (settings: string) => string = () => ''
  private hostSupportsKoryTelemetry: (shell: string) => boolean = () => false

  setStatusLineSettingsProvider(provider: () => string): void {
    this.getStatusLineSettings = provider
  }

  setTileSettingsFileProvider(provider: (settings: string) => string): void {
    this.writeTileSettingsFile = provider
  }

  setThalposDetector(detector: () => ThalposStatus): void {
    this.thalposDetector = detector
  }

  setPeerTelemetryPublisher(publisher: TileTelemetryPublisher): void {
    this.peerTelemetryPublisher = publisher
  }

  setSessionHandoffLaunchProvider(provider: SessionHandoffLaunchProvider): void {
    this.sessionHandoffLaunchProvider = provider
  }

  private discardSessionHandoff(launch: SessionHandoffLaunch): void {
    try {
      removeSessionHandoffLaunch(launch)
    } catch (error) {
      reportError('session', `failed to remove session handoff draft ${launch.additionalDirectory}`, error)
    }
  }

  private clearSessionHandoff(id: string): void {
    const launch = this.sessionHandoffLaunches.get(id)
    if (!launch) return
    this.sessionHandoffLaunches.delete(id)
    this.discardSessionHandoff(launch)
  }

  setHostTelemetryProvider(provider: (shell: string) => boolean): void {
    this.hostSupportsKoryTelemetry = provider
  }

  private hostClaudeVersion: (shell: string) => string | null = hostClaudeVersion
  /** Resolves once the version probe of `shell` is done, joining one already running. */
  private hostClaudeVersionSettled: (shell: string) => Promise<void> = prewarmClaudeVersion

  setHostClaudeVersionProvider(provider: (shell: string) => string | null, settled = this.hostClaudeVersionSettled): void {
    this.hostClaudeVersion = provider
    this.hostClaudeVersionSettled = settled
  }

  private tileLauncherPath: (() => string) | null = null
  private readonly tileLauncherMissing = createMissingDirTracker()

  /** Where the Windows tile launcher should be; its presence is checked at every spawn that would use it. */
  setTileLauncher(provider: () => string): void {
    this.tileLauncherPath = provider
  }

  private clodexManifest: Pick<ClodexDeps, 'readFile' | 'env'> = { readFile: readFileIfExists, env: process.env }
  private readonly clodexManifestFailing = createMissingDirTracker()

  setClodexManifest(deps: Pick<ClodexDeps, 'readFile' | 'env'>): void {
    this.clodexManifest = deps
  }

  private clodexStale: ClodexStaleCheck = staleClodexProxy
  private reportedStaleProxy: string | null = null

  setClodexStaleCheck(check: ClodexStaleCheck): void {
    this.clodexStale = check
  }

  private reportStaleClodexProxy(): void {
    const server = this.clodexStale()
    if (server === null || server === this.reportedStaleProxy) return
    this.reportedStaleProxy = server
    reportError('clodex', 'the clodex proxy started before its model config changed; restart it, or an alias may resolve to the wrong model')
  }

  private patchedClaudePath(tileId: string): string | undefined {
    const patched = readPatchedClaude(this.clodexManifest)
    const shell = this.getConfig().shell
    const judge = (): void => {
      // A build `clodex patch` cannot edit never gets a manifest.
      const noneExpected = !patched.ok && patched.reason === 'absent' && isUnpatchableClaude(this.hostClaudeVersion(shell))
      if (this.clodexManifestFailing.check(patched.ok || noneExpected)) {
        const code = patched.ok ? undefined : (patched.err as NodeJS.ErrnoException | undefined)?.code
        reportError('clodex', 'the clodex patch manifest names no usable claude.exe; clodex tiles resolve claude themselves', patched.ok ? undefined : `tile ${tileId}: ${patched.reason}${code ? ` ${code}` : ''}`)
      }
    }
    // A tile restored at startup can spawn before the version probe has answered; a failed probe is traced by the probe.
    if (!patched.ok && patched.reason === 'absent' && this.hostClaudeVersion(shell) === null) {
      void this.hostClaudeVersionSettled(shell).then(judge, judge)
    } else judge()
    return patched.ok ? patched.path : undefined
  }

  private presentTileLauncher(tileId: string): string | null {
    if (!this.tileLauncherPath) return null
    const file = this.tileLauncherPath()
    const exists = existsSync(file)
    if (this.tileLauncherMissing.check(exists)) {
      reportError('session', 'kory-launch: the tile launcher is missing; Claude tiles start through the shell', `tile ${tileId}`)
    }
    return exists ? file : null
  }

  /** Where the tiles report their turns; null while no server is up. */
  private turnSignalUrl: string | null = null
  private turnSignalSubscribe: TurnSignalServer['subscribe'] | null = null
  /** The signal URL each PTY life was launched with: a tile has a source only while its PTY posts to the current server. */
  private turnSignalSources = new WeakMap<object, string>()
  private sequenceSlots = new Map<string, { handle: SequenceHandle | null }>()
  /** One entry per queued directive, so two waiting on the same tile each leave on their own turn. */
  private waitingDirectives = new Map<string, Array<{ directive: SequenceWaitingDirective }>>()
  private lastSequenceViews = new Map<string, Omit<SessionSequenceView, 'waitingDirectives'>>()
  private sequenceRuns = 0
  private sessionSkillsStateDir: string | null = null
  private sequenceJournal: (line: string) => void = () => {}
  /** The tile's one subscription to the signal server; `generation` is the PTY life of the last event it carried. */
  private tileFeeds = new Map<
    string,
    { feed: TileTurnFeed; subscribe: TurnSignalServer['subscribe']; unsubscribe: () => void; generation: object | null }
  >()
  /** The spawns of each tile id in this run; it survives a restore that keeps the id, so a view can tell which spawn it ran in. */
  private spawnGenerations = new Map<string, number>()

  setTurnSignalUrl(url: string | null): void {
    this.turnSignalUrl = url
  }

  setTurnSignalSubscribe(subscribe: TurnSignalServer['subscribe'] | null): void {
    this.turnSignalSubscribe = subscribe
  }

  /** The global state directory the Skills settings are read from, once per sequence. */
  setSessionSkillsStateDir(dir: string | null): void {
    this.sessionSkillsStateDir = dir
  }

  /** Where the sequence runner, a refused run and a directive waiting behind a sequence leave their Journal lines. */
  setSequenceJournal(journal: (line: string) => void): void {
    this.sequenceJournal = journal
  }

  /** The live PTYs of the tiles: the turn-signal server decides which tile owns a connection from these alone. */
  turnSignalTiles(): Array<TileRef & TilePty> {
    const tiles: Array<TileRef & TilePty> = []
    for (const id of this.runtime.keys()) {
      const generation = this.pty.life(id)
      const ptyPid = this.pty.pid(id)
      if (generation === null || ptyPid === null) continue
      tiles.push({ id, generation, ptyPid, isCurrent: () => this.pty.life(id) === generation })
    }
    return tiles
  }

  private tileFeed(id: string): { feed: TileTurnFeed; generation: object | null } | null {
    const subscribe = this.turnSignalSubscribe
    if (subscribe === null) return null
    const known = this.tileFeeds.get(id)
    if (known?.subscribe === subscribe) return known
    known?.unsubscribe()
    this.tileFeeds.delete(id)
    const entry = {
      feed: createTileTurnFeed((error) => reportError('session', `a turn signal listener of tile ${id} threw`, error)),
      subscribe,
      unsubscribe: () => {},
      generation: null as object | null
    }
    try {
      entry.unsubscribe = subscribe(id, (event) => {
        const before = this.backgroundCounts(id)
        entry.generation = event.generation
        entry.feed.feed(event)
        const after = this.backgroundCounts(id)
        if (before?.subagents !== after?.subagents || before?.shells !== after?.shells) this.broadcast()
      })
    } catch (e) {
      reportError('session', `no turn signal subscription for tile ${id}`, e)
      return null
    }
    this.tileFeeds.set(id, entry)
    return entry
  }

  private backgroundCounts(id: string): SessionBackgroundCounts | null {
    if (!this.hasTurnSignalSource(id)) return null
    const entry = this.tileFeeds.get(id)
    // The feed empties only on the next event, so counts of an earlier PTY life are not read.
    if (entry === undefined || entry.generation !== this.pty.life(id)) return { subagents: 0, shells: 0 }
    return entry.feed.counts()
  }

  private dropTileFeed(id: string): void {
    this.tileFeeds.get(id)?.unsubscribe()
    this.tileFeeds.delete(id)
    this.replayRing.drop(id)
  }

  private dropAllTileFeeds(): void {
    for (const id of [...this.tileFeeds.keys()]) this.dropTileFeed(id)
    this.replayRing.clear()
  }

  ptyReplay(id: string, afterSeq: number, skip: number): PtyReplayPage | null {
    return this.replayRing.read(id, afterSeq, skip)
  }

  private hasTurnSignalSource(id: string): boolean {
    const life = this.pty.life(id)
    return life !== null && this.turnSignalUrl !== null && this.turnSignalSources.get(life) === this.turnSignalUrl
  }

  /** The first condition that keeps the Skills sequences out of this tile, in the order they are checked. */
  private skillEligibility(def: SessionDef): SkillEligibility {
    if (!this.isClaudeSession(def.id)) return { eligible: false, reason: 'not-claude' }
    if (this.runsInSandbox(def)) return { eligible: false, reason: 'sandbox' }
    if (!def.lead && !def.supervisor) return { eligible: false, reason: 'not-lead' }
    if (!this.deckLeadPluginTiles.has(def.id)) return { eligible: false, reason: 'no-lead-plugin' }
    if (this.turnSignalSubscribe === null || !this.hasTurnSignalSource(def.id)) return { eligible: false, reason: 'no-signals' }
    return { eligible: true }
  }

  /** Sandboxed tiles use container telemetry and do not install the host hook. */
  private statusLineSettingsFor(
    def: SessionDef,
    base: string,
    telemetryPluginLoaded: boolean,
    shell: string
  ): string | undefined {
    if (this.getConfig().liveStatusLine === false) return undefined
    if (!isClaudeLaunch(base)) return undefined
    if (!def.supervisor && this.sandboxPeersDir() !== null) return undefined
    if (this.hostSupportsKoryTelemetry(shell) && telemetryPluginLoaded) return undefined
    return this.getStatusLineSettings() || undefined
  }

  setSandboxProvider(
    provider: SandboxProvider,
    transcripts?: SandboxTranscriptLookup,
    peersDir?: () => string | null
  ): void {
    this.getSandboxWrapper = provider
    if (transcripts) this.sandboxTranscripts = transcripts
    if (peersDir) this.sandboxPeersDir = peersDir
  }

  private async cleanupSandbox(id: string, name: string): Promise<void> {
    const inFlight = this.sandboxCleanupInFlight.get(id)
    if (inFlight) return inFlight
    const cleanup = this.sandboxCleanup.get(id)
    if (!cleanup) return
    this.sandboxCleanup.delete(id)
    const done = cleanup().catch((e) => {
      reportError('sandbox', `cleanup failed for "${name}"`, e)
    })
    this.sandboxCleanupInFlight.set(id, done)
    try {
      await done
    } finally {
      this.sandboxCleanupInFlight.delete(id)
    }
  }

  /**
   * Transcripts visible for a session's cwd: the container's when the sandbox
   * owns them, the host's otherwise. One accessor so every resume/discovery
   * site stays consistent (M2).
   */
  private transcriptsOf(cwd: string): TranscriptEntry[] {
    return this.sandboxTranscripts(cwd) ?? listTranscriptIds(this.home, cwd)
  }

  private hasTranscript(cwd: string, id: string): boolean {
    if (!id) return false
    const sandboxed = this.sandboxTranscripts(cwd)
    if (sandboxed) return sandboxed.some((e) => e.id === id)
    return transcriptExists(this.home, cwd, id)
  }

  /**
   * Utility PTYs (the sandbox auth terminal): same PtyManager, so pty:input /
   * pty:resize / pty:data route for free through the existing ipc channels,
   * but the id never enters `defs` — invisible to sessions:list,
   * hasLiveSessions() and workspace capture. Detector feeds on its output are
   * inert (no runtime entry for the id).
   */
  spawnUtility(id: string, cwd: string, opts: { command: string; shell: string; interactive: boolean }): void {
    this.pty.spawn(id, cwd, opts, { KORY_PERMISSION_LEASE: '', CLAUDE_PEERS_DEPOSIT_CAPABILITY: '' })
    this.utilityPtys.add(id)
  }

  /** Whether `id` is a live utility terminal, never a tile: the companion keeps these off a phone. */
  isUtilityPty(id: string): boolean {
    return this.utilityPtys.has(id)
  }

  private killWithTrace(id: string, reason: string): void {
    logInfo('session', `pty kill ${id}: ${reason}`)
    this.pty.kill(id)
  }

  private revokePermissionLeaseHandle(handle: PermissionLeaseHandle | null): void {
    if (!handle) return
    if (this.permissionLeaseHandles.get(handle.tileId) === handle) this.permissionLeaseHandles.delete(handle.tileId)
    this.permissionLeases?.revoke(handle)
  }

  private revokePermissionLease(id: string): PermissionLeaseHandle | null {
    const handle = this.permissionLeaseHandles.get(id) ?? null
    this.revokePermissionLeaseHandle(handle)
    return handle
  }

  private revokeAllPermissionLeases(): void {
    for (const handle of [...this.permissionLeaseHandles.values()]) this.revokePermissionLeaseHandle(handle)
    this.permissionLeases?.revokeAll()
  }

  killUtility(id: string): void {
    this.killWithTrace(id, 'utility terminal')
    this.utilityPtys.delete(id)
  }

  isUtilityAlive(id: string): boolean {
    return this.pty.isAlive(id)
  }

  /** Start the peer_id poll. No auto-restore: the app opens empty (see ctor). */
  start(): void {
    this.sweepStatusFiles()
    this.pollTimer = setInterval(() => this.pollPeerIds(), PEER_POLL_MS)
  }

  stop(): void {
    this.launchAttempts?.cancelAll()
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    this.thinkingDetector.stop()
    this.quotaDetector.stop()
    this.attentionDetector.stop()
    this.startupAckDetector.stop()
    this.screenGuard.stop()
    this.pendingPrompt.clear()
    this.revokeAllPermissionLeases()
    for (const def of this.defs) void this.peerTelemetryPublisher?.stop(def.id)
    this.pty.killAll()
    this.dropAllTileFeeds()
    this.releaseObservers()
  }

  setObserverRemover(remove: (observerId: string) => void): void {
    this.removeObserver = remove
  }

  /** The observation this tile's current process publishes, once its conversation is known. */
  observedIds(tileId: string): ObserverIds | null {
    const life = this.pty.life(tileId)
    const observer = life === null ? undefined : this.observers.get(life)
    if (!observer?.sessionId) return null
    return { observerId: observer.observerId, sessionId: observer.sessionId }
  }

  /**
   * Follows the conversation of each running process, and hands over the observer of each one that ended with no
   * kill left to acknowledge.
   */
  private pollObservers(): void {
    for (const [life, observer] of this.observers) {
      if (this.pty.life(observer.tileId) === life) {
        const record = readDeskSession(startSlotToken(observer.observerId), observer.peersDir)
        const followed = observer.sessionId
        if (followed !== null && record?.source === 'resume' && record.sid !== followed) {
          // Not null: the record stays in its slot, and the next poll would adopt it as a first write.
          observer.sessionId = ''
        } else {
          const next = liveRotationId(record, followed ?? '', followed !== null)
          if (next) observer.sessionId = next
        }
      } else if (!this.pty.hasRetired(observer.tileId)) {
        this.observers.delete(life)
        this.dropObserverFiles(observer)
      }
    }
  }

  /** The observer's slot, then its observation folder. */
  private dropObserverFiles(observer: { observerId: string; peersDir: string }): void {
    clearDeskSessionId(startSlotToken(observer.observerId), observer.peersDir)
    this.removeObserver(observer.observerId)
  }

  /** Disowns every observer before its folder is handed over. */
  private releaseObservers(): void {
    const observers = [...this.observers.values()]
    this.observers.clear()
    for (const observer of observers) this.dropObserverFiles(observer)
  }

  list(): SessionRuntime[] {
    return this.defs.map((d) => this.toRuntime(d))
  }

  /** True if any session PTY is currently alive (scope is locked once true). */
  hasLiveSessions(): boolean {
    return this.defs.some((d) => this.pty.isAlive(d.id))
  }

  /**
   * Launch command for a tile the operator asked to route through the clodex
   * wrapper. The wrapper is a HOST binary and the proxy it discovers listens on
   * the host loopback, so a sandboxed tile -- which runs the command inside the
   * container -- keeps its unwrapped command. Every drop leaves a trace: the
   * operator picked a bridged model and must see why the tile did not get one.
   */
  private bridgedCommand(base: string, sandboxed: boolean): ResolvedCommand {
    if (sandboxed) {
      if (isClodexLaunch(base)) {
        return { command: withoutClodexWrapper(base), wrapperRemoved: 'bridged tile', bridgeIssue: null }
      }
      return {
        command: base,
        wrapperRemoved: null,
        bridgeIssue: 'clodex bridge ignored, sandbox mode owns the launch command'
      }
    }
    if (!base.trim()) {
      return {
        command: base,
        wrapperRemoved: null,
        bridgeIssue: 'clodex bridge ignored, no launch command resolved to wrap'
      }
    }
    const wrapped = withClodexWrapper(base)
    return {
      command: wrapped,
      wrapperRemoved: null,
      bridgeIssue: wrapped === base && !isClodexLaunch(base)
        ? 'clodex bridge ignored, no claude binary in the launch command'
        : null
    }
  }

  private runsInSandbox(def: Pick<SessionDef, 'supervisor'>): boolean {
    return !def.supervisor && this.sandboxPeersDir() !== null
  }

  /**
   * Returned as the `ambiguity` of resolveMcpConfig, which turns it into a
   * reportError trace.
   */
  private sandboxBridgeRefusal(
    input: TeamLeadBridgeInput,
    sanitizedAgent: string,
    marker: boolean,
    supervisor: boolean | undefined
  ): string | undefined {
    if (!this.runsInSandbox({ supervisor }) || !wantsTeamLeadBridge(input, sanitizedAgent, marker)) {
      return undefined
    }
    return SANDBOX_BRIDGE_REFUSAL
  }

  /**
   * A restart or resume replays the stored `mcpConfig`, so a lead tile created
   * on the host and relaunched after the sandbox was enabled would otherwise
   * carry the bridge into the container. A non-supervisor tile in
   * `deckLeadPluginTiles` holds the bridge as its only `mcpConfig`.
   */
  private mcpConfigForLaunch(def: SessionDef): string | undefined {
    if (!def.mcpConfig || !this.deckLeadPluginTiles.has(def.id) || !this.runsInSandbox(def)) return def.mcpConfig
    reportError('session', `team-lead deck-control bridge refused for ${def.name}: ${SANDBOX_BRIDGE_REFUSAL}`)
    return undefined
  }

  /**
   * deck-control hands `hasDeckLeadTools` over only together with the lead
   * bridge it wrote into `mcpConfig`; that pair is the one explicit config
   * resolveMcpConfig cannot refuse, so it is dropped here.
   */
  private withoutSandboxedLeadBridge(input: CreateSessionInput, hasDeckLeadTools: boolean): CreateSessionInput {
    if (!hasDeckLeadTools || !input.mcpConfig?.trim() || !this.runsInSandbox(input)) {
      return input
    }
    reportError('session', `team-lead deck-control bridge refused for ${input.name?.trim() || 'unnamed session'}: ${SANDBOX_BRIDGE_REFUSAL}`)
    return { ...input, mcpConfig: undefined }
  }

  /**
   * The command `def` actually spawns on: its own override, else the configured
   * launch command, rewritten through the clodex wrapper when the tile carries
   * the bridge marker. The ONE place either is resolved, so no spawn path can
   * read `def.command` raw and start a bridged tile on the unwrapped binary.
   * `def.bridge` comes back from persisted session/workspace files, so it is
   * re-validated here as the exact string rather than tested for truthiness.
   */
  private resolveBaseCommand(def: Pick<SessionDef, 'command' | 'bridge' | 'supervisor'>): ResolvedCommand {
    const override = def.command.trim()
    const hasOverride = Boolean(override)
    const base = override || this.launchCommand
    const sandboxed = this.runsInSandbox(def)
    if (def.bridge === 'clodex') return this.bridgedCommand(base, sandboxed)
    if (sandboxed && isClodexLaunch(base)) {
      return {
        command: withoutClodexWrapper(base),
        wrapperRemoved: hasOverride ? 'tile command override' : 'configured launch command',
        bridgeIssue: null
      }
    }
    return { command: base, wrapperRemoved: null, bridgeIssue: null }
  }

  private flagValue(field: string, raw: string | undefined): string {
    const value = sanitizeFlagValue(raw ?? '')
    const rejected = (raw ?? '').trim()
    if (!value && rejected) {
      // The effective agent is read out of input.args, which still reaches the
      // command line verbatim: only the bridge decision loses the value.
      const outcome = field === 'effective agent' ? 'ignored for the bridge decision' : 'flag omitted'
      reportError(
        'session',
        `${field} value refused by the flag allow-list, ${outcome}: ${JSON.stringify(rejected.slice(0, 64))}`
      )
    }
    return value
  }

  /**
   * opts.teamLeadDeckBridge is a separate function parameter, never a property
   * of input: input is forwarded verbatim from a remote-reachable channel, so a
   * boolean field on it could be set directly by a companion client.
   * This only closes the shortcut of setting the flag directly; a caller
   * requesting agent: 'team-lead' still gets the bridge through the normal
   * path.
   * Stays synchronous: an async mint would insert a yield point before
   * defs.push(def) on every create() call, breaking create()'s atomicity.
   */
  create(
    input: CreateSessionInput,
    opts?: { teamLeadDeckBridge?: boolean; hasDeckLeadTools?: boolean; modPlan?: LaunchModPlan }
  ): SessionRuntime {
    if (input.disallowedTools !== undefined && !isToolNameList(input.disallowedTools)) {
      throw new Error('disallowedTools holds a name outside the tool-name allow-list')
    }
    assertClodexContextInput(input.clodexContextTokens)
    const cfg = this.getConfig()
    const agent = this.flagValue('agent', input.agent)
    const model = this.flagValue('model', input.model)
    const args = [
      agent ? `--agent "${agent}"` : '',
      model ? `--model "${model}"` : '',
      input.args?.trim() || ''
    ]
      .filter(Boolean)
      .join(' ')
    input = this.withoutSandboxedLeadBridge(input, opts?.hasDeckLeadTools === true)
    if (input.lead === true && isRemoteCall()) {
      reportError('session', 'the crown was refused for a paired companion', new Error(`session "${input.name?.trim() || 'unnamed session'}": a paired companion cannot take the crown`))
      input = { ...input, lead: undefined }
    }
    // Strict enum, like every other agent-/companion-reachable field that
    // reaches a command line: only the exact string requests the wrapper. It is
    // stored as a marker and applied at every spawn (resolveBaseCommand), so
    // `command` stays the operator's own override and nothing else.
    const bridge = input.bridge === 'clodex' ? 'clodex' : undefined
    let crowned = false
    if (input.lead === true && !input.supervisor) {
      const refusal = this.crownRefusal(input.name?.trim() || 'unnamed session', {
        claude: this.resolveClaudeLaunch({
          command: input.command?.trim() ?? '',
          bridge,
          supervisor: input.supervisor
        }),
        ownMcpConfig: Boolean(input.mcpConfig?.trim()) && opts?.hasDeckLeadTools !== true
      })
      if (refusal) {
        reportError('session', 'the crown was refused for a new tile', new Error(refusal))
        input = { ...input, lead: undefined }
      } else {
        this.assertCrownFree([this.defs.find((d) => d.lead)])
        crowned = true
      }
    }
    // Mirrors the mcpConfig the agent-spawned route already carries, but only
    // when the caller posed opts.teamLeadDeckBridge itself; other callers
    // (template, workspace-restore, one-shot-agent) never pass opts and fall
    // through untouched.
    // Kept in team-lead-bridge.ts, a module with no @shared import, so it stays
    // testable under a plain bun test run.
    const launched = effectiveAgent(agent, input.args)
    const launchedAgent = crowned ? 'team-lead' : this.flagValue('effective agent', launched.agent)
    const teamLeadMarker = opts?.teamLeadDeckBridge === true || crowned
    const resolvedMcpConfig = resolveMcpConfig(
      input,
      launchedAgent,
      teamLeadMarker,
      this.mintTeamLeadBridge,
      reportError,
      launched.ambiguity ?? this.sandboxBridgeRefusal(input, launchedAgent, teamLeadMarker, input.supervisor)
    )
    const mcpConfig = resolvedMcpConfig?.mcpConfig
    const def: SessionDef = {
      id: randomUUID(),
      name: input.name?.trim() || this.defaultName(agent),
      cwd: input.cwd?.trim() || cfg.projectDir,
      // Empty => the resolved launchCommand; a non-empty value overrides it.
      command: input.command?.trim() || '',
      bridge,
      clodexContextTokens: bridge && isClodexContextTokens(input.clodexContextTokens) ? input.clodexContextTokens : undefined,
      args,
      sessionId: '',
      color: input.color?.trim() || paletteColor(cfg.palette ?? DEFAULT_PALETTE, this.defs.length),
      effort: this.flagValue('effort', input.effort),
      // Re-normalised here, not only in the popover: this is the last main-side
      // point before the value becomes an exported env var, and the renderer's
      // sanitizer is typing assistance, not a guarantee.
      role: sanitizeRole(input.role ?? '') || '',
      // Card 3c085f1a: undefined stays undefined (no sanitization/normalisation
      // -- see SessionDef.peerTools's own doc on why this must not collapse
      // to `[]`, unlike `role` right above it).
      peerTools: input.peerTools,
      prompt: input.prompt?.trim() || '',
      // Filled by the ipc layer after `git worktree add` (PLAN C4).
      worktree: input.worktree,
      // Supervisor session (PLAN C5/C8): main-only inputs.
      supervisor: input.supervisor || undefined,
      // Team-lead (PLAN C10): explicit flag; uniqueness enforced below.
      lead: input.lead && !input.supervisor ? true : undefined,
      mcpConfig,
      strictMcpConfig: input.strictMcpConfig === true ? true : undefined,
      disallowedTools: input.disallowedTools?.length ? [...input.disallowedTools] : undefined,
      appendSystemPromptFile: input.appendSystemPromptFile?.trim() || undefined,
      createdAt: Date.now()
    }
    if (wantsDeckLeadPlugin(resolvedMcpConfig, def.supervisor, opts?.hasDeckLeadTools === true)) {
      this.deckLeadPluginTiles.add(def.id)
    }
    this.defs.push(def)
    if (def.lead) this.crown(def)
    this.runtime.set(def.id, {
      status: 'starting',
      exitCode: null,
      peerId: null,
      peerStatus: null,
      activity: 'unknown',
      expired: false,
      rateLimited: false,
      resumeAt: null,
      needsAttention: false,
      ptyAttention: false,
      ptyAttentionSource: null,
      unknownDialog: null,
      hookAttention: false,
      locked: false,
      mintedCallerId: resolvedMcpConfig?.callerId ?? null,
      // Initial value; startPty() (called synchronously below via
      // spawnSession) overwrites it with the authoritative frozen-at-spawn
      // read, so this only avoids a structurally-missing field in the
      // window before that call.
      claudeLaunch: this.resolveClaudeLaunch(def),
      // Fresh session -> announce its arrival once the peer_id resolves. The
      // advanced menu may supply a custom note; otherwise the agent/model/effort
      // default is composed downstream.
      announce: {
        custom: input.announce?.trim() || null,
        agent,
        model,
        effort: def.effort ?? ''
      },
      liveStatus: null,
      liveStatusFaulted: false,
      statusSourceTrusted: false,
      spawnedAt: 0,
      liveStatusSeen: false,
      liveStatusSilenceWarned: false,
      liveStatusAttentionAt: 0
    })
    this.spawnSession(def, 'fresh', opts?.modPlan)
    this.broadcast()
    // Journal hook (PLAN C14): index.ts narrates spawns without diffing lists.
    this.emit('created', this.toRuntime(def))
    return this.toRuntime(def)
  }

  /**
   * Escalates (/exit, then Esc+Ctrl+C+/exit, then SIGTERM) before the terminal
   * cleanup, rather than killing outright.
   * Skips straight to cleanup for a tile already refused for writing
   * (modal/needs-attention/rate-limited) or already closing.
   * forceCleanup is idempotent: a no-op once def is gone, since it can
   * legitimately run twice under that race.
   */
  async remove(id: string): Promise<void> {
    this.launchAttempts?.cancel(id)
    this.revokePermissionLease(id)
    this.revokeHold(id, 'session closing')
    const forceCleanup = (): void => {
      const def = this.defs.find((d) => d.id === id)
      if (!def) return
      this.revokePermissionLease(id)
      this.revokeHold(id, 'session closed')
      this.clearSessionHandoff(id)
      void this.peerTelemetryPublisher?.stop(id)
      this.emit('removed', { id: def.id, name: def.name })
      if (def.sessionId) this.registry.release(def.sessionId)
      this.killWithTrace(id, 'force cleanup')
      void this.cleanupSandbox(def.id, def.name)
      this.thinkingDetector.clear(id)
      this.quotaDetector.clear(id)
      this.attentionDetector.clear(id)
      this.startupAckDetector.clear(id)
      this.screenGuard.clear(id)
      this.oscParsers.delete(id)
      this.activityTrackers.get(id)?.stop()
      this.activityTrackers.delete(id)
      this.pendingPrompt.delete(id)
      this.deckLeadPluginTiles.delete(id)
      this.dropStatusFile(def)
      this.defs = this.defs.filter((d) => d.id !== id)
      this.dropTileFeed(id)
      this.runtime.delete(id)
      this.spawnGenerations.delete(id)
      this.outputAt.delete(id)
      this.lastSequenceViews.delete(id)
      this.waitingDirectives.delete(id)
      this.persist()
      this.broadcast()
    }

    if (this.closingInFlight.has(id)) {
      // Second close on the same id while the first is still escalating:
      // force cleanup NOW (exactly one '/exit' ever reaches the pty) and
      // flag it so the in-flight gracefulClose notices on its next poll.
      this.forcedClose.add(id)
      forceCleanup()
      return
    }

    this.closingInFlight.add(id)
    try {
      const isModal = (): boolean => {
        const screen = this.screenGuard.read(id)
        if (screen.status === 'unavailable') {
          logInfo('session', `close escalation refused for ${id}: screen unavailable ${screen.reason}`)
          return true
        }
        return (
          classifyInjectGuard(screen.snapshot) === 'modal' ||
          !!this.runtime.get(id)?.needsAttention ||
          !!this.runtime.get(id)?.rateLimited
        )
      }
      if (isModal()) {
        forceCleanup()
        return
      }
      const life = this.pty.life(id)
      await gracefulClose({
        write: (data) => this.pty.write(id, data),
        isAlive: () => life !== null && this.pty.isAlive(id) && this.pty.life(id) === life,
        kill: () => this.killWithTrace(id, 'close escalation'),
        delay: (ms) => new Promise((res) => setTimeout(res, ms)),
        exitGraceMs: CLOSE_EXIT_GRACE_MS,
        interruptGraceMs: CLOSE_INTERRUPT_GRACE_MS,
        pollMs: CLOSE_POLL_MS,
        isModal,
        isClosingForced: () => this.forcedClose.has(id),
        cleanup: forceCleanup,
        absoluteDeadlineMs: CLOSE_HARD_DEADLINE_MS
      })
    } catch (e) {
      // Failures before gracefulClose still require terminal cleanup.
      reportError('session', `close escalation failed for ${id}`, e)
      forceCleanup()
    } finally {
      this.closingInFlight.delete(id)
      this.forcedClose.delete(id)
    }
  }

  /**
   * Closes every session and clears the set.
   * Emits 'removed' per destroyed def so the journal entry and token revocation
   * both fire for every closed tile, not only the single-remove path.
   * Caller is expected to have detached/saved the current workspace first; the
   * auto-save guard ignores this empty broadcast.
   */
  closeAll(): void {
    this.launchAttempts?.cancelAll()
    this.revokeAllPermissionLeases()
    for (const d of this.defs) {
      this.revokeHold(d.id, 'sessions closed')
      this.clearSessionHandoff(d.id)
      void this.peerTelemetryPublisher?.stop(d.id)
      this.emit('removed', { id: d.id, name: d.name })
      if (d.sessionId) this.registry.release(d.sessionId)
    }
    this.pty.killAll()
    this.dropAllTileFeeds()
    if (this.defs.length === 0) return
    for (const d of this.defs) void this.cleanupSandbox(d.id, d.name)
    this.thinkingDetector.stop()
    this.quotaDetector.stop()
    this.attentionDetector.stop()
    this.startupAckDetector.stop()
    this.screenGuard.stop()
    this.pendingPrompt.clear()
    this.deckLeadPluginTiles.clear()
    this.defs = []
    this.runtime.clear()
    this.outputAt.clear()
    this.lastSequenceViews.clear()
    this.waitingDirectives.clear()
    this.persist()
    this.broadcast()
  }

  /**
   * Re-reads each live tile's back-channel and adopts a changed real session
   * id, so the persisted id after a /clear is the new one, not the stale
   * pre-clear id.
   * The one-shot discovery track closes after 30s, so a later rotation is
   * invisible to it; only picked up here at save time.
   * After the tile's first real id, adopts only a /clear or compaction it
   * reported itself (sessionIdHistory is reset at each spawn and grows only
   * by adoption), and only when the new id actually has a transcript.
   * Kept off the template path so capturing a template never mutates live
   * session ids.
   */
  refreshLiveSessionIds(): void {
    for (const def of this.defs) {
      if (!this.pty.isAlive(def.id)) continue
      const back = liveRotationId(
        readDeskSession(def.id, this.peersDirFor(def)),
        def.sessionId,
        (def.sessionIdHistory?.length ?? 0) > 0
      )
      if (back && this.hasTranscript(def.cwd, back)) {
        this.adoptRealId(def, def.sessionId, back)
      }
    }
  }

  readClearBackchannelBaseline(tileId: string): string | null {
    const def = this.defs.find((candidate) => candidate.id === tileId)
    if (!def) throw new Error(`tile "${tileId}" no longer exists`)
    return readDeskSession(tileId, this.peersDirFor(def))?.sid ?? null
  }

  async waitForClearBackchannel(
    tileId: string,
    currentSessionId: string,
    baselineSessionId: string | null
  ): Promise<void> {
    const def = this.defs.find((candidate) => candidate.id === tileId)
    if (!def) throw new Error(`tile "${tileId}" no longer exists`)
    await waitForClearDeskSessionRotation(tileId, currentSessionId, {
      baselineSessionId,
      read: () => readDeskSession(tileId, this.peersDirFor(def))
    })
  }

  /**
   * Supervisor is excluded: its token only lives for this app launch, and Home
   * re-spawns it on demand. A strict-MCP tile (a demo tile) is excluded too:
   * its mcpConfig points at a control server that dies with the Deck, and a
   * restored copy would reopen to every user MCP server.
   * The spread here does include mcpConfig; both consumers project through
   * explicit pick-lists rather than a spread, so a live team-lead identity is
   * never captured onto a second tile. Keep those pick-lists explicit.
   */
  captureSessions(): SessionDef[] {
    return this.defs.filter((d) => !d.supervisor && d.strictMcpConfig !== true).map((d) => ({ ...d }))
  }

  /**
   * Replace the session set with a restored one and spawn them in parallel
   * (ids known up front, DESIGN 6.2). Each def is resume-forked unless its
   * transcript is missing (expired -> flagged, not spawned) or its id is already
   * open in this process (double-resume guard).
   */
  restoreFrom(defs: SessionDef[], modPlans?: ReadonlyMap<string, LaunchModPlan>): SessionRuntime[] {
    const preservedAttemptIds = new Set<string>()
    for (const plan of modPlans?.values() ?? []) preservedAttemptIds.add(plan.attemptId)
    this.launchAttempts?.cancelAllExcept(preservedAttemptIds)
    this.revokeAllPermissionLeases()
    for (const d of this.defs) {
      this.revokeHold(d.id, 'workspace restored')
      void this.peerTelemetryPublisher?.stop(d.id)
      this.emit('removed', { id: d.id, name: d.name })
    }
    this.pty.killAll()
    this.dropAllTileFeeds()
    for (const d of this.defs) void this.cleanupSandbox(d.id, d.name)
    this.thinkingDetector.stop()
    this.quotaDetector.stop()
    this.attentionDetector.stop()
    this.startupAckDetector.stop()
    this.screenGuard.stop()
    this.pendingPrompt.clear()
    for (const d of this.defs) {
      if (d.sessionId) this.registry.release(d.sessionId)
    }
    this.runtime.clear()
    this.outputAt.clear()
    this.lastSequenceViews.clear()
    this.waitingDirectives.clear()
    this.defs = defs.map((d, i) => ({
      ...d,
      color: d.color || paletteColor(this.getConfig().palette ?? DEFAULT_PALETTE, i)
    }))
    for (const id of [...this.spawnGenerations.keys()]) {
      if (!this.defs.some((d) => d.id === id)) this.spawnGenerations.delete(id)
    }
    for (const d of this.defs) {
      if (!d.lead) continue
      if (isRemoteCall()) {
        reportError('session', 'the crown was refused for a paired companion', new Error(`session "${d.name}": a paired companion cannot take the crown`))
        delete d.lead
        continue
      }
      const refusal = this.crownRefusal(d.name, { supervisor: d.supervisor, claude: this.resolveClaudeLaunch(d) })
      if (refusal) {
        reportError('session', 'the crown was refused for a restored tile', new Error(refusal))
        delete d.lead
      }
    }
    // Restored data may carry several leads (hand-edited file): keep the first.
    let leadSeen = false
    for (const d of this.defs) {
      if (d.lead && leadSeen) delete d.lead
      if (d.lead) leadSeen = true
    }
    this.deckLeadPluginTiles.clear()
    const mintedCallerIds = new Map<string, string>()
    for (const d of this.defs) {
      const { agent, ambiguity } = effectiveAgent(undefined, d.args)
      const bridgeInput = { name: d.name }
      const crowned = d.lead === true && this.resolveClaudeLaunch(d)
      // A withdrawn tile resolves as no team-lead agent: a false marker would log a refusal at every restore.
      const bridgeAgent = d.leadToolsWithdrawn === true && d.lead !== true ? '' : crowned ? 'team-lead' : (agent ?? '')
      const teamLeadMarker = isTeamLeadAgent(agent) || crowned
      const resolvedMcpConfig = resolveMcpConfig(
        bridgeInput,
        bridgeAgent,
        teamLeadMarker,
        this.mintTeamLeadBridge,
        reportError,
        ambiguity ?? this.sandboxBridgeRefusal(bridgeInput, bridgeAgent, teamLeadMarker, d.supervisor)
      )
      if (wantsDeckLeadPlugin(resolvedMcpConfig, d.supervisor, false)) {
        this.deckLeadPluginTiles.add(d.id)
      }
      d.mcpConfig = resolvedMcpConfig?.mcpConfig
      if (resolvedMcpConfig?.callerId) mintedCallerIds.set(d.id, resolvedMcpConfig.callerId)
    }
    for (const d of this.defs) {
      this.runtime.set(d.id, {
        status: 'exited',
        exitCode: null,
        peerId: null,
        peerStatus: null,
        activity: 'unknown',
        expired: false,
        rateLimited: false,
        resumeAt: null,
        needsAttention: false,
        ptyAttention: false,
        ptyAttentionSource: null,
        unknownDialog: null,
        hookAttention: false,
        locked: false,
        mintedCallerId: mintedCallerIds.get(d.id) ?? null,
        // Initial value; the spawnSession()->startPty() loop right below
        // overwrites it with the authoritative frozen-at-spawn read for
        // every def, same as create() above.
        claudeLaunch: this.resolveClaudeLaunch(d),
        // Restored peers were already announced on their original join -> no
        // re-announce on restore.
        announce: null,
        liveStatus: null,
        liveStatusFaulted: false,
        statusSourceTrusted: false,
        spawnedAt: 0,
        liveStatusSeen: false,
        liveStatusSilenceWarned: false,
        liveStatusAttentionAt: 0
      })
    }
    this.persist()
    this.sweepStatusFiles()
    for (const d of this.defs) {
      const modPlan = modPlans?.get(d.id)
      if (modPlan && this.launchAttempts && !this.launchAttempts.isCurrent(modPlan.attemptId)) {
        reportError('session', 'restored launch plan superseded; tile not launched')
        continue
      }
      this.spawnSession(d, 'resume', modPlan)
      if (modPlan) this.launchAttempts?.complete(d.id, modPlan.attemptId)
    }
    this.broadcast()
    return this.list()
  }

  rename(id: string, name: string): void {
    const def = this.defs.find((d) => d.id === id)
    if (!def) return
    def.name = name.trim() || def.name
    this.persist()
    this.broadcast()
  }

  setColor(id: string, color: string): void {
    const def = this.defs.find((d) => d.id === id)
    if (!def || !color.trim()) return
    def.color = color.trim()
    this.persist()
    this.broadcast()
  }

  setLeadBridgeRevoker(revoke: (id: string) => void): void {
    this.revokeLeadBridge = revoke
  }

  /**
   * Designate `id` as the window's team-lead (PLAN C10). Explicit and unique;
   * the supervisor, a sandboxed tile and a non-Claude tile can never be it.
   * The winner is prepared and relaunched first, so a failure there leaves the
   * crown where it was; then the crown moves and the previous lead is stripped
   * of its bridge and relaunched, a failure there leaving the crown on the
   * winner. An exited tile gets its state written and is not relaunched.
   * `preflight` runs before any write.
   */
  async setLead(
    id: string,
    hooks: { preflight?: (ids: string[]) => Promise<void>; relaunch: (id: string) => Promise<SessionRuntime> }
  ): Promise<SessionRuntime> {
    const winner = this.defs.find((d) => d.id === id)
    if (!winner) throw new Error(`unknown session ${id}`)
    const holdsBridge = this.deckLeadPluginTiles.has(id)
    const refusal = this.crownRefusal(winner.name, {
      supervisor: winner.supervisor,
      claude: this.runtime.get(id)?.claudeLaunch !== false,
      ownMcpConfig: !winner.lead && Boolean(winner.mcpConfig) && !holdsBridge
    })
    if (refusal) throw new Error(refusal)
    if (winner.lead) return this.toRuntime(winner)
    const current = this.defs.find((d) => d.lead)
    this.assertCrownFree([winner, current])
    this.leadMove = new Set(current ? [id, current.id] : [id])
    let minted = false
    try {
      await hooks.preflight?.(current ? [id, current.id] : [id])
      if (!this.defs.includes(winner)) throw new Error(`session "${winner.name}" was removed`)
      if (!holdsBridge) {
        const bridge = this.mintTeamLeadBridge()
        if (!bridge) throw new Error('the deck-control endpoint is not started: the lead bridge cannot be minted')
        winner.mcpConfig = bridge.mcpConfig
        this.deckLeadPluginTiles.add(id)
        this.runtime.get(id)!.mintedCallerId = bridge.callerId
        minted = true
      }
      if (this.pty.isAlive(id)) await hooks.relaunch(id)
      if (!this.defs.includes(winner)) throw new Error(`session "${winner.name}" was removed`)
    } catch (error) {
      if (minted) this.stripLeadBridge(winner)
      this.leadMove = null
      throw error
    }
    try {
      const loser = this.crown(winner)
      this.persist()
      this.broadcast()
      if (loser && this.pty.isAlive(loser.id)) {
        try {
          await hooks.relaunch(loser.id)
        } catch (error) {
          const cause = error instanceof Error ? error.message : String(error)
          throw new Error(`the lead moved to "${winner.name}" but "${loser.name}" was not relaunched: ${cause}`)
        }
      }
      return this.toRuntime(winner)
    } finally {
      this.leadMove = null
    }
  }

  /** The first reason the tile named `name` cannot hold the crown; null when it can. */
  private crownRefusal(
    name: string,
    tile: { supervisor?: boolean; claude: boolean; ownMcpConfig?: boolean }
  ): string | null {
    if (tile.supervisor) return `session "${name}" is the supervisor: it cannot be the lead`
    if (this.runsInSandbox(tile)) return `session "${name}" runs in the sandbox: it cannot be the lead`
    if (!tile.claude) return `session "${name}" does not run Claude Code: it cannot be the lead`
    if (tile.ownMcpConfig) return `session "${name}" has its own MCP config: the lead bridge cannot replace it`
    return null
  }

  /** Throws, before any write, when a lead move or a change on one of `tiles` is under way. */
  private assertCrownFree(tiles: Array<SessionDef | undefined>): void {
    if (this.leadMove) throw new Error('a lead move is already in progress')
    for (const tile of tiles) {
      if (tile && this.roleChanges.has(tile.id)) throw new Error(`session "${tile.name}": a role change is in progress`)
      if (tile && this.restartInFlight.has(tile.id)) throw new Error(`session "${tile.name}": a restart is in progress`)
    }
  }

  /** Moves the crown to `winner`; the tile that held it is marked, stripped of its bridge and returned. */
  private crown(winner: SessionDef): SessionDef | undefined {
    const loser = this.defs.find((d) => d.lead && d !== winner)
    for (const d of this.defs) delete d.lead
    winner.lead = true
    delete winner.leadToolsWithdrawn
    if (loser) {
      loser.leadToolsWithdrawn = true
      this.stripLeadBridge(loser)
    }
    return loser
  }

  private stripLeadBridge(def: SessionDef): void {
    if (!this.deckLeadPluginTiles.has(def.id)) return
    try {
      this.revokeLeadBridge(def.id)
    } catch (error) {
      reportError('session', 'could not revoke the lead bridge of a demoted tile', error)
    }
    this.deckLeadPluginTiles.delete(def.id)
    delete def.mcpConfig
    const runtime = this.runtime.get(def.id)
    if (runtime) runtime.mintedCallerId = null
  }

  /** `preflight` runs under the role lock before any write; a rejection from it changes nothing. */
  async setRole(
    id: string,
    role: string,
    relaunch: () => Promise<SessionRuntime>,
    preflight?: () => Promise<void>
  ): Promise<SessionRuntime> {
    const def = this.defs.find((d) => d.id === id)
    if (!def) throw new Error(`unknown session ${id}`)
    if (def.supervisor) throw new Error(`session "${def.name}" is the supervisor: its role cannot be changed`)
    if (this.runtime.get(id)?.claudeLaunch === false) {
      throw new Error(`session "${def.name}" does not run Claude Code: --resume cannot relaunch it with another role`)
    }
    if (this.roleChanges.has(id)) throw new Error(`session "${def.name}": a role change is already in progress`)
    if (this.leadMove?.has(id)) throw new Error(`session "${def.name}": a lead move is in progress`)
    if (this.restartInFlight.has(id)) throw new Error(`session "${def.name}": a restart is in progress`)
    if (typeof role !== 'string') throw new Error('role must be a string')
    const next = sanitizeRole(role)
    if (next === (def.role ?? '')) return this.toRuntime(def)

    this.roleChanges.add(id)
    try {
      await preflight?.()
      if (!this.defs.includes(def)) throw new Error(`session "${def.name}" was removed`)
      const previous = def.role
      def.role = next || undefined
      this.persist()
      this.broadcast()
      try {
        // An exited tile keeps the value for its next restart: relaunching it would start a process the operator closed.
        if (!this.pty.isAlive(id)) return this.toRuntime(def)
        return await relaunch()
      } catch (error) {
        def.role = previous
        this.persist()
        this.broadcast()
        throw error
      }
    } finally {
      this.roleChanges.delete(id)
    }
  }

  /** True while a role change, a lead move or a restart holds the tile. */
  hasPendingChange(id: string): boolean {
    return this.roleChanges.has(id) || this.leadMove?.has(id) === true || this.restartInFlight.has(id)
  }

  /** The current team-lead runtime, if any. */
  getLead(): SessionRuntime | null {
    const def = this.defs.find((d) => d.lead)
    return def ? this.toRuntime(def) : null
  }

  /**
   * Epoch ms of the last PTY output for a session, or null if it never wrote
   * (PLAN K2: idleness signal for the roadmap lock-release watcher).
   */
  lastOutputAt(id: string): number | null {
    return this.outputAt.get(id) ?? null
  }

  /**
   * Last-seen OSC title/progress/notify snapshot for a session, or null if
   * the session has no live parser (never spawned, or already cleared).
   * Feeding an empty chunk reads the current snapshot without mutating any
   * in-progress continuation state.
   */
  oscSnapshot(id: string): OscSnapshot | null {
    return this.oscParsers.get(id)?.feed('') ?? null
  }

  private oscParserFor(id: string): ReturnType<typeof createOscParser> {
    let p = this.oscParsers.get(id)
    if (!p) {
      p = createOscParser()
      this.oscParsers.set(id, p)
    }
    return p
  }

  /**
   * Lazy-mint, same convention as oscParserFor; the transition callback is
   * wired once here at creation, writing RuntimeState.activity and forwarding
   * session:thinking.
   */
  private activityTrackerFor(id: string): ReturnType<typeof createActivityTracker<NodeJS.Timeout>> {
    let t = this.activityTrackers.get(id)
    if (!t) {
      t = createActivityTracker<NodeJS.Timeout>({
        idleMs: ACTIVITY_IDLE_MS,
        now: Date.now,
        setTimer: (fn, ms) => {
          const timer = setTimeout(fn, ms)
          // Do not keep the event loop alive just for the idle flip (same
          // posture as ThinkingDetector.armIdle).
          if (typeof timer.unref === 'function') timer.unref()
          return timer
        },
        clearTimer: (timer) => clearTimeout(timer)
      })
      t.on((state) => {
        const r = this.runtime.get(id)
        if (!r) return
        r.activity = state
        this.emit('thinking', { id, state })
        this.broadcast()
      })
      this.activityTrackers.set(id, t)
    }
    return t
  }

  /** Per-session quota auto-resume override (context menu). Persisted. */
  setAutoResume(id: string, enabled: boolean): void {
    const def = this.defs.find((d) => d.id === id)
    if (!def) return
    def.autoResume = enabled
    this.persist()
    this.broadcast()
  }

  /**
   * Manual escape hatch for a stuck needsAttention flag: the auto-clearers only
   * fire when the PTY stream moves past the wait screen, which never happens
   * for a false raise or a wait resolved outside the stream.
   * Drops the detector's per-session buffer so a stale partial match cannot
   * instantly re-raise it. Runtime-only, not persisted.
   * Emits manual: true so the consumer does not conflate this with the operator
   * having answered through the terminal.
   */
  clearAttention(id: string): void {
    const r = this.runtime.get(id)
    if (!r || !r.ptyAttention) return
    r.ptyAttentionSource = null
    r.unknownDialog = null
    this.applyAttention(id, r, false, r.hookAttention)
    this.attentionDetector.clear(id)
    this.emit('attention', { id, waiting: false, manual: true } satisfies AttentionEvent)
    this.broadcast()
  }

  /**
   * The hook source of needsAttention, fed by the pending-approvals poll. It
   * never emits 'attention': that event raises a fallback Courrier question
   * and sweeps the tile's rows.
   */
  setHookAwaited(tiles: ReadonlySet<string>): void {
    let changed = false
    for (const [id, r] of this.runtime) {
      const awaited = tiles.has(id) && r.status !== 'exited'
      if (r.hookAttention === awaited) continue
      this.applyAttention(id, r, r.ptyAttention, awaited)
      changed = true
    }
    if (changed) this.broadcast()
  }

  /** 'needs-you' fires when needsAttention rises, whichever source lit it, so a tile is notified once. */
  private applyAttention(id: string, r: RuntimeState, pty: boolean, hook: boolean): void {
    const was = r.needsAttention
    r.ptyAttention = pty
    r.hookAttention = hook
    r.needsAttention = pty || hook
    r.liveStatusAttentionAt = Date.now()
    if (!was && r.needsAttention) this.emit('needs-you', { id })
  }

  /** Kept out of list() so a minted caller id never reaches the renderer or a paired companion. */
  mintedCallerOf(id: string): string | null {
    return this.runtime.get(id)?.mintedCallerId ?? null
  }

  /** True for an embedded lead too, whose caller id the runtime state does not hold. */
  hasDeckLeadTools(id: string): boolean {
    return this.deckLeadPluginTiles.has(id)
  }

  setLocked(id: string, locked: boolean): void {
    const r = this.runtime.get(id)
    if (!r) throw new Error(`unknown session: ${id}`)
    if (typeof locked !== 'boolean') throw new Error('locked must be boolean')
    r.locked = locked
    this.broadcast()
  }

  /**
   * Reorder the session list to match `orderedIds` (drag-and-drop). The new order
   * drives both the sidebar and the tile grid (they map the same list) and is
   * persisted, so it survives restart/restore. Unknown ids are dropped and any
   * live def missing from the list is kept at the end (stale-renderer safety).
   */
  reorder(orderedIds: string[]): void {
    this.defs = reconcileOrder(this.defs, orderedIds)
    this.persist()
    this.broadcast()
  }

  /**
   * Restart a session. A normal session fork-resumes its last id; an EXPIRED one
   * (no transcript) starts fresh with the stored args (the "start new" action of
   * the expired overlay) by clearing its dead id first. `guard` runs with no
   * await before the kill; a throw rejects the restart and nothing is touched.
   */
  restart(
    id: string,
    modPlan?: LaunchModPlan,
    options: { replaceLive?: boolean; guard?: () => void } = {}
  ): Promise<SessionRuntime> {
    const inFlight = this.restartInFlight.get(id)
    if (inFlight) return inFlight

    const def = this.defs.find((d) => d.id === id)
    if (!def) return Promise.reject(new Error(`unknown session ${id}`))
    try {
      options.guard?.()
    } catch (error) {
      return Promise.reject(error)
    }

    const live = this.pty.isAlive(id)
    if (live && options.replaceLive !== true) {
      return Promise.reject(new Error(`session "${def.name}" is live: close it (deck_close_session) or restart it once it has exited`))
    }
    if (!live) this.releaseIfRetiredGone(def)
    if (!live && this.pty.hasRetired(id)) {
      return Promise.reject(new Error(`session "${def.name}": its previous process has not exited yet`))
    }

    this.revokePermissionLease(id)
    void this.peerTelemetryPublisher?.stop(id)
    const restart = (async (): Promise<SessionRuntime> => {
      // Once exit is acknowledged, a failed replacement frees the old reservation; an unacknowledged process keeps it through retiredHolds.
      try {
        if (live) {
          this.emit('generation-end', { id })
          if ((await this.pty.killAndWait(id)) === 'unacknowledged') {
            this.holdUntilRetiredExits(def)
            throw new Error(`session "${def.name}" was not replaced: its process did not exit`)
          }
          this.revokeHold(id, 'pty replaced')
        }
        await this.cleanupSandbox(def.id, def.name)
        if (modPlan && this.launchAttempts && !this.launchAttempts.isCurrent(modPlan.attemptId)) {
          throw new Error('mod launch superseded')
        }
        if (!this.defs.includes(def)) throw new Error('session removed or replaced during restart')
      } catch (error) {
        if (live && !this.retiredHolds.has(def.id)) this.registry.release(def.sessionId)
        throw error
      }
      // spawnSession downgrades to a fresh launch automatically when there is no
      // transcript to resume, so a single 'resume' request covers both cases.
      const refusal = this.spawnSession(def, 'resume', modPlan, live)
      this.broadcast()
      if (refusal !== null) throw new Error(`session "${def.name}" was not ${live ? 'replaced' : 'restarted'}: ${refusal}`)
      return this.toRuntime(def)
    })()
    this.restartInFlight.set(id, restart)
    void restart.then(
      () => this.restartInFlight.delete(id),
      () => this.restartInFlight.delete(id)
    )
    return restart
  }

  write(id: string, data: string): void {
    if (!this.pty.write(id, data) && !this.deadWriteReported.has(id)) {
      this.deadWriteReported.add(id)
      const name = this.defs.find((d) => d.id === id)?.name ?? id.slice(0, 8)
      reportError('session', `input dropped: session "${name}" has no live terminal`)
    }
  }

  screenRead(id: string) {
    return this.screenGuard.read(id)
  }

  resize(id: string, cols: number, rows: number): void {
    if (!validPtyDimensions(cols, rows)) {
      reportError('session', `ignored invalid terminal dimensions for tile "${id}"`)
      return
    }
    this.screenGuard.resize(id, cols, rows)
    if (!this.pty.resize(id, cols, rows)) this.screenGuard.invalidate(id, 'PTY resize failed')
  }

  // ----- internals -----

  /**
   * Spawn a session's PTY IMMEDIATELY (terminal visible at once), then discover
   * Claude's real (minted) session id in the BACKGROUND -- it ignores our
   * --session-id in an interactive PTY + MCP context (see session-transcript).
   * The spawn is never gated behind another session's discovery, so adding /
   * restoring multiple sessions is instant and parallel. A resume whose stored
   * REAL id has no transcript is flagged expired and not spawned.
   */
  private spawnSession(def: SessionDef, mode: SpawnMode, modPlan?: LaunchModPlan, replacing = false): string | null {
    const r = this.runtime.get(def.id)
    if (!r) return null // removed before we got here

    let effectiveMode: SpawnMode = mode
    if (mode === 'resume') {
      // A replacement holds the reservation of the process it just killed.
      if (def.sessionId && this.registry.has(def.sessionId) && !replacing) return null // already live
      // Resume only if there is actually a transcript to resume. A session that
      // was opened but never used leaves no transcript -> there is nothing to
      // resume, so start it FRESH (a working terminal) rather than show a scary
      // "expired" overlay. Claude writes the transcript only after real activity.
      if (!def.sessionId || !this.hasTranscript(def.cwd, def.sessionId)) {
        if (replacing) this.registry.release(def.sessionId)
        effectiveMode = 'fresh'
        def.sessionId = '' // -> startPty mints a new id
      }
    }
    r.expired = false

    const before = new Set(this.transcriptsOf(def.cwd).map((e) => e.id))
    this.spawnGenerations.set(def.id, (this.spawnGenerations.get(def.id) ?? 0) + 1)
    const idBefore = def.sessionId
    this.replayRing.open(def.id)
    try {
      this.startPty(def, effectiveMode, modPlan) // INSTANT
    } catch (error) {
      this.abandonLaunch(def, idBefore, replacing)
      throw error
    }
    if (!this.pty.isAlive(def.id)) {
      this.abandonLaunch(def, idBefore, replacing)
      return 'no process was started, the cause is in the Deck log'
    }
    if (def.sessionId !== idBefore) this.registry.release(idBefore)
    // Fire-and-forget: discovery must never block terminal visibility.
    void this.discoverRealId(def, before)
    return null
  }

  /**
   * Poll the project's transcript dir until the new (Claude-minted) id appears,
   * then adopt it as def.sessionId so the next resume targets the right transcript.
   * Aborts if the PTY dies first or the deadline passes.
   */
  /** ~/.claude/peers dir, derived from the injected home so tests can redirect it. */
  private peersDir(): string {
    return join(this.home, '.claude', 'peers')
  }

  /**
   * Where THIS session's back-channel / peer cache lives. A sandboxed session
   * writes inside its container, into the Deck-owned dir mounted there — never
   * the host `~/.claude/peers`, which stays out of every container's reach
   * (sandbox-command.ts peersDirHost explains why). The supervisor is never
   * sandboxed, so it keeps the host dir.
   */
  private peersDirFor(def: SessionDef): string {
    if (def.supervisor) return this.peersDir()
    return this.sandboxPeersDir() ?? this.peersDir()
  }

  private async discoverRealId(def: SessionDef, before: Set<string>): Promise<void> {
    const placeholder = def.sessionId
    const life = this.pty.life(def.id)
    const deadline = Date.now() + DISCOVERY_DEADLINE_MS
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, DISCOVERY_POLL_MS))
      // A replacement shares the tile's back-channel file: only the loop of the current process may adopt from it.
      const current = this.pty.life(def.id)
      if (current === null || current !== life) return // died or replaced before writing anything

      // Preferred: the deterministic back-channel file keyed by this tile's token
      // (CLAUDE_PEERS_DESK_SESSION = def.id). server.ts writes the real minted id
      // there at /register, so there is no same-cwd ambiguity (D1/D2/D10).
      const back = readDeskSessionId(def.id, this.peersDirFor(def))
      if (back && back !== def.sessionId) {
        this.adoptRealId(def, placeholder, back)
        return
      }

      // Fallback for an older core without the back-channel writer: pick the
      // newest unclaimed transcript that appeared since spawn.
      const claimed = this.registry.snapshot()
      claimed.delete(placeholder) // our own placeholder must not block the match
      const realId = pickDiscoveredId(this.transcriptsOf(def.cwd), before, claimed)
      if (realId && realId !== def.sessionId) {
        this.adoptRealId(def, placeholder, realId)
        return
      }
    }
  }

  /** Swap a session's placeholder id for the discovered real one + persist/notify. */
  private adoptRealId(def: SessionDef, placeholder: string, realId: string): void {
    this.registry.release(placeholder)
    def.sessionIdHistory = pushSessionIdHistory(def.sessionIdHistory, realId)
    def.sessionId = realId
    this.registry.add(realId)
    this.persist()
    this.broadcast()
  }

  private startPty(def: SessionDef, mode: SpawnMode, modPlan?: LaunchModPlan): void {
    this.revokePermissionLease(def.id)
    const cfg = this.getConfig()
    const resolved = this.resolveBaseCommand(def)
    const base = resolved.command
    if (resolved.wrapperRemoved) {
      reportError('session', `clodex bridge removed from ${resolved.wrapperRemoved} for sandbox launch`)
    } else if (resolved.bridgeIssue) {
      reportError('session', resolved.bridgeIssue)
    }
    const sandboxed = this.runsInSandbox(def)
    // The sandbox runs the container's bash; a host line is read by the shell buildShellInvocation picks for the platform.
    const dialect: ShellDialect = sandboxed || this.platform !== 'win32' ? 'posix' : 'powershell'
    const shellOwnsBase = !sandboxed && (cfg.interactiveShell === true || Boolean(cfg.shell))
    const activeMods = hasEnabledMods(cfg.enabledMods)
    const refusal = modPlan && 'refused' in modPlan ? modPlan.refused : modPlan && modPlan.mode !== (sandboxed ? 'sandbox' : 'host') ? 'launch plan mode does not match tile' : activeMods && !modPlan ? 'active mods have no launch plan' : null
    if (refusal) {
      reportError('session', `launch mod plan refused: ${refusal}; tile not launched`)
      const runtime = this.runtime.get(def.id)
      if (runtime) {
        runtime.status = 'exited'
        runtime.exitCode = -1
      }
      this.persist()
      return
    }
    if (modPlan && 'diagnostics' in modPlan) {
      for (const diagnostic of modPlan.diagnostics) {
        reportError('session', `mod "${diagnostic.plugin}" omitted: ${diagnostic.reason}`)
      }
    }
    const argsIssue = isClaudeLaunch(base) ? claudeSettingsIssue(base, def.args, sandboxed, dialect, shellOwnsBase) : undefined
    if (argsIssue) {
      reportError('session', `Claude launch ${argsIssue.replace(/^contain/, 'contains')}; tile not launched`)
      return
    }
    if (isClodexLaunch(base)) this.reportStaleClodexProxy()

    const effective: SpawnMode = mode === 'resume' && def.sessionId ? 'resume' : 'fresh'

    this.pendingPrompt.delete(def.id)
    def.sessionIdHistory = []

    const modDirs = modPlan && 'modDirs' in modPlan ? modPlan.mode === 'host' && this.verifyModWorkingCopy
      ? modPlan.copies.flatMap((copy) => {
          const verified = this.verifyModWorkingCopy!(copy)
          if (verified.ok) return [copy.hostDir]
          reportError('session', `mod "${copy.plugin}" omitted: ${verified.reason}`)
          return []
        })
      : modPlan.modDirs
      : []
    const pluginDirs = this.getPluginDirs(
      this.deckLeadPluginTiles.has(def.id),
      sandboxed,
      modDirs,
      modPlan && 'copies' in modPlan ? modPlan.copies : [],
      def.cwd
    )
    const telemetryPluginLoaded = pluginDirs.some((pluginDir) => basename(pluginDir) === DECK_PLUGIN_DIRNAME)
    const deckLeadPluginDir = pluginDirs.find((pluginDir) => basename(pluginDir) === DECK_LEAD_PLUGIN_DIRNAME)
    let handoffLaunch: SessionHandoffLaunch | null = null
    if (!sandboxed && isClaudeLaunch(base) && this.deckLeadPluginTiles.has(def.id) && deckLeadPluginDir && this.sessionHandoffLaunchProvider && sessionHandoffSupported(this.platform)) {
      const helperPath = join(deckLeadPluginDir, 'bin', 'kory-session-handoff.sh')
      if (!existsSync(helperPath)) {
        reportError('session', `session handoff helper missing (${helperPath})`)
      } else {
        try {
          handoffLaunch = this.sessionHandoffLaunchProvider(def.id, helperPath)
        } catch (error) {
          reportError('session', `session handoff setup failed for "${def.name}"`, error)
        }
      }
    }
    const statusLineSettings = this.statusLineSettingsFor(def, base, telemetryPluginLoaded, cfg.shell)
    const tileSettings = isClaudeLaunch(base) ? buildTileSettings(statusLineSettings, handoffLaunch ?? undefined) : undefined
    const settings = tileSettings ? (sandboxed ? tileSettings : this.writeTileSettingsFile(tileSettings) || undefined) : undefined
    if (isClaudeLaunch(base) && !settings) {
      if (handoffLaunch) this.discardSessionHandoff(handoffLaunch)
      reportError('session', 'tile settings unavailable; tile not launched')
      return
    }
    const fallbackInjected = statusLineSettings !== undefined
    const koryModuleServed =
      !sandboxed && isClaudeLaunch(base) && telemetryPluginLoaded && this.hostSupportsKoryTelemetry(cfg.shell)
    const statusSourceTrusted = fallbackInjected || koryModuleServed

    let command: string
    let commandInput: SessionCommandInput
    let forkedFrom = ''
    if (effective === 'resume') {
      forkedFrom = def.sessionId
      def.sessionId = randomUUID()
      commandInput = {
        baseCommand: base,
        sessionId: def.sessionId,
        prevSessionId: forkedFrom,
        resumeModel: def.bridge === 'clodex' && isClodexLaunch(base) ? this.flagValue('resume model', modelInArgs(def.args)) : undefined,
        effort: this.flagValue('effort', def.effort),
        pluginDirs,
        mcpConfig: this.mcpConfigForLaunch(def),
        strictMcpConfig: def.strictMcpConfig,
        disallowedTools: def.disallowedTools,
        appendSystemPromptFile: def.appendSystemPromptFile,
        settings,
        dialect,
        sandboxed,
        shellOwnsBase,
        mode: 'resume'
      }
      command = buildSessionCommandLine(commandInput)
    } else {
      if (!def.sessionId) def.sessionId = randomUUID()
      commandInput = {
        baseCommand: base,
        sessionId: def.sessionId,
        args: def.args,
        effort: this.flagValue('effort', def.effort),
        pluginDirs,
        mcpConfig: this.mcpConfigForLaunch(def),
        strictMcpConfig: def.strictMcpConfig,
        disallowedTools: def.disallowedTools,
        appendSystemPromptFile: def.appendSystemPromptFile,
        settings,
        dialect,
        sandboxed,
        shellOwnsBase,
        mode: 'fresh'
      }
      command = buildSessionCommandLine(commandInput)
      // The prompt is recorded here rather than passed via argv, since Windows'
      // CommandLineToArgvW mangles it past the first embedded quote.
      // Recorded for the startup-ack handler to type once the tile is up.
      // The guard is per spawn, not per session: def.prompt is never cleared,
      // so every fresh spawn re-arms injection; what it actually prevents is a
      // resume with a real transcript replaying a prompt the agent already saw.
      if (shouldInjectPrompt(effective, def.prompt)) this.pendingPrompt.set(def.id, def.prompt!.trim())
    }

    // Track the live (post-fork) id for the double-resume guard.
    this.registry.add(def.sessionId)

    const r = this.runtime.get(def.id)
    const telemetryCapability = sandboxed ? null : randomBytes(32).toString('hex')
    const telemetryLaunchHash = telemetryCapability === null ? null : createHash('sha256').update(telemetryCapability).digest('hex')

    const sessionEnv = {
      ...this.getScopeEnv(),
      CLAUDE_PEERS_DESK_SESSION: def.id,
      ...(telemetryCapability !== null ? { [TELEMETRY_CAPABILITY_ENV]: telemetryCapability } : null),
      CLAUDE_PEERS_DESK_TILE_CWD: def.cwd,
      CLAUDE_PEERS_ROLE: def.role ?? '',
      CLAUDE_PEERS_SUPERVISOR: def.supervisor === true ? '1' : '0',
      KORY_PERMISSION_LEASE: '',
      CLAUDE_PEERS_DEPOSIT_CAPABILITY: '',
      THALPOS_AUTOSTART: '',
      THALPOS_OBSERVER_ID: '',
      KORY_APPROVAL_MODULE: koryModuleServed ? '1' : '',
      KORY_TURN_SIGNAL_URL: koryModuleServed && this.turnSignalUrl !== null ? this.turnSignalUrl : '',
      ...(fallbackInjected ? { KORY_STATUS_FALLBACK: '1' } : null)
    }
    if (sessionEnv.KORY_TURN_SIGNAL_URL !== '') {
      const noProxy = noProxyWithLoopback(process.env)
      Object.assign(sessionEnv, { NO_PROXY: noProxy, no_proxy: noProxy })
    }
    Object.assign(sessionEnv, clodexContextEnv(def, !sandboxed && isClodexLaunch(base)))
    const peerToolsValue = peerToolsEnvValue(def.peerTools)
    if (peerToolsValue !== undefined) Object.assign(sessionEnv, { CLAUDE_PEERS_TOOLS: peerToolsValue })
    // Always exported, '' included: a value inherited from the process that
    // launched the Deck must never point a tile at another tile's rules or log.
    const ttsr = this.ttsrFiles(def)
    Object.assign(sessionEnv, { CLAUDE_PEERS_TTSR_FILE: ttsr.file, CLAUDE_PEERS_TTSR_LOG: ttsr.log })
    Object.assign(sessionEnv, { KORY_RUN_ANCHOR_ID: this.runAnchorId, KORY_FORKED_FROM: forkedFrom })
    if (handoffLaunch) Object.assign(sessionEnv, handoffLaunch.environment)

    // The supervisor stays on the host because it pilots the Deck through its host-only MCP harness.
    this.sandboxCleanup.delete(def.id)
    let wrapped = false
    if (!def.supervisor) {
      try {
        const wrapper = this.getSandboxWrapper()
        if (wrapper) {
          const needsSandboxTarget = modPlan && 'mode' in modPlan && modPlan.mode === 'sandbox' && modPlan.modDirs.length > 0
          const targetMatches = !needsSandboxTarget || (
            'engine' in modPlan &&
            'containerId' in modPlan &&
            modPlan.engine === wrapper.engine &&
            modPlan.containerId === wrapper.containerId
          )
          if (!targetMatches) {
            if (handoffLaunch) this.discardSessionHandoff(handoffLaunch)
            reportError('session', 'launch mod plan container does not match tile; tile not launched')
            if (r) {
              r.status = 'exited'
              r.exitCode = -1
            }
            this.persist()
            return
          }
          command = wrapper.wrap(def.id, def.sessionId, command, def.cwd, sessionEnv)
          this.sandboxCleanup.set(def.id, () => wrapper.cleanup(def.id))
          wrapped = true
        }
      } catch (e) {
        if (handoffLaunch) this.discardSessionHandoff(handoffLaunch)
        reportError('sandbox', `sandboxed spawn refused for "${def.name}"`, e)
        if (r) {
          r.status = 'exited'
          r.exitCode = -1
        }
        this.persist()
        return
      }
    }
    if (r) {
      r.status = 'running'
      r.exitCode = null
      r.expired = false
      r.rateLimited = false
      r.resumeAt = null
      r.needsAttention = false
      r.ptyAttention = false
      r.ptyAttentionSource = null
      r.unknownDialog = null
      r.hookAttention = false
      r.activity = 'unknown'
      // Freeze the launch classification for the process actually spawned.
      r.claudeLaunch = isClaudeLaunch(base)
    }
    // Fresh process -> fresh detector state (stale buffers/timers dropped).
    this.quotaDetector.clear(def.id)
    this.attentionDetector.clear(def.id)
    this.startupAckDetector.clear(def.id)
    this.screenGuard.clear(def.id)
    // A respawn (restart/resume) mints a fresh OSC continuation state too --
    // an unterminated fragment from the previous process must never bleed
    // into the new one's first chunk. Same reasoning for the activity
    // tracker: a stale titleSeq/timer from the previous process must not
    // bleed into the new one either.
    this.oscParsers.delete(def.id)
    this.activityTrackers.get(def.id)?.stop()
    this.activityTrackers.delete(def.id)
    // sessionId may have just changed (fork-resume) -> persist before/after spawn.
    this.persist()
    // Drop any stale back-channel file from a previous run so discovery cannot
    // read an old id; the core rewrites it with the fresh minted id at register.
    clearDeskSessionId(def.id, this.peersDirFor(def))
    // Same for the statusLine report: the new process must not show the old
    // one's model until its own first statusLine run.
    const clearErr = clearStatusFile(def.id, this.peersDirFor(def))
    if (clearErr) reportError('session', `failed to clear the stale status file of "${def.name}"`, clearErr)
    if (r) {
      r.liveStatus = null
      r.liveStatusFaulted = false
      r.statusSourceTrusted = statusSourceTrusted
      r.spawnedAt = Date.now()
      r.liveStatusSeen = false
      r.liveStatusSilenceWarned = false
      r.liveStatusAttentionAt = 0
    }
    if (!sandboxed && isClaudeLaunch(base)) sessionEnv.CLAUDE_PEERS_DEPOSIT_CAPABILITY = mintDepositCapability()
    if (!sandboxed && isClaudeLaunch(base)) sessionEnv.THALPOS_OBSERVER_ID = randomUUID()
    if (!sandboxed && isClaudeLaunch(base) && cfg.thalposAutostart === true && this.thalposDetector?.().usable === true) {
      sessionEnv.THALPOS_AUTOSTART = '1'
      if (!this.thalposTraced.has(def.id)) {
        this.thalposTraced.add(def.id)
        logInfo('thalpos', `THALPOS_AUTOSTART exported to the tile "${def.name}"`)
      }
    }
    const launch = planTileLaunch({
      platform: this.platform,
      sandboxed,
      wrapped,
      shellOwnsBase,
      command: buildSessionCommand(commandInput),
      deckPid: process.pid,
      launcher: () => this.presentTileLauncher(def.id)
    })
    let permissionLease: PermissionLeaseHandle | null = null
    if (!sandboxed && isClaudeLaunch(base) && this.permissionLeases) {
      try {
        permissionLease = this.permissionLeases.createLease(def.id)
        this.permissionLeaseHandles.set(def.id, permissionLease)
        sessionEnv.KORY_PERMISSION_LEASE = this.permissionLeases.descriptor(permissionLease)
      } catch (e) {
        this.revokePermissionLeaseHandle(permissionLease)
        reportError('session', `permission lease setup failed for "${def.name}"`, e)
      }
    }
    const clodexClaudePath = this.platform === 'win32' && !sandboxed && isClodexLaunch(base) ? this.patchedClaudePath(def.id) : undefined
    this.clearSessionHandoff(def.id)
    try {
      this.pty.spawn(
        def.id,
        def.cwd,
        { command, shell: cfg.shell, interactive: cfg.interactiveShell, ...(launch ? { launch } : {}), ...(clodexClaudePath ? { clodexClaudePath } : {}) },
        sessionEnv,
        ({ id, cols, rows }) => this.screenGuard.start(id, cols, rows)
      )
      const spawnedLife = this.pty.life(def.id)
      if (spawnedLife !== null && sessionEnv.THALPOS_OBSERVER_ID !== '') {
        const observerId = sessionEnv.THALPOS_OBSERVER_ID
        this.observers.set(spawnedLife, { tileId: def.id, observerId, peersDir: this.peersDirFor(def), sessionId: null })
      }
      if (spawnedLife !== null && sessionEnv.KORY_TURN_SIGNAL_URL !== '') {
        this.turnSignalSources.set(spawnedLife, sessionEnv.KORY_TURN_SIGNAL_URL)
        this.tileFeed(def.id)
      }
      if (telemetryLaunchHash !== null && !wrapped) this.peerTelemetryPublisher?.start(def.id, telemetryLaunchHash)
      if (handoffLaunch) this.sessionHandoffLaunches.set(def.id, handoffLaunch)
      this.deadWriteReported.delete(def.id)
    } catch (e) {
      this.screenGuard.clear(def.id)
      if (handoffLaunch) this.discardSessionHandoff(handoffLaunch)
      // Keep a synchronous spawn failure visible as an exited tile.
      reportError('session', `spawn failed for "${def.name}" (cwd: ${def.cwd})`, e)
      this.revokePermissionLeaseHandle(permissionLease)
      void this.cleanupSandbox(def.id, def.name)
      if (r) {
        r.status = 'exited'
        r.exitCode = -1
      }
    }
  }

  /**
   * A launch that started no process leaves the tile resumable: its previous
   * session id back, the id this launch minted freed, and the previous id freed
   * only when this launch held it (a replacement).
   */
  private abandonLaunch(def: SessionDef, idBefore: string, replacing: boolean): void {
    if (def.sessionId !== idBefore) this.registry.release(def.sessionId)
    if (replacing) this.registry.release(idBefore)
    def.sessionId = idBefore
    this.persist()
  }

  /** A killed process that never acknowledged may still run: its session id stays reserved until it exits. */
  private holdUntilRetiredExits(def: SessionDef): void {
    this.retiredHolds.set(def.id, def.sessionId)
    const wait = (): void => {
      const timer = setTimeout(() => {
        if (!this.releaseIfRetiredGone(def)) wait()
      }, RETIRED_POLL_MS)
      if (typeof timer.unref === 'function') timer.unref()
    }
    wait()
  }

  /** True once the tile holds no reservation for a killed process; a removed tile's id was freed by its removal. */
  private releaseIfRetiredGone(def: SessionDef): boolean {
    const held = this.retiredHolds.get(def.id)
    if (held === undefined) return true
    if (this.defs.includes(def) && this.pty.hasRetired(def.id)) return false
    this.retiredHolds.delete(def.id)
    if (this.defs.includes(def)) this.registry.release(held)
    return true
  }

  private toRuntime(def: SessionDef): SessionRuntime {
    const r = this.runtime.get(def.id)
    const alive = this.pty.isAlive(def.id)
    return {
      ...def,
      status: alive ? (r?.status === 'starting' ? 'starting' : 'running') : 'exited',
      exitCode: r?.exitCode ?? null,
      pid: this.pty.pid(def.id),
      peerId: r?.peerId ?? null,
      peerStatus: r?.peerStatus ?? null,
      activity: r?.activity ?? 'unknown',
      expired: r?.expired ?? false,
      rateLimited: r?.rateLimited ?? false,
      resumeAt: r?.resumeAt ?? null,
      needsAttention: r?.needsAttention ?? false,
      attentionSource: r?.ptyAttention ? (r.hookAttention ? 'both' : 'pty') : r?.hookAttention ? 'hook' : undefined,
      locked: r?.locked ?? false,
      // Read from RuntimeState, never recomputed here (card fd1914cc
      // correction) -- single source of truth, frozen at spawn by startPty.
      // No runtime yet: leans "it's claude" (see isClaudeSession's doc).
      claudeLaunch: r?.claudeLaunch ?? true,
      liveStatus: r?.liveStatus ?? null,
      windowsPty: this.windowsPty,
      skillEligibility: this.skillEligibility(def),
      spawnGeneration: this.spawnGenerations.get(def.id) ?? 0,
      backgroundCounts: this.backgroundCounts(def.id)
    }
  }

  /**
   * Resolves whether `def` runs the Claude Code CLI itself, from the SAME
   * fully-resolved command startPty spawns (resolveBaseCommand: own override,
   * else the configured launch command, else either of them wrapped) -- asking
   * the question of the pre-bridge text would answer for a command no tile
   * ever runs. Used ONLY to seed the initial RuntimeState.claudeLaunch at
   * create()/restoreFrom() and by startPty to set the authoritative
   * frozen-at-spawn value -- never called afterward to re-derive a live
   * session's answer (see RuntimeState.claudeLaunch).
   */
  private resolveClaudeLaunch(def: Pick<SessionDef, 'command' | 'bridge' | 'supervisor'>): boolean {
    return isClaudeLaunch(this.resolveBaseCommand(def).command)
  }

  /**
   * True when `id`'s live session runs the Claude Code CLI itself, read
   * from the value RuntimeState.claudeLaunch froze at spawn time (card
   * fd1914cc correction) -- never recomputed from the CURRENT
   * `this.launchCommand`/`def.command`, which could answer differently
   * than what this session's own PTY actually started on. No runtime state
   * yet (not spawned, or already removed): leans "it's claude, don't
   * inject" per the asymmetry documented on quotaGateActive below -- a
   * silently-skipped non-claude resume is safer than a silent double
   * injection.
   */
  private isClaudeSession(id: string): boolean {
    const r = this.runtime.get(id)
    return r ? r.claudeLaunch : true
  }

  /**
   * True when the Deck must not type the auto-resume keystrokes into a claude
   * session; gates only the default path where autoResume is undefined, never
   * an explicit per-session override. Detection runs either way.
   * An operator who explicitly sets autoResume (true or false) always wins over
   * this gate.
   */
  private quotaGateActive(id: string): boolean {
    const def = this.defs.find((d) => d.id === id)
    // No def (already removed, or a race on a dying PTY's trailing data):
    // lean gate-ACTIVE, the same "unknown -> assume claude" direction
    // isClaudeSession documents above. Functionally inert either way here
    // (autoResume() and the 'limit'/'resume-due' handlers already no-op on
    // a missing def/runtime), but kept coherent on purpose rather than
    // silently pointing the opposite way (team-lead mutation review).
    if (!def) return true
    return def.autoResume === undefined && this.isClaudeSession(id)
  }

  /**
   * Injects Escape, a 100ms settle, then 'continue' + Enter, exactly what a
   * human would type.
   * Fires only when quotaGateActive(id) is false, auto-resume is enabled, the
   * PTY is alive, the episode is still open and the CLI does not resume it by
   * itself: that Escape would cancel the CLI's own resume.
   */
  private autoResume(id: string): void {
    const def = this.defs.find((d) => d.id === id)
    const r = this.runtime.get(id)
    if (!def || !r) return
    if (this.quotaGateActive(id)) return
    const enabled = def.autoResume ?? this.getConfig().autoResumeQuota
    if (!enabled || !r.rateLimited || !this.pty.isAlive(id)) return
    if (this.quotaDetector.hasNativeResume(id)) {
      logInfo('quota', `auto-resume skipped for ${id}: the CLI resumes this episode by itself and an Escape would cancel it`)
      return
    }

    const life = this.pty.life(id)
    if (!this.mayTypeAutomatically(id, life, 'auto-resume escape')) return
    if (!this.pty.write(id, '\x1b')) return
    const t = setTimeout(() => {
      if (!this.pty.isAlive(id)) return
      if (!this.mayTypeAutomatically(id, life, 'auto-resume continue')) return
      if (!this.pty.write(id, 'continue')) return
      if (!this.pty.write(id, '\r')) return
      this.emit('quota', { id, limited: true, resetAt: r.resumeAt, resumed: true })
    }, 100)
    if (typeof t.unref === 'function') t.unref()
  }

  /** Direct startup and quota writes bypass TileInjector, so they fail closed on unreadable or unknown screens. */
  private mayTypeAutomatically(id: string, life: object | null, sequence: string, quiet = false): boolean {
    const r = this.runtime.get(id)
    if (!r) return false
    if (this.pty.life(id) !== life) {
      if (!quiet) logInfo('attention', `${sequence} not typed into ${id}: the session was restarted meanwhile`)
      return false
    }
    if (!r.claudeLaunch) return true
    const read = this.screenGuard.read(id)
    const refusal =
      r.ptyAttentionSource === 'unknown-dialog'
        ? 'an unknown dialog waits for the operator'
        : read.status === 'unavailable'
          ? `the screen cannot be read (${read.reason})`
          : inspectUnknownDialog(read.snapshot) !== null
            ? 'the screen shows an unknown dialog'
            : null
    if (refusal === null) return true
    if (!quiet) logInfo('attention', `${sequence} not typed into ${id}: ${refusal}`)
    return false
  }

  /** True when a readable screen does not show the dev-channels warning, e.g. the operator answered it by hand. */
  private startupWarningGone(id: string): boolean {
    const read = this.screenGuard.read(id)
    return read.status === 'ready' && !detectChannelsWarning(read.snapshot.lines.join(''))
  }

  /** Whether a refused startup acknowledgement can still succeed: same PTY life, no unknown dialog, screen only lagging. */
  private startupAckMayRetry(id: string, life: object | null): boolean {
    const r = this.runtime.get(id)
    if (!r || this.pty.life(id) !== life || r.ptyAttentionSource === 'unknown-dialog') return false
    return screenMayBecomeReadable(this.screenGuard.read(id))
  }

  /** The detector source lighting a tile's PTY attention, null when it is down. */
  attentionSourceOf(id: string): AttentionSource | null {
    return this.runtime.get(id)?.ptyAttentionSource ?? null
  }

  /** Types a command into tile `id` once its earlier injections are done. */
  injectCommand(
    id: string,
    command: string,
    directive: SequenceWaitingDirective,
    idleWaitMs: number = DIRECTIVE_IDLE_WAIT_MS
  ): Promise<DirectiveOutcome> {
    const started = this.queueBehindSequence(id, directive)
    return this.injector.inTurn(id, (isCurrent) => {
      started()
      return this.injector.injectCommand(id, command, idleWaitMs, isCurrent)
    })
  }

  /** Holds tile `id` for a whole injection sequence; injections inside it take no further turn. */
  serializeTile<T>(id: string, fn: (inject: InTurnInject) => Promise<T>, directive: SequenceWaitingDirective): Promise<T> {
    const started = this.queueBehindSequence(id, directive)
    return this.injector.serializeTile(id, (inject) => {
      started()
      return fn(inject)
    })
  }

  /** Lists `directive` on the tile's sequence view while a sequence holds the tile; the returned call ends the wait. */
  private queueBehindSequence(id: string, directive: SequenceWaitingDirective): () => void {
    if (!this.sequenceSlots.has(id)) return () => {}
    this.sequenceJournal(`directive ${directive} on tile ${id} waits behind a running sequence`)
    const entry = { directive }
    this.waitingDirectives.set(id, [...(this.waitingDirectives.get(id) ?? []), entry])
    this.emitSequenceView(id)
    let pending = true
    return () => {
      if (!pending) return
      pending = false
      const rest = (this.waitingDirectives.get(id) ?? []).filter((e) => e !== entry)
      if (rest.length === 0) this.waitingDirectives.delete(id)
      else this.waitingDirectives.set(id, rest)
      this.emitSequenceView(id)
    }
  }

  private emitSequenceView(id: string): void {
    const view = this.lastSequenceViews.get(id)
    if (!view) return
    this.emit('sequence', { ...view, waitingDirectives: (this.waitingDirectives.get(id) ?? []).map((e) => e.directive) })
  }

  /** Holds tile `id` with no ceiling until `fn` settles or the hold is revoked. */
  holdTile<T>(id: string, fn: (hold: TileHold) => Promise<T>): Promise<T> {
    return this.injector.holdTile(id, fn)
  }

  /** Ends the running hold of tile `id`; false when it has none. */
  revokeHold(id: string, reason: string): boolean {
    return this.injector.revokeHold(id, reason)
  }

  runSequence(id: string, input: SequenceInput, journal: (line: string) => void): SequenceHandle {
    const subscribe = this.turnSignalSubscribe
    const slot: { handle: SequenceHandle | null } = { handle: null }
    const spawnGeneration = this.spawnGenerations.get(id) ?? 0
    const run = ++this.sequenceRuns
    const handle = runSequence(
      {
        holdTile: async (tile, fn) => this.holdTile(tile, fn),
        subscribe: (tile, listener) => {
          const entry = this.tileFeed(tile)
          if (entry === null) throw new Error(`tile ${tile} has no turn signal feed`)
          return entry.feed.listen(listener)
        },
        backgroundTasks: (tile) => {
          const entry = this.tileFeed(tile)
          return entry !== null && entry.generation === this.pty.life(tile) ? entry.feed.backgroundTasks() : null
        },
        onState: (view) => {
          const full = { ...view, spawnGeneration, run }
          // A revoked sequence reports its stop after its tile was removed or restored: emit it, keep nothing.
          if (!this.defs.some((d) => d.id === view.tileId) || this.spawnGenerations.get(view.tileId) !== spawnGeneration) {
            this.emit('sequence', { ...full, waitingDirectives: [] })
            return
          }
          this.lastSequenceViews.set(view.tileId, full)
          this.emitSequenceView(view.tileId)
        },
        life: (tile) => this.pty.life(tile),
        hasSource: (tile) => subscribe !== null && this.hasTurnSignalSource(tile),
        tryClaim: (tile) => {
          if (this.sequenceSlots.has(tile)) return null
          this.sequenceSlots.set(tile, slot)
          // A directive queued before this sequence's first view must not re-emit the previous, maybe dismissed, one.
          this.lastSequenceViews.delete(tile)
          return () => {
            this.sequenceSlots.delete(tile)
          }
        },
        clock: { setTimeout, clearTimeout },
        mintNonce: () => randomBytes(8).toString('hex'),
        journal,
        reportError: (message, error) => reportError('session', message, error)
      },
      id,
      input
    )
    slot.handle = handle
    return handle
  }

  /** Cancels the sequence running in tile `id`; false when none runs. */
  cancelSequence(id: string): boolean {
    const handle = this.sequenceSlots.get(id)?.handle
    if (!handle) return false
    handle.cancel()
    return true
  }

  /** Types the next step of the sequence in tile `id` without waiting for background tasks; false when none runs. */
  overrideQuiescence(id: string): boolean {
    const handle = this.sequenceSlots.get(id)?.handle
    if (!handle) return false
    handle.override()
    return true
  }

  /** Runs the Skills sequence of `moment` in tile `id`; the command lines are read here and never leave the main process. */
  async runSkillSequence(id: unknown, moment: unknown, mode?: unknown): Promise<SessionSkillRunResult> {
    const refuse = (reason: SessionSkillRefusal, detail?: string, tile?: string): SessionSkillRunResult => {
      this.sequenceJournal(`skill sequence${tile === undefined ? '' : ` on tile ${tile}`}: refused (${detail === undefined ? reason : `${reason}: ${detail}`})`)
      return detail === undefined ? { status: 'refused', reason } : { status: 'refused', reason, detail }
    }
    const stopMode = mode === 'soft' || mode === 'hard' ? mode : null
    if (typeof id !== 'string' || !SKILL_MOMENTS.includes(moment as SkillMoment) || (moment === 'stop' ? stopMode === null : mode !== undefined)) {
      return refuse('bad-request')
    }
    const def = this.defs.find((d) => d.id === id)
    if (!def) return refuse('unknown-tile')
    const eligibility = this.skillEligibility(def)
    if (!eligibility.eligible) return refuse('not-eligible', eligibility.reason, id)
    let settings: ReturnType<typeof readSessionSkills>
    try {
      if (this.sessionSkillsStateDir === null) throw new Error('no skills state directory')
      settings = readSessionSkills(this.sessionSkillsStateDir)
    } catch (e) {
      reportError('session', `skills settings unreadable, no sequence started on tile ${id}`, e)
      return refuse('settings-unreadable', undefined, id)
    }
    const plan = moment === 'stop' ? assembleSkillSequence('stop', settings, stopMode as StopMode) : assembleSkillSequence(moment as 'start' | 'end', settings)
    if ('refused' in plan) return refuse('command-refused', `${plan.moment} line ${plan.line}: ${plan.reason}`, id)
    const handle = this.runSequence(id, plan, (line) => this.sequenceJournal(line))
    handle.result.catch((e) => reportError('session', `skill sequence on tile ${id} failed`, e))
    const early = await Promise.race([handle.result, Promise.resolve(null)])
    if (early?.status !== 'refused') return { status: 'started' }
    return early.reason === 'bad-plan' || early.reason === 'no-source' || early.reason === 'sequence-active'
      ? { status: 'refused', reason: early.reason }
      : { status: 'refused', reason: 'command-refused', detail: early.reason }
  }

  /** The operator's stop: it never waits behind a queued directive or a magic_compact, and it ends the tile's running hold. */
  injectCommandOutOfTurn(id: string, command: string, idleWaitMs: number): Promise<DirectiveOutcome> {
    this.revokeHold(id, 'operator stop')
    return this.injector.injectCommand(id, command, idleWaitMs)
  }

  injectOnEmptyComposer(id: string, command: string, idleWaitMs: number): Promise<DirectiveOutcome> {
    return this.injector.injectOnEmptyComposer(id, command, idleWaitMs)
  }

  sequenceActive(id: string): boolean {
    return this.sequenceSlots.has(id)
  }

  /**
   * Bare, non-idle-gated ESC write: Pause/Hard act on the process immediately
   * rather than asking the agent to wrap up.
   * Exactly one ESC, never doubled: the installed CLI has at least one screen
   * where a second Escape quits the session instead of interrupting it.
   * 'pause' routes through the same screen-state refusal injectCommand uses,
   * since pause's contract is explicitly reversible; 'hard' skips the gate
   * because ending the session by force is in its contract.
   * mode has no default, deliberately: a default here would let a future caller
   * silently get the ungated path.
   */
  interrupt(id: string, mode: 'pause' | 'hard'): 'interrupted' | 'no-terminal' | InjectRefusal {
    if (!this.pty.isAlive(id)) return 'no-terminal'
    if (mode === 'pause') {
      const screen = this.screenGuard.read(id)
      if (screen.status === 'unavailable') {
        logInfo('session', `pause interruption screen-unavailable for ${id}: ${screen.reason}`)
        return 'screen-unavailable'
      }
      const guard = inspectInjectGuard(screen.snapshot)
      if (guard.state === 'modal') {
        const line = guard.line === undefined ? '' : ` at line ${guard.line}`
        logInfo('session', `pause interruption refused-modal for ${id}: screen guard ${guard.rule}${line}`)
        return 'refused-modal'
      }
      if (this.runtime.get(id)?.needsAttention) {
        logInfo('session', `pause interruption needs-attention for ${id}`)
        return 'needs-attention'
      }
      if (this.runtime.get(id)?.rateLimited) {
        logInfo('session', `pause interruption rate-limited for ${id}`)
        return 'rate-limited'
      }
    }
    if (!this.pty.write(id, '\x1b')) return 'no-terminal'
    return 'interrupted'
  }

  /**
   * Watch a tile's terminal output until `test` returns a non-null value or the
   * timeout/PTY-death ends the wait (CT4, magic-compact capture). `test` runs on
   * a rolling, length-capped buffer of recent output; the first non-null result
   * resolves the promise. Read-only: it only observes the 'data' stream, never
   * writes. Returns null on timeout or if the PTY exits first.
   */
  async waitForOutput<T>(
    id: string,
    timeoutMs: number,
    test: (buf: string) => T | null
  ): Promise<T | null> {
    if (!this.pty.isAlive(id)) return null
    return new Promise<T | null>((resolve) => {
      let buf = ''
      let done = false
      const finish = (val: T | null): void => {
        if (done) return
        done = true
        this.off('data', onData)
        this.off('exit', onExit)
        this.off('generation-end', onExit)
        clearTimeout(timer)
        resolve(val)
      }
      const onData = (e: { id: string; data: string }): void => {
        if (e.id !== id) return
        buf += e.data
        if (buf.length > OUTPUT_SCAN_CAP) buf = buf.slice(-OUTPUT_SCAN_CAP)
        const r = test(buf)
        if (r !== null && r !== undefined) finish(r)
      }
      const onExit = (e: { id: string }): void => {
        if (e.id === id) finish(null)
      }
      const timer = setTimeout(() => finish(null), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.on('data', onData)
      this.on('exit', onExit)
      // A killed replaced process emits no exit.
      this.on('generation-end', onExit)
    })
  }

  private pollPeerIds(): void {
    let changed = false
    for (const def of this.defs) {
      const r = this.runtime.get(def.id)
      if (r && this.pollLiveStatus(def, r)) changed = true
    }
    if (changed) this.broadcast()
    this.pollObservers()
    void this.refreshPeerIds()
  }

  /** Resolve through broker ownership because descendants can overwrite local identity caches. */
  private async refreshPeerIds(): Promise<void> {
    const getScope = this.getTilePeerScope
    if (!getScope) return
    this.peerPoller ??= new TilePeerPoller({
      tileIds: () => this.defs.map((d) => d.id),
      isAlive: (id) => this.pty.isAlive(id),
      currentPeer: (id) => this.runtime.get(id)?.peerId,
      fetch: (deskSessions) => {
        const { endpoint, groupId, secret } = getScope()
        return fetchTilePeers({ groupId, secret, deskSessions }, { endpoint })
      },
      currentStatus: (id) => this.runtime.get(id)?.peerStatus ?? null,
      setPeer: (id, next) => this.applyPeerId(id, next),
      setStatus: (id, next) => {
        const r = this.runtime.get(id)
        if (r) r.peerStatus = next
      },
      report: (e) =>
        reportError('session', 'could not resolve tile peer ids from the broker, keeping the last known ones', e)
    })
    if (await this.peerPoller.tick()) this.broadcast()
  }

  private applyPeerId(id: string, next: string | null): void {
    const r = this.runtime.get(id)
    if (!r) return
    if (next !== r.peerId) {
      if (next) {
        this.emit('peer-resolved', {
          id,
          peerId: next,
          previousPeerId: r.peerId,
          intent: r.announce
        })
        r.announce = null
      }
      r.peerId = next
    }
  }

  /** A tile closed for good leaves no status or statusLine cache file behind in the peers dir. */
  private dropStatusFile(def: SessionDef): void {
    const err = clearStatusFile(def.id, this.peersDirFor(def))
    if (err) reportError('session', `failed to remove the status file of "${def.name}"`, err)
    const cacheErr = clearStatusLineCache(def.id, this.peersDirFor(def))
    if (cacheErr) reportError('session', `failed to remove the statusLine cache of "${def.name}"`, cacheErr)
  }

  /**
   * Remove old status/cache leftovers of tiles this Deck does not know, from
   * the host peers dir the hook writes into. Age-gated (sweepStaleStatusFiles):
   * the dir is shared with other live Decks whose tiles are unknown here.
   */
  private sweepStatusFiles(): void {
    const res = sweepStaleStatusFiles(
      this.peersDir(),
      this.defs.map((d) => d.id),
      Date.now()
    )
    for (const { file, error } of res.errors) {
      reportError('session', `failed to sweep a stale statusLine file (${file})`, error)
    }
  }

  /**
   * Refresh one tile's statusLine report from its status file. Returns true
   * when the displayed value changed. A dead tile shows no report.
   */
  private pollLiveStatus(def: SessionDef, r: RuntimeState): boolean {
    let next: SessionLiveStatus | null = null
    const alive = this.pty.isAlive(def.id)
    const read = pollStatusFile(
      { alive, enabled: r.statusSourceTrusted, spawnedAt: r.spawnedAt },
      () => readStatusFile(def.id, this.peersDirFor(def))
    )
    if (read.kind !== 'absent') r.liveStatusSeen = true
    if (
      statusSilenceOverdue({
        alive,
        enabled: r.statusSourceTrusted,
        spawnedAt: r.spawnedAt,
        now: Date.now(),
        reported: r.liveStatusSeen,
        warned: r.liveStatusSilenceWarned,
        needsAttention: r.needsAttention,
        lastAttentionAt: r.liveStatusAttentionAt
      })
    ) {
      r.liveStatusSilenceWarned = true
      reportError('session', statusSilenceMessage(def.name))
    }
    if (read.kind === 'ok') {
      next = read.status
      r.liveStatusFaulted = false
    } else if (read.kind === 'absent') {
      r.liveStatusFaulted = false
    } else if (!r.liveStatusFaulted) {
      r.liveStatusFaulted = true
      if (read.kind === 'error') {
        reportError('session', `failed to read the status file of "${def.name}"`, read.error)
      } else {
        reportError('session', `status file of "${def.name}" refused (${read.reason})`)
      }
    }
    if (read.kind === 'ok') {
      this.peerTelemetryPublisher?.publish(def.id, {
        model: read.status.model,
        modelId: read.status.modelId,
        contextPct: read.status.contextPct,
        contextWindow: read.status.contextWindow,
        observedAt: read.status.at
      })
    }
    if (sameLiveStatus(r.liveStatus, next)) {
      if (r.liveStatus && next && next.at > r.liveStatus.at) {
        r.liveStatus = { ...r.liveStatus, at: next.at, contextTokens: next.contextTokens }
      }
      return false
    }
    r.liveStatus = next
    return true
  }

  /**
   * Default tile name. With an agent it reads as the agent name ("developer"),
   * otherwise "peer". Collisions take the smallest free numeric suffix among the
   * current sessions ("developer", then "developer 2", "developer 3"...).
   */
  private defaultName(agent?: string): string {
    const base = agent && agent.trim() ? agent.trim() : 'peer'
    const taken = new Set(this.defs.map((d) => d.name))
    if (!taken.has(base)) return base
    for (let n = 2; n < 1000; n++) {
      const candidate = `${base} ${n}`
      if (!taken.has(candidate)) return candidate
    }
    return `${base} ${Date.now()}`
  }

  /** Colour the next auto-assigned session would get (create-menu preview). */
  peekNextColor(): string {
    return paletteColor(this.getConfig().palette ?? DEFAULT_PALETTE, this.defs.length)
  }

  private persist(): void {
    saveSessions(this.defs)
  }

  private broadcast(): void {
    this.emit('changed', this.list())
  }
}
