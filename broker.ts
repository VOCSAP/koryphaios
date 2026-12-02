#!/usr/bin/env bun
/**
 * Singleton HTTP server on 127.0.0.1:<port>, SQLite-backed.
 * Persists session identity across reconnects and routes messages between
 * grouped peers.
 */

import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  bindHostRefusal,
  brokerMode,
  isLoopbackBrokerUrl,
  loadConfig,
  operatorTrustFilePath,
  settingsFilePath,
  upstreamUrl,
  parseBooleanFlag,
} from "./shared/config.ts";
import {
  BROKER_ID_REGEX,
  LOT_CONFLICT_BRANCH_MAX,
  LOT_CONFLICT_LOTS_MAX,
  LOT_CONFLICT_PAGE,
  LOT_CONFLICT_PAGE_BYTES,
  LOT_FACT_PAGE,
  LOT_FRONTIER_MAX,
  LOT_STATE_PAGE,
  LOT_TOMBSTONE_PAGE,
  QUEUE_MUTATION_ID_REGEX,
  adoptAck,
  adoptPull,
  canonicalAutonomousDelta,
  canonicalLotBase,
  canonicalLotFact,
  canonicalLotResolution,
  compareLot,
  defaultQueueDelta,
  freezeBase,
  judgeFact,
  judgeTombstone,
  linkedLots,
  lotFactHeads,
  lotGestureDelta,
  lotResolutionSizeRefusal,
  lotSendDelayPasses,
  lotStartFrontier,
  lotStructureHolds,
  mergeLotDeltas,
  parseAutonomousDelta,
  pickLotConflictSummary,
  planApply,
  proposeLots,
  readLotMutationReceipt,
  readLotPullPage,
  readWireLotFact,
  rebaseLotDeltas,
  settleFactFromRow,
  takeLotPage,
  validateResolution,
  wireDeltaLots,
  type AutonomousDelta,
  type LotBase,
  type LotCitation,
  type LotFact,
  type LotMutationReceipt,
  type LotPlanCard,
  type LotPullCursors,
  type LotPullPage,
  type LotReading,
  type LotResolutionOutcome,
  type LotSnapshot,
  type LotSyncState,
  type PendingLotSettlement,
  type UpstreamLotSnapshot,
} from "./shared/roadmap-lot-sync.ts";
import {
  MAX_OPEN_DELEGATED_TASKS,
  isDelegationTaskAction,
  isDelegationTaskId,
  taskLabelFromText,
  validateDeadlineSec,
  validateTaskLabel,
  type DelegationTaskStatus,
} from "./shared/delegated-task.ts";
import { createLogger, coreLogDir } from "./shared/logger.ts";
import { projectKeyCaseRefusal, validateProjectKey } from "./shared/project-key.ts";
import { roadmapTitleRefusal } from "./shared/roadmap-title.ts";
import {
  DISPATCH_OPERATIONS_DDL,
  atomicDispatchCapability,
  dispatchStateTag,
  runAtomicDispatch,
  type AtomicDispatchDeps,
  type AtomicDispatchHttp,
  type LotSendRecord,
} from "./shared/roadmap-dispatch-atomic.ts";
import {
  CONTEXT_DEPOSIT_MAX_BODY_BYTES,
  CONTEXT_RESUME_VERSION,
  REGISTER_RESUME_VERSION,
  isAttemptIdShape,
  isCapabilityHashShape,
  isCapabilityShape,
  isDepositIdShape,
  hashCapability,
  validateGitFacts,
  type ContextDepositRefusal,
  type ContextDepositResponse,
} from "./shared/context-buffer.ts";
import { ContextRegistry } from "./shared/context-registry.ts";
import {
  messageContextFromTelemetry,
  messageContextWireFields,
  validateMessageContextPair,
  validateTileTelemetryRequest,
} from "./shared/peer-telemetry.ts";
import { createPeerTelemetryImportCache, createPeerTelemetryRegistry } from "./shared/peer-telemetry-registry.ts";
import type { MessageContextSnapshot, MessageContextSource, PeerTelemetrySnapshot } from "./shared/peer-telemetry.ts";
import { guardedInterval as guardInterval } from "./shared/guarded-interval.ts";
import { envInt, type EnvIntRule } from "./shared/env-int.ts";
import { measureWriterGeneration } from "./shared/process-generation.ts";
import {
  keepsActiveWithoutHeartbeat,
  mayStayActiveWithoutHeartbeat,
  pidExists,
  relayPidAlive,
  resumeRefusal,
  type ResumeCandidate,
} from "./shared/relay-liveness.ts";
import {
  formatRoadmapContextDocumentHeader,
  formatRoadmapContextDocumentOmission,
  ROADMAP_CONTEXT_DOCUMENT_OUTPUT_MAX_CHARS,
  ROADMAP_CONTEXT_DOCUMENT_OMITTED_ID_MAX,
} from "./shared/types.ts";
import { mirrorStaleSec, mirrorStaleWarning } from "./shared/peer-staleness.ts";
import { loadOrCreateSecretKey, openSecret, sealSecret, secretHint } from "./shared/secret-box.ts";
import { NotificationRegistry, type RegistryStore } from "./notify/registry.ts";
import { TelegramChannel } from "./notify/telegram.ts";
import { DiscordChannel } from "./notify/discord.ts";
import { NtfyChannel, type NtfyConfig } from "./notify/ntfy.ts";
import {
  encodePairingPayload,
  isValidTopic,
  normalizeNtfyServer,
  NTFY_TOPIC_HEX_LEN,
  optionButtons,
} from "./notify/ntfy-protocol.ts";
import { channelAnswerResult } from "./notify/format.ts";
import type {
  AnswerRefusal,
  ChannelBinding,
  ChannelHost,
  ChannelKind,
  NotificationChannel,
} from "./notify/types.ts";
import { validateDraftPayload } from "./shared/graph-draft.ts";
import {
  resolveProvenGraphDraftPeer,
  isGraphDraftAuthError,
  type GraphDraftScopeDeps,
  type GraphDraftPeerRow,
} from "./shared/graph-draft-scope.ts";
import {
  createSqliteRoadmapContextAppendCasStore,
  mapRoadmapContextAppendFailure,
  parseRoadmapContextMaxChars,
  runRoadmapContextAppendCas,
} from "./shared/roadmap-append-cas.ts";
import {
  createSqliteRoadmapContextDocumentCasStore,
  isValidRoadmapContextDocumentText,
  runRoadmapContextDocumentDeportCas,
  validateRoadmapContextDocumentLimits,
} from "./shared/roadmap-context-document-cas.ts";
import { formatRoadmapStaleSaveError, isRoadmapStaleSaveError } from "./shared/roadmap-append.ts";
import { isValidQueueRank } from "./shared/roadmap-queue.ts";
import {
  applyLotQueueDelta,
  applyQueueDelta,
  canonicalLotQueueDelta,
  canonicalQueueDelta,
  diffToDeltaOps,
  fitsQueueDeltaLimits,
  lotQueueDeltaCardIds,
  lotQueueDeltaLots,
  lotQueueDeltaMovedIds,
  parseLotQueueDelta,
  parseQueueDeltaOps,
  QUEUE_DELTA_MAX_IDS,
  queueDeltaCardIds,
  queueDeltaMovedIds,
  queueToWaves,
  rankMoveToDeltaOps,
  type LotQueueDeltaOp,
  type QueueDeltaOp,
  wavesToRanks,
} from "./shared/roadmap-queue-delta.ts";
import {
  DEFAULT_ROADMAP_LOT_ID,
  allocateLotColor,
  closedLotExpired,
  ROADMAP_FILE_FORMAT,
  ROADMAP_ID_REGEX,
  ROADMAP_LOT_COLOR_COUNT,
  ROADMAP_LOT_NAME_MAX,
  readRoadmapLotEntries,
  type RoadmapExportResponse,
  type RoadmapImportLotsRequest,
  type RoadmapImportLotsResponse,
  type RoadmapLotFileEntry,
  isNamedRoadmapLot,
  lotForRank,
  moveLotMembers,
  type RoadmapLot,
  type RoadmapLotCreateRequest,
  type RoadmapLotCreateResponse,
  type RoadmapLotGrantRequest,
  type RoadmapLotGrantResponse,
  type RoadmapLotListRequest,
  type RoadmapLotListResponse,
  type RoadmapLotMoveRequest,
  type RoadmapLotMoveResponse,
  type RoadmapLotCloseRequest,
  type RoadmapLotCloseResponse,
  type RoadmapLotExecutionStateRequest,
  type RoadmapLotExecutionStateResponse,
  type RoadmapLotRemoveSendRequest,
  type RoadmapLotRemoveSendResponse,
  type RoadmapLotResumeRequest,
  type RoadmapLotResumeResponse,
  type RoadmapLotOrderRequest,
  type RoadmapLotOrderResponse,
  type RoadmapLotRefusalCode,
  type RoadmapLotRenameRequest,
  type RoadmapLotRenameResponse,
  type RoadmapLotShutRequest,
  type RoadmapLotShutResponse,
} from "./shared/roadmap-lot.ts";
import {
  formatLotExecutionRefusal,
  isHeldByWindow,
  judgeLotExecution,
  lotExecutionInterruption,
  lotExecutionRefusalStatus,
  type LotExecution,
  type LotExecutionAct,
  type LotExecutionPresence,
  type LotExecutionRefusal,
  type LotExecutionSubject,
  type LotInstanceSubject,
  type LotInterruptionReason,
  type LotRunWindow,
} from "./shared/roadmap-execution.ts";
import { resolveRoadmapDateFilter, type RoadmapDateWindow } from "./shared/roadmap-date-filter.ts";
import {
  adoptedContentDate,
  changeOriginRefusal,
  contentDateAfterWrite,
  readContentDate,
} from "./shared/roadmap-content-date.ts";
import {
  contentEquals,
  isSweepOnlyStatusChange,
  mergeReopen,
  parseSyncContent,
  pickSyncContent,
} from "./shared/roadmap-sync.ts";
import {
  resolveRoadmapLock,
  refusesInactiveClaim,
  refusesInactiveToggle,
  refusesParkedArchive,
  isParked,
  matchesLockOwner,
  refusesForeignGroupReorder,
  matchesLockScope,
  resolveLockedGroup,
  resolveLockedByToken,
  resolveKeptLockedAt,
} from "./shared/roadmap-lock.ts";
import {
  APPROVAL_ANSWER_KINDS,
  APPROVAL_VIAS,
  approvalWaitTimeoutSec,
  deriveInstanceRef,
  deriveTokenId,
  INBOX_GATES,
  isInboxEntryId,
  sanitizeAnswerForPty,
  validateApprovalAnswers,
  validateApprovalDraft,
  validateCloseReason,
  type ApprovalOperation,
  type InboxGate,
} from "./shared/approval.ts";
import { settledOutcome } from "./shared/approval-outcome.ts";
import { buildAnswerNotice, buildClosedNotice } from "./shared/approval-notice.ts";
import { OPERATOR_TRUST_VERSION, parseOperatorTrust, type OperatorTrust } from "./shared/operator-trust.ts";
import {
  createApprovalAuth,
  approvalWhere,
  approvalTileWhere,
  approvalActorWhere,
  messageEntryActorWhere,
  inboxActorClosure,
  authorizeInboxEntry,
  stampInsert,
  assertStampSessionRef,
  isAuthError,
  type ApprovalScope,
  type AuthResult,
  type InboxInstanceBinding,
} from "./shared/approval-scope.ts";
// Card bf76d37f: the dispatch outcome is written by the Deck and READ BACK by
// an agent, so it crosses the same boundary as an approval answer and gets the
// same flattening. shared/text.ts is the dependency-free leaf (shared/approval.ts
// pulls node:crypto), which is why these two live there.
import { approvalTextFlags, stripControl, truncate } from "./shared/text.ts";
import type {
  RegisterRequest,
  RegisterResponse,
  HeartbeatRequest,
  SetSummaryRequest,
  ListPeersRequest,
  SendMessageRequest,
  SendMessageResponse,
  DelegatedTask,
  DelegationContext,
  DelegationTaskRef,
  DelegationsCloseRequest,
  DelegationsCloseResponse,
  DelegationsAttachRequest,
  DelegationsAttachResponse,
  TrackingUnavailableReason,
  UntrackedReplyPolicy,
  DelegationsListRequest,
  DelegationsListResponse,
  PollMessagesRequest,
  PollMessagesResponse,
  DisconnectRequest,
  UnregisterRequest,
  SetIdRequest,
  SetIdResponse,
  GroupStatsResponse,
  AnnounceRequest,
  AnnounceResponse,
  AtomicDispatchIntent,
  AtomicDispatchRefusal,
  RoadmapArchiveRequest,
  RoadmapArchiveResponse,
  RoadmapDirective,
  RoadmapFacetBucket,
  RoadmapFacets,
  RoadmapItem,
  RoadmapKind,
  RoadmapLevel,
  RoadmapListRequest,
  RoadmapListResponse,
  RoadmapLockParkRequest,
  RoadmapLockParkResponse,
  RoadmapLockReleaseRequest,
  RoadmapLockReleaseResponse,
  RoadmapPriority,
  RoadmapLotQueueDeltaConflict,
  RoadmapLotQueueDeltaResponse,
  RoadmapQueueDeltaConflict,
  RoadmapQueueDeltaRequest,
  RoadmapQueueDeltaResponse,
  RoadmapQueueBlockCode,
  RoadmapLotOfflineStatus,
  RoadmapQueueOutboxRefusal,
  RoadmapReorderRequest,
  RoadmapReorderResponse,
  RoadmapStatus,
  RoadmapTriage,
  RoadmapUpsertRequest,
  RoadmapUpsertResponse,
  RoadmapContextAppendRequest,
  RoadmapContextAppendResponse,
  RoadmapContextDocument,
  RoadmapContextDocumentDeportRequest,
  RoadmapContextDocumentDeportResponse,
  RoadmapContextDocumentGetRequest,
  RoadmapContextDocumentGetResponse,
  RoadmapContextDocumentListRequest,
  RoadmapContextDocumentListResponse,
  RoadmapContextDocumentSyncPullRequest,
  RoadmapContextDocumentSyncPullResponse,
  RoadmapContextDocumentSyncPushRequest,
  RoadmapContextDocumentSyncPushResponse,
  RoadmapContextDocumentSyncRow,
  GraphDraft,
  GraphDraftAddRequest,
  GraphDraftAddResponse,
  GraphDraftListRequest,
  GraphDraftListResponse,
  GraphDraftOpenRequest,
  GraphDraftOpenResponse,
  GraphDraftStatus,
  DispatchRequest,
  DispatchRequestAddLotRequest,
  DispatchRequestAddRequest,
  DispatchRequestAddResponse,
  DispatchRequestListRequest,
  DispatchRequestListResponse,
  DispatchRequestOutcome,
  DispatchRequestResolveRequest,
  DispatchRequestResolveResponse,
  DispatchRequestStatus,
  TilePeer,
  TilePeersRequest,
  TilePeersResponse,
  DispatchedCard,
  DispatchRefusalReason,
  Approval,
  ApprovalAddRequest,
  ApprovalAddResponse,
  ApprovalAnswers,
  ApprovalAuthProof,
  ApprovalClaimRequest,
  ApprovalClaimResponse,
  ApprovalDanger,
  ApprovalDeliveredRequest,
  ApprovalDeliveredResponse,
  ApprovalListRequest,
  ApprovalListResponse,
  ApprovalQuestion,
  ApprovalReplyRoute,
  ApprovalStatus,
  ApprovalTokenMintRequest,
  ApprovalTokenMintResponse,
  ApprovalTokenRevokeRequest,
  ApprovalTokenRevokeResponse,
  ApprovalVia,
  ApprovalWaitRequest,
  ApprovalWaitResponse,
  ApprovalWithdrawRequest,
  ApprovalWithdrawResponse,
  OperatorInboxRequest,
  OperatorInboxResponse,
  OperatorInboxMessage,
  OperatorInboxPurgeRequest,
  OperatorInboxPurgeResponse,
  OperatorInboxReplyRequest,
  OperatorInboxReplyResponse,
  InboxCloseRequest,
  InboxCloseResponse,
  InboxListItem,
  InboxListRequest,
  InboxListResponse,
  InboxMessageEntryView,
  InboxEntryStateView,
  InboxCloseAuthority,
  Peer,
  PublicPeer,
  Message,
  DeliveredMessage,
  GroupId,
  InstanceToken,
  RoadmapLockScope,
  RoadmapSyncConflict,
  RoadmapSyncConflictsRequest,
  RoadmapSyncConflictsResponse,
  RoadmapSyncContent,
  RoadmapSyncLockAction,
  RoadmapSyncLockClaimResponse,
  RoadmapSyncLockInactiveResponse,
  RoadmapSyncLockReleaseResponse,
  RoadmapSyncLockRequest,
  RoadmapSyncPullRequest,
  RoadmapSyncPullResponse,
  RoadmapSyncLotBase,
  RoadmapSyncPushConflict,
  RoadmapSyncPushItem,
  RoadmapSyncPushRequest,
  RoadmapSyncPushResponse,
  RoadmapSyncFactsRefusalCode,
  RoadmapLotMutationReason,
  RoadmapLotMutationRefusalCode,
  RoadmapLotMutationResponse,
  RoadmapLotMutationState,
  RoadmapLotConflictDetail,
  RoadmapLotConflictSummary,
  RoadmapLotFactBranch,
  RoadmapLotMutationBranch,
  RoadmapLotTombstone,
  RoadmapLotUpstreamRev,
  RoadmapSyncFactsRequest,
  RoadmapSyncFactsResponse,
  RoadmapSyncResolveRequest,
  RoadmapSyncResolveResponse,
  RoadmapSyncLotResolveRequest,
  RoadmapSyncLotResolveResponse,
  RoadmapSyncLotRelayRequest,
  RoadmapSyncLotPendingResponse,
  RoadmapSyncResolveRefusalCode,
  RoadmapLotPendingResolution,
  RoadmapLotResolutionDecision,
  RoadmapLotResolutionRefusalCode,
  RoadmapSyncOfflineReason,
  RoadmapSyncRow,
  RoadmapSyncState,
  RoadmapSyncStatus,
  FederatedMessage,
  FederatedPeer,
  WsFrame,
  FederationRelayPeer,
  FederationSendRequest,
  FederationStatus,
  FederationSyncRequest,
  FederationSyncResponse,
} from "./shared/types.ts";
import {
  DECK_INSTANCE_TOKEN,
  DECK_PEER_ID,
  OPERATOR_INSTANCE_TOKEN,
  OPERATOR_PEER_ID,
  RESERVED_PEER_IDS,
  ROADMAP_IMPORT_COLUMNS,
  ROADMAP_SYNC_CONTENT_FIELDS,
  ROADMAP_TRIAGE_ROLES,
  type RoadmapImportColumn,
  isSentinelInstanceToken,
  SENTINEL_DEFINITIONS,
  SENTINEL_INSTANCE_TOKENS,
} from "./shared/types.ts";

const config = await loadConfig(process.env);
const PORT = config.port;
const DB_PATH = config.db;
const BIND_HOST = config.bind_host ?? "127.0.0.1";
const BROKER_TOKEN = config.broker_token ?? null;
const DELEGATION_POLICY = config.delegation_policy;
const DORMANT_TTL_HOURS = parseInt(
  process.env.CLAUDE_PEERS_DORMANT_TTL_HOURS ?? "24",
  10
);
const PEER_ID_REGEX = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
// Card a2f61172: deliberately a SEPARATE constant from PEER_ID_REGEX even
// though the pattern is identical today -- widening one must never widen
// the other, since peer_id and role are different fields with different
// authorization consequences.
const ROLE_REGEX = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
const ACTIVITY_TIMEOUT_MS = parseInt(process.env.CLAUDE_PEERS_ACTIVITY_TIMEOUT_SEC ?? "1800", 10) * 1000;
const WS_IDLE_TIMEOUT_SEC = parseInt(process.env.CLAUDE_PEERS_WS_IDLE_TIMEOUT_SEC ?? "600", 10);
// Floored at 1 s, not 10: a federation test drives the sweep to seconds to
// watch a silent replica's peers fall dormant; production keeps the defaults.
const ACTIVE_STALE_SEC = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_ACTIVE_STALE_SEC ?? "120", 10)
);

// Rolling file log (PLAN-observabilite-erreurs O1/O2). The broker daemon often
// outlives the stderr of whoever spawned it (server.ts spawns it detached), so
// it must own its on-disk trail. Console mirroring keeps `bun broker.ts` usable.
const log = createLogger({ dir: coreLogDir(), name: "broker" }).child("broker");

const DAY_SEC = 86_400;
/** `envInt` over this process's environment, reporting to the broker log. */
const envDuration = (name: string, rule: EnvIntRule): number =>
  envInt(name, process.env[name], rule, (message, context) => log.warn(message, context));

const SWEEP_INTERVAL_SEC = envDuration("CLAUDE_PEERS_DORMANT_SWEEP_SEC", {
  min: 1,
  max: DAY_SEC,
  fallback: 60,
  belowMin: "min",
});
const CLEAN_INTERVAL_MS =
  envDuration("CLAUDE_PEERS_CLEAN_INTERVAL_SEC", { min: 1, max: DAY_SEC, fallback: 30, belowMin: "min" }) * 1000;
// Roadmap work-lock sweep (PLAN K2): TTL without any write on the item, grace
// period before an owner-less lock is released, and sweep cadence.
const LOCK_TTL_SEC = Math.max(1, parseInt(process.env.CLAUDE_PEERS_LOCK_TTL_SEC ?? "21600", 10));
const LOCK_GRACE_SEC = Math.max(1, parseInt(process.env.CLAUDE_PEERS_LOCK_GRACE_SEC ?? "600", 10));
const LOCK_SWEEP_SEC = envDuration("CLAUDE_PEERS_LOCK_SWEEP_SEC", {
  min: 1,
  max: DAY_SEC,
  fallback: 60,
  belowMin: "fallback",
});
// Card aaf4537d: a PARKED card (Pause stop) is immune to the two clauses
// above for up to this long -- its own, dedicated env var, never mixed with
// LOCK_TTL_SEC/LOCK_GRACE_SEC (a park is an operator's 24h decision, not an
// ordinary staleness timeout). Default 86400s (24h).
const LOCK_PARK_TTL_SEC = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_LOCK_PARK_TTL_SEC ?? "86400", 10)
);
// How long the controller of a lot execution may stay silent before the lot is interrupted.
const LOT_EXECUTION_TTL_SEC = envDuration("CLAUDE_PEERS_LOT_EXECUTION_TTL_SEC", {
  min: 1,
  max: DAY_SEC,
  fallback: 600,
  belowMin: "fallback",
});
const FLUSH_MAX_COUNT = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_FLUSH_MAX_COUNT ?? "20", 10)
);
const FLUSH_MAX_AGE_HOURS = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_FLUSH_MAX_AGE_HOURS ?? "24", 10)
);
const MESSAGE_TTL_DAYS = envDuration("CLAUDE_PEERS_MESSAGE_TTL_DAYS", {
  min: 1,
  max: 3650,
  fallback: 7,
  belowMin: "fallback",
});
// A dead-session cutoff for operator_inbox_sessions GC (Courrier lot 1C, card
// 1e81ee7b). 5 minutes (30 missed polls at the Deck's INBOX_POLL_MS = 10_000,
// desktop/src/main/index.ts) turned out too short: a SLEEPING (not dead)
// machine misses it in minutes while its Deck and agents are still alive,
// and a reaped session re-seeds at MAX(id), losing its own unread backlog on
// its next poll. 24h aligns with the dormant-peer retention window instead
// -- long enough for sleep/suspend, short enough to still reap Decks that
// are actually gone.
const OPERATOR_INBOX_SESSION_TTL_MIN = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_OPERATOR_INBOX_SESSION_TTL_MIN ?? "1440", 10)
);
const PURGE_INTERVAL_SEC = envDuration("CLAUDE_PEERS_PURGE_INTERVAL_SEC", {
  min: 60,
  max: DAY_SEC,
  fallback: 3600,
  belowMin: "min",
});
const CLOSED_LOT_TTL_DAYS = envDuration("CLAUDE_PEERS_CLOSED_LOT_TTL_DAYS", {
  min: 1,
  max: 3650,
  fallback: 30,
  belowMin: "fallback",
});

// Replication (DESIGN-OFFLINE-REPLICA). BROKER_MODE is read from the ONE
// function that decides it, so the broker and its clients cannot disagree on
// the deployment shape; UPSTREAM_URL is non-null only in replica mode.
const BROKER_MODE = brokerMode(config);
const UPSTREAM_URL = upstreamUrl(config);
// The upstream ROLE, opted into on its own. Holding a broker_token makes a
// broker authenticated, not somebody's upstream: without this flag the three
// replication routes are refused even to a caller presenting the right Bearer,
// so a deployment never starts serving replicas by accident.
const SERVE_REPLICAS = config.serve_replicas;
/** Whether this upstream receives the facts of lots processed offline. Off unless asked for. */
const LOT_OFFLINE_UPSTREAM =
  BROKER_MODE !== "replica" && SERVE_REPLICAS && parseBooleanFlag(process.env.CLAUDE_PEERS_LOT_OFFLINE, false);
/** Whether this replica asks its upstream for what lots processed offline need. Off unless asked for. */
const LOT_OFFLINE_REPLICA =
  BROKER_MODE === "replica" && parseBooleanFlag(process.env.CLAUDE_PEERS_LOT_OFFLINE, false);
// Cadence of the replication pass. Floored at 200 ms: a lower value would
// spend the broker's time on round-trips rather than on serving its clients.
const SYNC_TICK_MS = envDuration("CLAUDE_PEERS_SYNC_TICK_MS", {
  min: 200,
  max: DAY_SEC * 1000,
  fallback: 5000,
  belowMin: "min",
});
// Ceiling of a pull page, applied to the caller's `limit` as well as used as
// its default.
const SYNC_PULL_LIMIT_MAX = 500;
// Rows pushed per pass: an offline burst is drained over several passes rather
// than in one long series of round-trips that would delay the next pull.
const SYNC_PUSH_BATCH = 50;
// With offline lots a pass reads its push candidates by pages, past the cards held back, up to this many pages.
const SYNC_PUSH_PAGE = SYNC_PUSH_BATCH;
const SYNC_PUSH_PAGES_MAX = 20;
// With offline lots, the queue mutations a pass sends at most: each lot born offline is a chain of its own.
const SYNC_QUEUE_DELTAS_MAX = 50;
// Failure backoff ceiling, and the number of consecutive failures that flips
// the online state to offline (one success flips it back).
const SYNC_BACKOFF_MAX_MS = 60_000;
const SYNC_OFFLINE_AFTER_FAILURES = 2;
// Mirror rows have no heartbeat of their own -- their freshness is the
// federation link's -- so the sweep gives them a longer cutoff, derived from
// the longest interval between two passes, than a heartbeating peer's
// ACTIVE_STALE_SEC.
const MIRROR_ACTIVE_STALE_SEC = mirrorStaleSec(ACTIVE_STALE_SEC, SYNC_BACKOFF_MAX_MS, SYNC_TICK_MS);
/** A replica's copy of an upstream peer; an upstream's relay of a replica's peer sets relay_id too. */
const MIRROR_ROW_SQL = "(via IS NOT NULL AND relay_id IS NULL)";

const bindRefusal = bindHostRefusal(config.bind_host, BROKER_TOKEN);
if (bindRefusal) {
  log.error(`${bindRefusal}, exiting`);
  process.exit(1);
}

type OperatorTrustSnapshot =
  | { state: "ready"; trust: OperatorTrust }
  | { state: "unconfigured" }
  | { state: "invalid" };

function loadOperatorTrustSnapshot(): OperatorTrustSnapshot {
  const path = operatorTrustFilePath(settingsFilePath(process.env));
  if (!existsSync(path)) return { state: "unconfigured" };
  try {
    return { state: "ready", trust: parseOperatorTrust(readFileSync(path, "utf8")) };
  } catch (error) {
    log.error("operator trust policy is invalid", error);
    return { state: "invalid" };
  }
}

const operatorTrustSnapshot = loadOperatorTrustSnapshot();

function resolveTrustedOperator(operatorId: string): AuthResult<string> {
  if (operatorTrustSnapshot.state === "unconfigured") {
    return { error: "operator-trust-unconfigured", status: 503 };
  }
  if (operatorTrustSnapshot.state === "invalid") {
    return { error: "operator-trust-invalid", status: 503 };
  }
  return operatorTrustSnapshot.trust.trustedOperator(operatorId)?.publicKey ?? {
    error: "operator-not-trusted",
    status: 403,
  };
}
{
  const warning = mirrorStaleWarning(ACTIVE_STALE_SEC, SYNC_BACKOFF_MAX_MS, BROKER_MODE === "replica", SYNC_TICK_MS);
  if (warning) log.warn(warning);
}

// Last-resort safety nets: an unhandled error is logged to the file before the
// process dies (Bun would otherwise exit with a stack on a possibly-dead stderr).
process.on("uncaughtException", (e) => {
  log.error("uncaught exception, exiting", e);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  log.error("unhandled rejection, exiting", e);
  process.exit(1);
});

// How long a replica keeps its remote peers visible, and their outbound
// messages queued, once its upstream link has fallen; the default is the same
// grace the upstream grants a silent replica's locks. Rejected rather than
// clamped when not an integer: a NaN passes every Math.max unnoticed.
// Floored at 1 s (a test runs it at 3 s); an operator has no reason to go
// under a minute.
const FEDERATION_GRACE_SEC = (() => {
  const raw = process.env.CLAUDE_PEERS_FEDERATION_GRACE_SEC;
  if (raw === undefined || raw === "") return 600;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    log.warn(`CLAUDE_PEERS_FEDERATION_GRACE_SEC=${raw} is not a positive integer, using 600`);
    return 600;
  }
  return parsed;
})();

const ROADMAP_CONTEXT_MAX_CHARS = (() => {
  const parsed = parseRoadmapContextMaxChars(process.env.CLAUDE_PEERS_ROADMAP_CONTEXT_MAX_CHARS);
  if (!parsed.ok) {
    log.error(`${parsed.message}, exiting`);
    process.exit(1);
  }
  return parsed.value;
})();

// Replicating on ONESELF is a configuration error, not a case to tolerate: the
// pass would pull its own rows back and every card would look conflicted.
// The check is "is this me", not "is this loopback": two brokers on one machine
// (an upstream and its replica, the shape the replica test suite runs) are a
// legitimate topology, and a replica refuses to SERVE the upstream sync routes
// anyway, so no cycle can form.
if (BROKER_MODE === "replica") {
  if (!UPSTREAM_URL) {
    log.error("replica mode is on but broker_url is empty -- nothing to replicate against, exiting");
    process.exit(1);
  }
  let upstreamPort: number | null = null;
  try {
    const parsed = new URL(UPSTREAM_URL);
    upstreamPort = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
    if (isLoopbackBrokerUrl(UPSTREAM_URL) && upstreamPort === PORT) {
      log.error(
        `replica mode points at this very broker (${UPSTREAM_URL}) -- set broker_url to the remote broker, exiting`
      );
      process.exit(1);
    }
  } catch (e) {
    log.error(`replica mode has an unparsable broker_url (${UPSTREAM_URL}), exiting`, e);
    process.exit(1);
  }
  if (SERVE_REPLICAS) {
    // Not fatal, and not obeyed either: a replica is nobody's upstream, so the
    // flag is dead config here. Said out loud so the operator who set it does
    // not read the 403s his own replicas get as a bug.
    log.warn(
      "serve_replicas is set on a broker running in replica mode -- a replica never serves replicas, the replication routes stay refused"
    );
  }
}

/**
 * setInterval wrapper for the maintenance timers: they run outside the HTTP
 * handler's try/catch, so a transient SQLite error (SQLITE_BUSY, disk full)
 * must skip the iteration -- not kill the daemon.
 */
/**
 * Constant-time string comparison (M-SEC-1). The bearer broker_token and every
 * group_secret_hash are compared with this so a byte-by-byte timing oracle
 * cannot recover them over the network in HTTP mode. null inputs compare by
 * identity (both null → equal, the default-group case); differing lengths run a
 * fixed-cost compare so timing does not leak which byte diverged.
 */
function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return a === b;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab); // keep the cost independent of the length mismatch
    return false;
  }
  return timingSafeEqual(ab, bb);
}

// Single source of truth for whether a group is TOFU-exempt: shared/config.ts
// only reflects this assumption on well-behaved clients, so the broker still
// enforces it itself rather than trusting the client side.
function isTofuExemptGroup(groupId: string): boolean {
  return groupId === "default";
}

/**
 * A TOFU-exempt group pins no secret, so the operator inbox -- its only
 * confidential payload -- is refused there rather than authenticated: pinning a
 * secret to authenticate it would break the zero-config rendezvous that makes
 * the group exempt in the first place.
 */
function groupMayCarryOperatorInbox(groupId: string): boolean {
  return !isTofuExemptGroup(groupId);
}

/**
 * Shared TOFU check for a group that already exists (used by /announce and
 * /operator-inbox, which only ever READ the pinned secret). /register is the
 * odd one out -- it also PINS the secret on first sight -- so it keeps its own
 * inline existing/insert branch but shares isTofuExemptGroup's exemption.
 */
function checkGroupSecret(
  groupId: string,
  providedHash: string | null
): { error: string; status: number } | null {
  if (isTofuExemptGroup(groupId)) return null;
  const existing = db.query(
    "SELECT secret_hash FROM groups WHERE group_id = ?"
  ).get(groupId) as { secret_hash: string | null } | null;
  if (existing && !safeEqual(existing.secret_hash, providedHash)) {
    return { error: "group_secret_hash mismatch (TOFU rejected)", status: 401 };
  }
  return null;
}

/**
 * checkGroupSecret authorizes an action inside a group but never proves the
 * group exists -- for an unseen group, TOFU just accepts it. Call this first on
 * any route whose write is anchored solely by group_id, with no peers/messages
 * row to scope it, like the operator-inbox tables.
 */
function groupExists(groupId: string): boolean {
  return db.query("SELECT 1 FROM groups WHERE group_id = ?").get(groupId) != null;
}

function guardedInterval(name: string, fn: () => unknown, ms: number): ReturnType<typeof setInterval> {
  return guardInterval(name, fn, ms, log);
}

try {
  mkdirSync(dirname(DB_PATH), { recursive: true });
} catch (e) {
  log.warn(`cannot create db directory for ${DB_PATH} (best-effort)`, e);
}

const db = new Database(DB_PATH);
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 3000");
db.run("PRAGMA foreign_keys = ON");

db.run(`
  CREATE TABLE IF NOT EXISTS groups (
    group_id TEXT PRIMARY KEY,
    secret_hash TEXT,
    name TEXT,
    created_at TEXT NOT NULL
  )
`);

db.run(`
  INSERT OR IGNORE INTO groups (group_id, secret_hash, name, created_at)
  VALUES ('default', NULL, 'default', datetime('now'))
`);

db.run(`
  CREATE TABLE IF NOT EXISTS peers (
    instance_token TEXT PRIMARY KEY,
    peer_id TEXT NOT NULL,
    group_id TEXT NOT NULL DEFAULT 'default',
    pid INTEGER NOT NULL,
    cwd TEXT NOT NULL,
    git_root TEXT,
    tty TEXT,
    summary TEXT NOT NULL DEFAULT '',
    registered_at TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT '',
    client_pid INTEGER NOT NULL DEFAULT 0,
    project_key TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    UNIQUE (peer_id, group_id),
    FOREIGN KEY (group_id) REFERENCES groups(group_id)
  )
`);

db.run(`CREATE INDEX IF NOT EXISTS idx_peers_group ON peers(group_id)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_peers_status ON peers(status)`);

// Migration: add last_activity_at column (idempotent)
try {
  db.run("ALTER TABLE peers ADD COLUMN last_activity_at TEXT DEFAULT NULL");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration: add claude_cli_pid column (idempotent)
// PID of the Claude Code CLI process (process.ppid of server.ts) -- used by
// the SessionEnd hook to mark a peer dormant without an instance_token.
try {
  db.run("ALTER TABLE peers ADD COLUMN claude_cli_pid INTEGER");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration: add role column (idempotent). Card a2f61172: a launch property
// set from the transport (CLAUDE_PEERS_ROLE) on every /register, normalized
// in handleRegister. Existing rows are NULL.
try {
  db.run("ALTER TABLE peers ADD COLUMN role TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (idempotent): identity of the process behind `pid`, rewritten at
// every /register. NULL for a client that does not send one.
try {
  db.run("ALTER TABLE peers ADD COLUMN pid_generation TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (idempotent): peer federation. relay_id/relay_ref key a row an
// upstream holds for a replica's peer; via is the public origin label; a
// replica keys its mirrors of remote peers by (group_id, upstream_peer_id).
// The unique indexes are partial: a native row leaves every column NULL.
for (const column of ["relay_id TEXT", "relay_ref TEXT", "relay_base TEXT", "via TEXT", "upstream_peer_id TEXT"]) {
  try {
    db.run(`ALTER TABLE peers ADD COLUMN ${column}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}
db.run(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_peers_relay ON peers(relay_id, relay_ref) WHERE relay_id IS NOT NULL`
);
db.run(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_peers_mirror ON peers(group_id, upstream_peer_id) WHERE via IS NOT NULL`
);

db.run(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_token TEXT NOT NULL,
    to_token TEXT NOT NULL,
    group_id TEXT NOT NULL,
    text TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (from_token) REFERENCES peers(instance_token),
    FOREIGN KEY (to_token) REFERENCES peers(instance_token)
  )
`);

// Reserved sentinel senders (v0.3.4 deck, PLAN C12 operator; card 37a2b8c7 volet 3:
// looped over the single SENTINEL_DEFINITIONS source instead of one copy-pasted
// INSERT per sentinel). messages.from_token has a NOT NULL FK to peers(instance_token),
// so /announce and the operator inbox need a real row to point at. These rows stay
// 'dormant' forever: they never appear in list_peers/group-stats (both filter
// status='active') and are never a valid send_message target, so peers cannot reply.
// cleanStalePeers excludes them from the dormant TTL purge (see below).
for (const sentinel of SENTINEL_DEFINITIONS) {
  db.run(
    `INSERT OR IGNORE INTO peers
       (instance_token, peer_id, group_id, pid, cwd, summary, registered_at, last_seen, host, client_pid, status)
     VALUES (?, ?, 'default', 0, '', '', datetime('now'), datetime('now'), '', 0, 'dormant')`,
    [sentinel.instanceToken, sentinel.peerId]
  );
}

db.run(`CREATE INDEX IF NOT EXISTS idx_messages_pending ON messages(to_token, delivered)`);

db.run(`
  CREATE TABLE IF NOT EXISTS delegated_tasks (
    task_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    owner_broker_id TEXT NOT NULL,
    delegator_token TEXT NOT NULL,
    delegate_kind TEXT NOT NULL,
    delegate_binding TEXT NOT NULL,
    delegator_peer_id_snapshot TEXT NOT NULL,
    delegate_peer_id_snapshot TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    due_at_ms INTEGER,
    decision_due_at_ms INTEGER,
    rearm_count INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    max_rearms INTEGER NOT NULL,
    lead_silence_sec INTEGER NOT NULL,
    max_deadline_sec INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    closed_by_binding TEXT,
    terminal_reason TEXT,
    escalation_result TEXT,
    source_message_id INTEGER
  )
`);
try {
  db.run("ALTER TABLE delegated_tasks ADD COLUMN source_message_id INTEGER");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}
db.run(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_tasks_source_message
   ON delegated_tasks(group_id, source_message_id) WHERE source_message_id IS NOT NULL`
);
db.run(`CREATE INDEX IF NOT EXISTS idx_delegated_tasks_due ON delegated_tasks(status, due_at_ms)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_delegated_tasks_decision ON delegated_tasks(status, decision_due_at_ms)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_delegated_tasks_delegator ON delegated_tasks(group_id, delegator_token, status)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_delegated_tasks_delegate ON delegated_tasks(group_id, delegate_binding, status)`);

db.run(`
  CREATE TABLE IF NOT EXISTS delegation_events (
    event_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    kind TEXT NOT NULL,
    destination_binding TEXT NOT NULL,
    payload TEXT NOT NULL,
    transport_status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    emitted_at TEXT,
    UNIQUE(task_id, generation, kind)
  )
`);

// Migration (idempotent): `<upstream_id>:<id>` of a message a replica pulled,
// qualified by the answering broker's identity so that a numeric id reused
// after an upstream database reset names a different message. The partial
// unique index is what makes a re-pull after a crash an INSERT OR IGNORE
// rather than a duplicate delivery.
try {
  db.run("ALTER TABLE messages ADD COLUMN federation_id TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}
db.run(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_federation ON messages(federation_id) WHERE federation_id IS NOT NULL`
);

try {
  db.run("ALTER TABLE messages ADD COLUMN task_id TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Nullable, no DEFAULT and no backfill: 0 is a real reading, unknown must stay NULL.
for (const column of ["from_context_pct REAL", "from_context_observed_at INTEGER"]) {
  try {
    db.run(`ALTER TABLE messages ADD COLUMN ${column}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

db.run(`
  CREATE TABLE IF NOT EXISTS peer_sessions (
    session_key TEXT PRIMARY KEY,
    instance_token TEXT NOT NULL,
    group_id TEXT NOT NULL,
    host TEXT NOT NULL,
    cwd TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    cc_session_id TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (instance_token) REFERENCES peers(instance_token)
  )
`);

db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_lookup ON peer_sessions(group_id, host, cwd)`);

// Migration (idempotent): cc_session_id on peer_sessions -- card 3d121a74, lot
// L3-a. STORED in the row, deliberately NOT part of session_key: the tile token
// decides WHICH ROW, this decides whether a row can be reclaimed after the tile
// token itself changed. It is what catches the Restore gesture, which mints a
// NEW tile id (fromWorkspaceSessions: id randomUUID()) while PRESERVING the CC
// session (sessionId: s.claudeSessionId) -- keyed on the tile token alone, a
// restored tile would lose its identity, which the operator's rule 3 forbids.
//
// The ALTER's own outcome is the migration flag for the one-shot purge below:
// it SUCCEEDS exactly once per pre-L3-a database, and throws duplicate-column
// forever after (and on a fresh database, where the CREATE TABLE above already
// carries the column and there is nothing to purge).
let peerSessionsColumnAdded = false;
try {
  db.run("ALTER TABLE peer_sessions ADD COLUMN cc_session_id TEXT NOT NULL DEFAULT ''");
  peerSessionsColumnAdded = true;
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

if (peerSessionsColumnAdded) {
  // Widening the session key makes every stored session_key unreachable, and
  // the rows cannot be migrated. Purge peer_sessions only, never peers: keeping
  // both keys around is the mechanism of the bug it fixes, handing a tile
  // another tile's row (its token, its mail).
  const undelivered = (db.query("SELECT COUNT(*) AS n FROM messages WHERE delivered = 0")
    .get() as { n: number }).n;
  const purged = (db.query("SELECT COUNT(*) AS n FROM peer_sessions").get() as { n: number }).n;
  db.run("DELETE FROM peer_sessions");
  log.info(
    `migration 3d121a74: peer_sessions purged for the widened identity key -- ${purged} session row(s) dropped, ${undelivered} undelivered message(s) now unreachable (peers untouched, tokens age out via the dormant TTL)`
  );
}

// Separate hash: the Deck does not know a sandboxed tile's host and cwd.
try {
  db.run("ALTER TABLE peer_sessions ADD COLUMN desk_session_hash TEXT NOT NULL DEFAULT ''");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}
db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_desk ON peer_sessions(group_id, desk_session_hash)`);

// Keyed by session_id, not group_id or operator_id: operator_id is deliberately
// shared across one person's machines, so keying on it would let two Decks of
// the same operator steal each other's inbox.
// A session polling under a different group_id gets its own row rather than
// silently migrating the original.
// Does not itself scope reads/writes to a group -- every statement below still
// carries its own explicit group_id filter.
db.run(`
  CREATE TABLE IF NOT EXISTS operator_inbox_sessions (
    session_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    last_id INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (session_id, group_id)
  )
`);
db.run(`CREATE INDEX IF NOT EXISTS idx_operator_inbox_sessions_group ON operator_inbox_sessions(group_id, last_seen_at)`);

// Scoped by project_key, not group_id, with no foreign key to peers/groups:
// created_by/updated_by are plain-text peer_id snapshots, so items outlive the
// session lifecycle. Deletion is a reversible archive (deleted_at), never a
// DELETE.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_items (
    id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    rationale TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'could',
    value TEXT NOT NULL DEFAULT 'medium',
    effort TEXT NOT NULL DEFAULT 'medium',
    status TEXT NOT NULL DEFAULT 'idea',
    triage TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    depends_on TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    queue INTEGER,
    directive TEXT,
    target_peer_ids TEXT NOT NULL DEFAULT '[]'
  )
`);

// Documents retain complete context units outside the mutable card context.
// They deliberately carry the parent and project as values, not foreign keys:
// a replica can persist an immutable document before its parent card arrives.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_context_documents (
    id TEXT PRIMARY KEY,
    roadmap_item_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sync_rev INTEGER NOT NULL DEFAULT 0,
    sync_dirty INTEGER NOT NULL DEFAULT 1
  )
`);
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_context_documents_item ON roadmap_context_documents(roadmap_item_id, project_key)"
);
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_context_documents_read ON roadmap_context_documents(roadmap_item_id, project_key, created_at, id)"
);
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_context_document_units (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    source_target TEXT NOT NULL,
    raw TEXT NOT NULL,
    deported_at TEXT NOT NULL,
    position INTEGER NOT NULL,
    UNIQUE(document_id, source_target)
  )
`);
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_context_document_units_document ON roadmap_context_document_units(document_id, position)"
);
for (const col of [
  "sync_rev INTEGER NOT NULL DEFAULT 0",
  "sync_dirty INTEGER NOT NULL DEFAULT 1",
]) {
  try {
    db.run(`ALTER TABLE roadmap_context_documents ADD COLUMN ${col}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_context_documents_sync_rev ON roadmap_context_documents(sync_rev)"
);

try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN queue INTEGER");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN context TEXT NOT NULL DEFAULT ''");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

for (const col of [
  "locked INTEGER NOT NULL DEFAULT 0",
  "locked_by TEXT",
  "locked_at TEXT",
]) {
  try {
    db.run(`ALTER TABLE roadmap_items ADD COLUMN ${col}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

// Migration (card e344fa79): the missing half of the lock-owner composite
// key. `locked_by` alone is unique only PER GROUP (peers.UNIQUE(peer_id,
// group_id) above), so this column completes it -- the owning group_id,
// stored RAW (see RoadmapItem.locked_group's doc comment for why, and why
// that is safe now that rowToRoadmapItem is a pick-list, not a rest-spread).
// NULL on every pre-existing row is a deliberate fail-OPEN migration state
// (matchesLockOwner degrades to the old peer_id-only comparison for a NULL).
// Self-heals specifically on the row's next CLAIM (resolvedLock.claimed,
// see shared/roadmap-lock.ts), not on every write from the real owner --
// see RoadmapLockResolution.claimed's doc comment for why that distinction
// matters (an earlier version of this comment overclaimed the broader
// form, corrected in review).
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN locked_group TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (card 4441e883, mecanisme B): the lock owner's `instance_token`
// at the moment it CLAIMED the lock -- `locked_by` stays the display peer_id
// (a numbered-seat name, see the field's doc comment), this is the stable
// credential a caller can PROVE it still holds. NULL on every pre-existing
// row (fail-open migration state, same as `locked_group`), and NULL is also
// the permanent, correct value for any claim resolveRoadmapAuthor could not
// prove via a real instance_token (an unproven claim, or an operator/deck-
// signed write) -- this column is never guessed or backfilled from
// `locked_by`. See RoadmapRow.locked_by_token's doc comment for the full
// contract.
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN locked_by_token TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (CT1): directive cards. `directive` is null for every non-directive
// item; target_peer_ids is a JSON array of plain-text peer_id snapshots (no FK).
for (const col of ["directive TEXT", "target_peer_ids TEXT NOT NULL DEFAULT '[]'"]) {
  try {
    db.run(`ALTER TABLE roadmap_items ADD COLUMN ${col}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

// Migration (card edefff05): last-operator-signed snapshot on pre-existing
// tables. NULLable, no DEFAULT -- see RoadmapAuthor/resolveRoadmapAuthor for
// what it records (a proven operator signature, not ownership; `locked_by`
// stays the ownership field).
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN operator_id TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (card c33a5968): operator-only "inactive" flag, see
// RoadmapItem.inactive in shared/types.ts for the full write-path contract.
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN inactive INTEGER NOT NULL DEFAULT 0");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (card aaf4537d, lots 1+2): PARKED lock state. Both NULLable, no
// DEFAULT -- nullity IS the state, see RoadmapItem.lock_parked_at/
// lock_parked_by in shared/types.ts for the full write-path contract.
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN lock_parked_at TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN lock_parked_by TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Nullable with no DEFAULT: "never triaged" is a state of its own, distinct
// from every role, and a default would claim a triage decision nobody made.
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN triage TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Membership of a named lot. It must exist before the revision triggers read
// the live column list.
try {
  db.run("ALTER TABLE roadmap_items ADD COLUMN lot_id TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_items_lot ON roadmap_items(project_key, lot_id, queue)");
// The default lot has no row: it exists in every project.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lots (
    project_key TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    closed_at TEXT,
    color INTEGER,
    PRIMARY KEY (project_key, id)
  )
`);
// Local state, never replicated: one row per execution epoch of a named lot.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_executions (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'interrupted', 'closed')),
    operator_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    run_ref TEXT NOT NULL,
    controller_ref TEXT NOT NULL,
    controller_peer_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    interrupted_at TEXT,
    interrupted_reason TEXT,
    PRIMARY KEY (project_key, lot_id, epoch)
  )
`);
db.run(
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_roadmap_lot_executions_open ON roadmap_lot_executions(project_key, lot_id) WHERE state <> 'closed'"
);
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_participants (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    instance_ref TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (project_key, lot_id, epoch, instance_ref)
  )
`);
// Local state, never replicated: one row per card of each atomic send, written
// in the send's transaction and never purged with the operation registry.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_dispatched (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    card_id TEXT NOT NULL,
    operator_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    target_peer_id TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (operator_id, operation_id, card_id)
  )
`);

try {
  db.run("ALTER TABLE roadmap_lot_executions ADD COLUMN execution_ref TEXT");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}
db.run(
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_roadmap_lot_executions_ref ON roadmap_lot_executions(execution_ref) WHERE execution_ref IS NOT NULL"
);

// Reconciliation of a named lot processed apart from the upstream. A null base
// is an unknown one, never an empty lot.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_sync_state (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    coordination_rev INTEGER NOT NULL DEFAULT 0,
    upstream_rev INTEGER,
    base TEXT,
    local_state TEXT,
    remote_state TEXT,
    PRIMARY KEY (project_key, lot_id)
  )
`);
// On a replica, the base of its lot a pending change of a card's work was decided over: sent with its push.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_card_lot_bases (
    card_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    base TEXT
  )
`);
// Public observations of executions: they grant nothing here. `seq` is this
// database's own cursor, `fact_id` the identity shared between brokers.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_facts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    fact_id TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL,
    origin_broker_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    execution_ref TEXT NOT NULL,
    kind TEXT NOT NULL,
    parents TEXT NOT NULL,
    frontier TEXT,
    payload TEXT NOT NULL
  )
`);
// What the facts of a lot cite, and the facts of it that nothing cites: the head count reads these two.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_fact_cites (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    cited_id TEXT NOT NULL,
    PRIMARY KEY (project_key, lot_id, cited_id)
  ) WITHOUT ROWID
`);
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_fact_heads (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    PRIMARY KEY (project_key, lot_id, fact_id)
  ) WITHOUT ROWID
`);
if (
  db.query("SELECT 1 FROM roadmap_lot_facts LIMIT 1").get() !== null &&
  db.query("SELECT 1 FROM roadmap_lot_fact_cites LIMIT 1").get() === null &&
  db.query("SELECT 1 FROM roadmap_lot_fact_heads LIMIT 1").get() === null
) {
  db.transaction(() => {
    db.run(
      `INSERT OR IGNORE INTO roadmap_lot_fact_cites
         SELECT g.project_key, g.lot_id, p.value FROM roadmap_lot_facts g, json_each(g.parents) p
         UNION SELECT g.project_key, g.lot_id, s.value FROM roadmap_lot_facts g, json_each(g.frontier, '$.seen_facts') s
         UNION SELECT g.project_key, g.lot_id, a.value
           FROM roadmap_lot_facts g, json_each(g.frontier, '$.accepted_closed_predecessors') a`
    );
    db.run(
      `INSERT INTO roadmap_lot_fact_heads
         SELECT f.project_key, f.lot_id, f.fact_id FROM roadmap_lot_facts f
          WHERE NOT EXISTS (SELECT 1 FROM roadmap_lot_fact_cites c
                             WHERE c.project_key = f.project_key AND c.lot_id = f.lot_id AND c.cited_id = f.fact_id)`
    );
  })();
}
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_sync_conflicts (
    conflict_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    revision INTEGER NOT NULL,
    lot_ids TEXT NOT NULL,
    card_ids TEXT NOT NULL,
    bases TEXT NOT NULL,
    branches TEXT NOT NULL,
    reasons TEXT NOT NULL
  )
`);
// Written by a delete trigger and purged by nothing: it tells a purged lot apart
// from one never seen, and decides nothing.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_tombstones (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    closed_at TEXT NOT NULL,
    final_queue_rev INTEGER NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (project_key, lot_id)
  )
`);

// `replica_id` is who relayed a fact first. `created_seq` orders conflicts: an
// implicit rowid is not a stored order. `merged_into` is null while one is open.
// `relayed_created_by` is what a lot made on a replica shows as its creator,
// while roadmap_lots keeps the one its bases are compared with.
for (const ddl of [
  "ALTER TABLE roadmap_lot_facts ADD COLUMN replica_id TEXT",
  // Set on the facts this broker writes itself, and by nothing a wire carries.
  "ALTER TABLE roadmap_lot_facts ADD COLUMN written_here INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN merged_into TEXT",
  "ALTER TABLE roadmap_lot_sync_state ADD COLUMN relayed_created_by TEXT",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN resolution_id TEXT",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN created_by_replica TEXT",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN branch_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN branch_bytes INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN execution_refs TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN fingerprints TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE roadmap_sync_conflicts ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_lot_tombstones ADD COLUMN seq INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_lot_sync_state ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE roadmap_lot_sync_state ADD COLUMN kept_at TEXT",
  // The upstream conflict holding a lot of a replica, null outside one.
  "ALTER TABLE roadmap_lot_sync_state ADD COLUMN conflict_id TEXT",
]) {
  try {
    db.run(ddl);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

// The facts written here that the sender has yet to hand over: without it every pass reads the whole journal.
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_lot_facts_own ON roadmap_lot_facts(written_here, seq)");

// One row per resolution applied, kept for good: the retry of a lost answer reads it back.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_resolutions (
    resolution_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    response TEXT NOT NULL,
    resolved_by TEXT NOT NULL,
    resolved_at TEXT NOT NULL
  )
`);

// The upstream's lot conflicts as a replica reads them, in summary. Apart from
// roadmap_sync_conflicts, so that no judgement takes one for a conflict of its own.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_upstream_conflicts (
    conflict_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    revision INTEGER NOT NULL,
    lot_ids TEXT NOT NULL,
    card_ids TEXT NOT NULL,
    reasons TEXT NOT NULL,
    state TEXT NOT NULL,
    merged_into TEXT,
    resolution_id TEXT
  )
`);

// Where the upstream holds each card of a named lot, as a replica last read it:
// its own rows differ from it for a held lot. `wave_rank` is null outside the waves.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_upstream_places (
    card_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    wave_rank INTEGER,
    PRIMARY KEY (card_id, project_key)
  )
`);
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_lot_upstream_places_lot ON roadmap_lot_upstream_places(project_key, lot_id, card_id)"
);

// The operator's resolutions a replica has recorded for its upstream, one per conflict. `decision` is
// the text sent each time; `refused` is null while one waits.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_pending_resolutions (
    project_key TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    resolution_id TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL,
    decision TEXT NOT NULL,
    refused TEXT,
    PRIMARY KEY (project_key, conflict_id)
  )
`);
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_lot_facts_lot ON roadmap_lot_facts(project_key, lot_id, kind, execution_ref)"
);

/** A conflict is open until it is merged into another one or resolved. The row must be aliased `c`. */
const OPEN_CONFLICT = "c.merged_into IS NULL AND c.resolution_id IS NULL";
// Which conflicts name a lot. Openness is read from the conflict itself.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_sync_conflict_lots (
    project_key TEXT NOT NULL,
    lot_id TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    PRIMARY KEY (project_key, lot_id, conflict_id)
  )
`);
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_sync_conflict_lots_conflict ON roadmap_sync_conflict_lots(conflict_id)");
db.run(
  `CREATE INDEX IF NOT EXISTS idx_roadmap_sync_conflicts_open ON roadmap_sync_conflicts(project_key, created_by_replica)
    WHERE merged_into IS NULL AND resolution_id IS NULL`
);
db.run(
  `UPDATE roadmap_sync_conflicts SET created_by_replica = json_extract(branches, '$[0].replica_id')
    WHERE created_by_replica IS NULL`
);
// What a conflict derives from `branches`, so that no judgement has to load it.
const CONFLICT_BRANCH_COUNT = "json_array_length(branches)";
const CONFLICT_BRANCH_BYTES = "length(CAST(branches AS BLOB))";
const CONFLICT_EXECUTION_REFS = `(SELECT json_group_array(ref) FROM (
  SELECT DISTINCT json_extract(b.value, '$.fact.execution_ref') AS ref
    FROM json_each(roadmap_sync_conflicts.branches) b ORDER BY ref) WHERE ref IS NOT NULL)`;
// The copies a provenance conflict holds, so that a replayed one is known without loading them.
const CONFLICT_FINGERPRINTS = `(SELECT json_group_array(fingerprint) FROM (
  SELECT json_extract(b.value, '$.fingerprint') AS fingerprint
    FROM json_each(roadmap_sync_conflicts.branches) b ORDER BY fingerprint) WHERE fingerprint IS NOT NULL)`;
const DERIVE_CONFLICT_COLUMNS = `branch_count = ${CONFLICT_BRANCH_COUNT}, branch_bytes = ${CONFLICT_BRANCH_BYTES},
  execution_refs = ${CONFLICT_EXECUTION_REFS}, fingerprints = ${CONFLICT_FINGERPRINTS}`;
// Recompute derived columns before any reader trusts them.
db.run(
  `UPDATE roadmap_sync_conflicts SET ${DERIVE_CONFLICT_COLUMNS}
    WHERE branch_count IS NOT ${CONFLICT_BRANCH_COUNT} OR branch_bytes IS NOT ${CONFLICT_BRANCH_BYTES}
       OR execution_refs IS NOT ${CONFLICT_EXECUTION_REFS} OR fingerprints IS NOT ${CONFLICT_FINGERPRINTS}`
);
// The pull cursors. A row written with no trigger to number it takes the next number at start.
function numberUnsequenced(table: string, column: string, order: string): void {
  db.transaction(() => {
    const rows = db.query(`SELECT rowid AS id FROM ${table} WHERE ${column} = 0 ORDER BY ${order}`).all() as { id: number }[];
    let { last } = db.query(`SELECT COALESCE(MAX(${column}), 0) AS last FROM ${table}`).get() as { last: number };
    for (const row of rows) db.run(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, [++last, row.id]);
  })();
}
numberUnsequenced("roadmap_sync_conflicts", "change_seq", "created_seq, rowid");
numberUnsequenced("roadmap_lot_tombstones", "seq", "deleted_at, rowid");
// A pull reads lot states through their change numbers, so a lot with no state row would never be read.
db.run("INSERT OR IGNORE INTO roadmap_lot_sync_state (project_key, lot_id) SELECT project_key, id FROM roadmap_lots");
numberUnsequenced("roadmap_lot_sync_state", "change_seq", "project_key, lot_id");
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_lot_sync_state_change ON roadmap_lot_sync_state(change_seq)");
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_sync_conflicts_change ON roadmap_sync_conflicts(change_seq)");
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_lot_tombstones_seq ON roadmap_lot_tombstones(seq)");
db.run(
  `INSERT OR IGNORE INTO roadmap_sync_conflict_lots (project_key, lot_id, conflict_id)
   SELECT c.project_key, j.value, c.conflict_id FROM roadmap_sync_conflicts c, json_each(c.lot_ids) j WHERE ${OPEN_CONFLICT}`
);

// Replication columns (DESIGN-OFFLINE-REPLICA §3.1). `rev` is the pull cursor
// (bumped by ANY tracked write), `content_rev` versions the fifteen content
// columns alone, and the sync_* group is the replica's reconciliation state
// against its upstream. `lock_relay`/`lock_relay_seen`/`lock_contested_by` are
// the upstream half of the lock relay; `lock_scope` the replica half.
// `lock_release_owner` is not in the brief's table and is the one column added
// on top of it: the release trigger below fires when `locked_by` has ALREADY
// been cleared, and the upstream release refuses a relay whose owner it cannot
// match, so the owner has to survive the release somewhere.
for (const col of [
  "rev INTEGER NOT NULL DEFAULT 0",
  "content_rev INTEGER NOT NULL DEFAULT 0",
  "sync_base_rev INTEGER",
  "sync_base TEXT",
  "sync_dirty INTEGER NOT NULL DEFAULT 0",
  "sync_state TEXT NOT NULL DEFAULT 'clean'",
  "sync_remote TEXT",
  "lock_scope TEXT",
  "lock_relay TEXT",
  "lock_relay_seen TEXT",
  "lock_contested_by TEXT NOT NULL DEFAULT '[]'",
  "lock_release_owner TEXT",
  "content_updated_at TEXT DEFAULT NULL",
]) {
  try {
    db.run(`ALTER TABLE roadmap_items ADD COLUMN ${col}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

// Replication bookkeeping, one row per key: `rev_seq` (the revision sequence
// the triggers below draw from), `applying` ('1' while a replication write is
// in flight, so the content trigger does not mark it dirty), `mode` (read by
// the two lock triggers, which only exist on a replica), `replica_id` and
// `upstream_cursor`, `context_document_rev_seq`,
// `upstream_context_document_cursor` and `upstream_queue_revs_adopted` ('1' once
// a final pull page gave the upstream queue revisions).
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_sync_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);
for (const [key, value] of [
  ["rev_seq", "0"],
  ["context_document_rev_seq", "0"],
  ["applying", "0"],
  ["upstream_cursor", "0"],
  ["upstream_context_document_cursor", "0"],
]) {
  db.run("INSERT OR IGNORE INTO roadmap_sync_meta (key, value) VALUES (?, ?)", [key!, value!]);
}
// The mode is re-stamped on every startup: it follows the config, and a stale
// value would leave the lock triggers wired for the previous deployment.
db.run(
  `INSERT INTO roadmap_sync_meta (key, value) VALUES ('mode', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  [BROKER_MODE]
);
// And so is the applying flag. A transaction rollback already clears it, but
// the failure it guards against is silent -- a flag stuck at '1' would stop
// marking local edits dirty, so they would simply never be pushed -- and no
// running process can legitimately hold it across a startup.
db.run("UPDATE roadmap_sync_meta SET value = '0' WHERE key = 'applying'");

/** Reads one bookkeeping value; the table's primary key makes the row unique. */
function syncMetaGet(key: string): string | null {
  const row = db.query("SELECT value FROM roadmap_sync_meta WHERE key = ?").get(key) as
    | { value: string }
    | null;
  return row ? row.value : null;
}

function syncMetaSet(key: string, value: string): void {
  db.run(
    `INSERT INTO roadmap_sync_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value]
  );
}

/**
 * This broker's persistent identity, minted once per database in every mode:
 * a replica qualifies the message ids it pulls with it, so an upstream whose
 * database was reset (ids restarting at 1) never has a new message mistaken
 * for one already delivered.
 */
function ensureBrokerId(): string {
  const stored = syncMetaGet("broker_id");
  if (stored && BROKER_ID_REGEX.test(stored)) return stored;
  const minted = randomUUID();
  syncMetaSet("broker_id", minted);
  return minted;
}
const BROKER_ID = ensureBrokerId();

for (const ddl of DISPATCH_OPERATIONS_DDL) db.run(ddl);

// Rows written before this migration all carry rev = 0, and the pull cursor is
// exclusive (`rev > since_rev`, starting at 0) -- left at 0 they would be
// invisible to every replica forever. Numbered once, in rowid order, from the
// same sequence the triggers use.
const backfillRevs = db.transaction(() => {
  const rows = db
    .query("SELECT rowid AS rid FROM roadmap_items WHERE rev = 0 ORDER BY rowid")
    .all() as { rid: number }[];
  if (rows.length === 0) return 0;
  let seq = parseInt(syncMetaGet("rev_seq") ?? "0", 10);
  const stamp = db.prepare("UPDATE roadmap_items SET rev = ?, content_rev = ? WHERE rowid = ?");
  for (const row of rows) {
    seq += 1;
    stamp.run(seq, seq, row.rid);
  }
  syncMetaSet("rev_seq", String(seq));
  return rows.length;
});
const backfilled = backfillRevs();
if (backfilled > 0) log.info(`migration: numbered ${backfilled} roadmap row(s) into the replication sequence`);

const backfillContextDocumentRevs = db.transaction(() => {
  const rows = db
    .query("SELECT rowid AS rid FROM roadmap_context_documents WHERE sync_rev = 0 ORDER BY rowid")
    .all() as { rid: number }[];
  const current = (
    db.query("SELECT MAX(sync_rev) AS rev FROM roadmap_context_documents").get() as { rev: number | null }
  ).rev ?? 0;
  let seq = Math.max(parseInt(syncMetaGet("context_document_rev_seq") ?? "0", 10), current);
  const stamp = db.prepare("UPDATE roadmap_context_documents SET sync_rev = ? WHERE rowid = ?");
  for (const row of rows) {
    seq += 1;
    stamp.run(seq, row.rid);
  }
  syncMetaSet("context_document_rev_seq", String(seq));
  return rows.length;
});
const contextDocumentsBackfilled = backfillContextDocumentRevs();
if (contextDocumentsBackfilled > 0) {
  log.info(`migration: numbered ${contextDocumentsBackfilled} context document(s) into the replication sequence`);
}

db.run(`CREATE INDEX IF NOT EXISTS idx_roadmap_rev ON roadmap_items(rev)`);

// Revision stamping lives in TRIGGERS, not in a helper each handler calls: a
// helper fails OPEN the day a new write path forgets it, while a trigger covers
// /upsert, /archive, /append-context, /reorder, /import, the sweep and every
// future writer by construction.
// Nested triggers must not re-enter (each body UPDATEs the same table), which
// is SQLite's default; stated explicitly here because the whole scheme -- and
// the "one write, one stamp" test -- depends on it.
db.run("PRAGMA recursive_triggers = OFF");

// Column lists are GENERATED, never hand-copied: the tracked set is the live
// schema minus the columns whose own change must not count as a write, and the
// content set is the protocol constant itself.
const REV_UNTRACKED_COLUMNS = new Set([
  "rev",
  "content_rev",
  "sync_base_rev",
  "sync_base",
  "sync_dirty",
  "sync_state",
  "sync_remote",
  "lock_relay_seen",
]);
const roadmapTableColumns = (
  db.query("PRAGMA table_info(roadmap_items)").all() as { name: string }[]
).map((c) => c.name);
const revTrackedColumns = roadmapTableColumns.filter((c) => !REV_UNTRACKED_COLUMNS.has(c));
const syncContentColumns = [...ROADMAP_SYNC_CONTENT_FIELDS];
const missingContentColumns = syncContentColumns.filter((c) => !roadmapTableColumns.includes(c));
if (missingContentColumns.length > 0) {
  log.error(
    `roadmap replication: content column(s) absent from roadmap_items -- ${missingContentColumns.join(", ")}`
  );
}
/**
 * What a replica still owes its upstream: a card whose content moved since the
 * merge base, and a card that has NO base at all -- born here while offline,
 * or predating the switch to replica mode. Both are pushed with the base they
 * have (`sync_base_rev`, null for the second kind), and a card awaiting
 * arbitration is not pushed at all. One fragment, shared by the pass and by
 * the count the operator reads, so the two cannot disagree on what is pending.
 */
const SYNC_PENDING_PUSH_WHERE = "sync_state = 'clean' AND (sync_dirty = 1 OR sync_base_rev IS NULL)";

const NEXT_REV = "(SELECT CAST(value AS INTEGER) FROM roadmap_sync_meta WHERE key = 'rev_seq')";
const BUMP_REV_SEQ =
  "UPDATE roadmap_sync_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rev_seq';";
const NEXT_CONTEXT_DOCUMENT_REV =
  "(SELECT CAST(value AS INTEGER) FROM roadmap_sync_meta WHERE key = 'context_document_rev_seq')";
const BUMP_CONTEXT_DOCUMENT_REV_SEQ =
  "UPDATE roadmap_sync_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'context_document_rev_seq';";
const IS_APPLYING = "COALESCE((SELECT value FROM roadmap_sync_meta WHERE key = 'applying'), '0') = '1'";
const IS_REPLICA = "COALESCE((SELECT value FROM roadmap_sync_meta WHERE key = 'mode'), '') = 'replica'";

// One receipt per queue mutation, kept for good: a replica that was offline for
// longer than any retention window must still get the answer to its retry
// instead of applying the mutation twice.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_queue_receipts (
    replica_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    mutation_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    queue_rev_before INTEGER NOT NULL,
    queue_rev_after INTEGER NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (replica_id, project_key, mutation_id)
  )
`);

// Replica side of the queue protocol. The outbox holds the queue mutations not
// yet acknowledged by the upstream, oldest first (seq), with the upstream ranks
// the pull withheld while one was pending. roadmap_queue_state above counts THIS
// database's own rank writes; the revision to quote to the upstream is a
// separate number, adopted from its pull.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_queue_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    project_key TEXT NOT NULL,
    mutation_id TEXT NOT NULL UNIQUE,
    ops TEXT NOT NULL,
    expected_queue_rev INTEGER,
    sent_at TEXT,
    withheld TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);
// Added to a journal that may hold entries: those read as version 1, on the
// default lot (a null `lots`).
for (const column of [
  "version INTEGER NOT NULL DEFAULT 1",
  "lots TEXT",
  "expected_lot_revs TEXT",
  "bases TEXT",
  "meta TEXT",
  // The closed code of an entry never to be sent again.
  "blocked TEXT",
]) {
  try {
    db.run(`ALTER TABLE roadmap_queue_outbox ADD COLUMN ${column}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}
// A table keyed by project alone moves to the default lot. The column default
// serves an older broker on this database: its insert names no lot.
const queueUpstreamColumns = db.query("PRAGMA table_info(roadmap_queue_upstream)").all() as { name: string }[];
const queueUpstreamHasNoLot = queueUpstreamColumns.length > 0 && !queueUpstreamColumns.some((c) => c.name === "lot_id");
db.transaction(() => {
  if (queueUpstreamHasNoLot) db.run("ALTER TABLE roadmap_queue_upstream RENAME TO roadmap_queue_upstream_by_project");
  db.run(`
    CREATE TABLE IF NOT EXISTS roadmap_queue_upstream (
      project_key TEXT NOT NULL,
      lot_id TEXT NOT NULL DEFAULT 'default',
      rev INTEGER NOT NULL,
      PRIMARY KEY (project_key, lot_id)
    )
  `);
  if (queueUpstreamHasNoLot) {
    db.run(
      `INSERT INTO roadmap_queue_upstream (project_key, rev)
       SELECT project_key, rev FROM roadmap_queue_upstream_by_project`
    );
    db.run("DROP TABLE roadmap_queue_upstream_by_project");
  }
})();

const BUMP_QUEUE_REV = (projectKey: string, lotId: string, when = "1"): string =>
  `INSERT INTO roadmap_queue_state (project_key, lot_id, rev)
     SELECT ${projectKey}, ${lotId}, 1 WHERE ${lotId} IS NOT NULL AND ${when}
     ON CONFLICT(project_key, lot_id) DO UPDATE SET rev = rev + 1;`;

// Dropped and recreated on every startup rather than CREATE IF NOT EXISTS: the
// generated column lists change with the schema, and an "if not exists" would
// keep serving the definition compiled by an older broker.
for (const name of [
  "roadmap_rev_ai",
  "roadmap_rev_au",
  "roadmap_content_rev_au",
  "roadmap_queue_dirty_au",
  "roadmap_queue_rev_ai",
  "roadmap_queue_rev_bi",
  "roadmap_queue_rev_au",
  "roadmap_queue_rev_ad",
  "roadmap_lot_guard_bi",
  "roadmap_lot_guard_bu",
  "roadmap_lock_scope_ai",
  "roadmap_lock_scope_au",
  "roadmap_lock_release_au",
  "roadmap_context_document_sync_rev_ai",
  "roadmap_context_document_unit_sync_rev_ai",
  "roadmap_fts_ai",
  "roadmap_fts_ad",
  "roadmap_fts_au",
  "roadmap_lot_tombstone_ad",
  "roadmap_lot_coord_ai",
  "roadmap_lot_coord_au",
  "roadmap_lot_coord_facts_ai",
  "roadmap_lot_coord_item_ai",
  "roadmap_lot_coord_item_bi",
  "roadmap_lot_coord_item_au",
  "roadmap_lot_coord_item_ad",
  "roadmap_sync_conflict_derived_ai",
  "roadmap_sync_conflict_derived_au",
  "roadmap_sync_conflict_change_ai",
  "roadmap_sync_conflict_change_au",
]) {
  db.run(`DROP TRIGGER IF EXISTS ${name}`);
}

// Both rewrites run while no trigger exists: the existing queue moves to the
// default lot without a new card revision, queue revision or dirty mark.
const queueStateColumns = db.query("PRAGMA table_info(roadmap_queue_state)").all() as { name: string }[];
const queueStateHasNoLot = queueStateColumns.length > 0 && !queueStateColumns.some((c) => c.name === "lot_id");
db.transaction(() => {
  if (queueStateHasNoLot) db.run("ALTER TABLE roadmap_queue_state RENAME TO roadmap_queue_state_by_project");
  // Each lot of a project is versioned as a whole: a delta names the revision
  // it was written against. A lot that never held a card has no row, which
  // reads as 0.
  db.run(`
    CREATE TABLE IF NOT EXISTS roadmap_queue_state (
      project_key TEXT NOT NULL,
      lot_id TEXT NOT NULL,
      rev INTEGER NOT NULL,
      PRIMARY KEY (project_key, lot_id)
    )
  `);
  if (queueStateHasNoLot) {
    db.run(
      `INSERT INTO roadmap_queue_state (project_key, lot_id, rev)
       SELECT project_key, ?, rev FROM roadmap_queue_state_by_project`,
      [DEFAULT_ROADMAP_LOT_ID]
    );
    db.run("DROP TABLE roadmap_queue_state_by_project");
  }
  db.run("UPDATE roadmap_items SET lot_id = ? WHERE queue IS NOT NULL AND lot_id IS NULL", [DEFAULT_ROADMAP_LOT_ID]);
})();

db.run(`
  CREATE TRIGGER roadmap_rev_ai AFTER INSERT ON roadmap_items BEGIN
    ${BUMP_REV_SEQ}
    UPDATE roadmap_items SET rev = ${NEXT_REV}, content_rev = ${NEXT_REV}
     WHERE rowid = new.rowid;
  END
`);

db.run(`
  CREATE TRIGGER roadmap_rev_au AFTER UPDATE OF ${revTrackedColumns.join(", ")} ON roadmap_items BEGIN
    ${BUMP_REV_SEQ}
    UPDATE roadmap_items SET rev = ${NEXT_REV} WHERE rowid = new.rowid;
  END
`);

// The WHEN clause is what keeps a rewrite of identical values from versioning
// the content: every upsert SETs all fifteen columns, so without it a queue
// move or a lock claim would bump content_rev and mark the card dirty.
db.run(`
  CREATE TRIGGER roadmap_content_rev_au AFTER UPDATE OF ${syncContentColumns.join(", ")} ON roadmap_items
  WHEN ${syncContentColumns.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")}
  BEGIN
    ${BUMP_REV_SEQ}
    UPDATE roadmap_items
       SET content_rev = ${NEXT_REV},
           sync_dirty = CASE WHEN ${IS_APPLYING} THEN sync_dirty ELSE 1 END
     WHERE rowid = new.rowid;
  END
`);

// A rank move is worth pushing but must never version the content: dirty and
// versioned are two different things, so this trigger is deliberately
// SEPARATE from roadmap_content_rev_au above and never touches content_rev.
db.run(`
  CREATE TRIGGER roadmap_queue_dirty_au AFTER UPDATE OF queue ON roadmap_items
  WHEN old.queue IS NOT new.queue AND NOT (${IS_APPLYING})
  BEGIN
    UPDATE roadmap_items SET sync_dirty = 1 WHERE rowid = new.rowid;
  END
`);

// Every change of a rank or of a membership moves the revision of each lot it
// touches, in triggers for the reason the revision stamps above are: a
// handler-side call fails open the day a new writer forgets it. The BEFORE
// INSERT one is for INSERT OR REPLACE, which drops the old row without firing a
// delete trigger while recursive triggers are off; it reads the row about to be
// replaced, so a replacement that moves a card across projects or lots
// invalidates the old queue too.
db.run(`
  CREATE TRIGGER roadmap_queue_rev_au AFTER UPDATE OF queue, lot_id ON roadmap_items
  WHEN old.queue IS NOT new.queue OR old.lot_id IS NOT new.lot_id
  BEGIN
    ${BUMP_QUEUE_REV("new.project_key", "old.lot_id")}
    ${BUMP_QUEUE_REV("new.project_key", "new.lot_id", "old.lot_id IS NOT new.lot_id")}
  END
`);
db.run(`
  CREATE TRIGGER roadmap_queue_rev_ai AFTER INSERT ON roadmap_items
  WHEN new.lot_id IS NOT NULL
  BEGIN
    ${BUMP_QUEUE_REV("new.project_key", "new.lot_id")}
  END
`);
db.run(`
  CREATE TRIGGER roadmap_queue_rev_bi BEFORE INSERT ON roadmap_items
  WHEN EXISTS (SELECT 1 FROM roadmap_items WHERE id = new.id AND lot_id IS NOT NULL)
  BEGIN
    ${BUMP_QUEUE_REV(
      "(SELECT project_key FROM roadmap_items WHERE id = new.id)",
      "(SELECT lot_id FROM roadmap_items WHERE id = new.id)"
    )}
  END
`);
db.run(`
  CREATE TRIGGER roadmap_queue_rev_ad AFTER DELETE ON roadmap_items
  WHEN old.lot_id IS NOT NULL
  BEGIN
    ${BUMP_QUEUE_REV("old.project_key", "old.lot_id")}
  END
`);

// The database refuses a ranked card outside every lot, whichever writer forgot it.
const REFUSE_RANK_WITHOUT_LOT = `
  WHEN new.queue IS NOT NULL AND new.lot_id IS NULL
  BEGIN
    SELECT RAISE(ABORT, 'a queued roadmap card must belong to a lot');
  END`;
db.run(`CREATE TRIGGER roadmap_lot_guard_bi BEFORE INSERT ON roadmap_items ${REFUSE_RANK_WITHOUT_LOT}`);
db.run(`CREATE TRIGGER roadmap_lot_guard_bu BEFORE UPDATE OF queue, lot_id ON roadmap_items ${REFUSE_RANK_WITHOUT_LOT}`);

// In the database so that a broker which knows nothing of the tombstone still
// leaves one. A purged id can be imported and purged again: the latest wins.
db.run(`
  CREATE TRIGGER roadmap_lot_tombstone_ad AFTER DELETE ON roadmap_lots
  WHEN old.closed_at IS NOT NULL
  BEGIN
    INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at, seq)
    VALUES (old.project_key, old.id, old.closed_at,
      COALESCE((SELECT rev FROM roadmap_queue_state WHERE project_key = old.project_key AND lot_id = old.id), 0),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      (SELECT COALESCE(MAX(seq), 0) + 1 FROM roadmap_lot_tombstones))
    ON CONFLICT(project_key, lot_id) DO UPDATE SET closed_at = excluded.closed_at,
      final_queue_rev = excluded.final_queue_rev, deleted_at = excluded.deleted_at, seq = excluded.seq;
  END
`);

// The coordination revision orders the states a broker that is not a replica
// shows of one named lot, and `change_seq` orders those moves across lots. In
// triggers, so that no writer of a lot can skip them.
const BUMP_COORDINATION_REV = (projectKey: string, lotId: string, when = "1"): string =>
  `INSERT INTO roadmap_lot_sync_state (project_key, lot_id, coordination_rev, change_seq)
     SELECT ${projectKey}, ${lotId}, 1, (SELECT COALESCE(MAX(change_seq), 0) + 1 FROM roadmap_lot_sync_state)
      WHERE ${lotId} IS NOT NULL AND ${lotId} <> '${DEFAULT_ROADMAP_LOT_ID}' AND ${when}
     ON CONFLICT(project_key, lot_id) DO UPDATE SET coordination_rev = coordination_rev + 1, change_seq = excluded.change_seq;`;
const TERMINAL_CARD = (row: "old" | "new"): string => `(${row}.status IN ('done', 'archived'))`;
const REPLACED_CARD = (column: string): string => `(SELECT ${column} FROM roadmap_items WHERE id = new.id)`;

for (const [name, event, when, body] of [
  [
    "roadmap_lot_coord_ai",
    "AFTER INSERT ON roadmap_lots",
    "1",
    // A purged id inserted again is another row: it inherits no relayed creator and no kept retention.
    `${BUMP_COORDINATION_REV("new.project_key", "new.id")}
     UPDATE roadmap_lot_sync_state SET relayed_created_by = NULL, kept_at = NULL
      WHERE project_key = new.project_key AND lot_id = new.id;`,
  ],
  [
    "roadmap_lot_coord_au",
    "AFTER UPDATE OF name, color, closed_at ON roadmap_lots",
    "(old.name IS NOT new.name OR old.color IS NOT new.color OR old.closed_at IS NOT new.closed_at)",
    BUMP_COORDINATION_REV("new.project_key", "new.id"),
  ],
  [
    "roadmap_lot_coord_facts_ai",
    "AFTER INSERT ON roadmap_lot_facts",
    "1",
    BUMP_COORDINATION_REV("new.project_key", "new.lot_id"),
  ],
  [
    "roadmap_lot_coord_item_ai",
    "AFTER INSERT ON roadmap_items",
    "1",
    BUMP_COORDINATION_REV("new.project_key", "new.lot_id"),
  ],
  // A replacement drops the old row without firing a delete trigger.
  [
    "roadmap_lot_coord_item_bi",
    "BEFORE INSERT ON roadmap_items",
    "EXISTS (SELECT 1 FROM roadmap_items WHERE id = new.id)",
    BUMP_COORDINATION_REV(REPLACED_CARD("project_key"), REPLACED_CARD("lot_id")),
  ],
  [
    "roadmap_lot_coord_item_au",
    "AFTER UPDATE OF queue, lot_id, status ON roadmap_items",
    `(old.queue IS NOT new.queue OR old.lot_id IS NOT new.lot_id
       OR (new.queue IS NOT NULL AND ${TERMINAL_CARD("old")} <> ${TERMINAL_CARD("new")}))`,
    `${BUMP_COORDINATION_REV("new.project_key", "old.lot_id")}
     ${BUMP_COORDINATION_REV("new.project_key", "new.lot_id", "old.lot_id IS NOT new.lot_id")}`,
  ],
  [
    "roadmap_lot_coord_item_ad",
    "AFTER DELETE ON roadmap_items",
    "1",
    BUMP_COORDINATION_REV("old.project_key", "old.lot_id"),
  ],
] as const) {
  db.run(`CREATE TRIGGER ${name} ${event} WHEN NOT (${IS_REPLICA}) AND ${when} BEGIN ${body} END`);
}

// In the database so that no writer of `branches` can leave what derives from it behind.
for (const [name, event] of [
  ["roadmap_sync_conflict_derived_ai", "AFTER INSERT"],
  ["roadmap_sync_conflict_derived_au", "AFTER UPDATE OF branches"],
] as const) {
  db.run(
    `CREATE TRIGGER ${name} ${event} ON roadmap_sync_conflicts BEGIN
       UPDATE roadmap_sync_conflicts SET ${DERIVE_CONFLICT_COLUMNS} WHERE conflict_id = new.conflict_id;
     END`
  );
}

// Whatever a pull shows of a conflict moves it past the cursor again.
for (const [name, event] of [
  ["roadmap_sync_conflict_change_ai", "AFTER INSERT"],
  [
    "roadmap_sync_conflict_change_au",
    "AFTER UPDATE OF revision, lot_ids, card_ids, branches, reasons, merged_into, resolution_id",
  ],
] as const) {
  db.run(
    `CREATE TRIGGER ${name} ${event} ON roadmap_sync_conflicts BEGIN
       UPDATE roadmap_sync_conflicts
          SET change_seq = (SELECT COALESCE(MAX(change_seq), 0) + 1 FROM roadmap_sync_conflicts)
        WHERE conflict_id = new.conflict_id;
     END`
  );
}

// Lock scope is replica-only state, so all three lock triggers are gated on
// the mode AND on the applying flag: a scope the replication pass itself wrote
// (a lock mirrored from upstream) must not be reinterpreted as a local claim.
// A card can be BORN locked (an agent creating it in_progress), so the claim
// side needs an INSERT trigger as well as an UPDATE one.
db.run(`
  CREATE TRIGGER roadmap_lock_scope_ai AFTER INSERT ON roadmap_items
  WHEN new.locked = 1
   AND new.lock_scope IS NULL
   AND ${IS_REPLICA}
   AND NOT ${IS_APPLYING}
  BEGIN
    UPDATE roadmap_items SET lock_scope = 'local' WHERE rowid = new.rowid;
  END
`);

db.run(`
  CREATE TRIGGER roadmap_lock_scope_au AFTER UPDATE OF locked, locked_by ON roadmap_items
  WHEN new.locked = 1
   AND (old.locked = 0 OR old.locked_by IS NOT new.locked_by)
   AND ${IS_REPLICA}
   AND NOT ${IS_APPLYING}
  BEGIN
    UPDATE roadmap_items SET lock_scope = 'local', lock_release_owner = NULL WHERE rowid = new.rowid;
  END
`);

// Any local release -- explicit, a status change, the sweep -- becomes a
// pending upstream release without enumerating the paths that can cause one.
db.run(`
  CREATE TRIGGER roadmap_lock_release_au AFTER UPDATE OF locked ON roadmap_items
  WHEN old.locked = 1 AND new.locked = 0
   AND old.lock_scope IN ('local', 'global', 'contested')
   AND ${IS_REPLICA}
   AND NOT ${IS_APPLYING}
  BEGIN
    UPDATE roadmap_items
       SET lock_scope = 'release_pending', lock_release_owner = old.locked_by
     WHERE rowid = new.rowid;
  END
`);

// The first change of work on a clean card of a named lot freezes the base its lot holds here, whatever
// the pull adopts before the push; a card already pending keeps the base it was first changed over.
db.run("DROP TRIGGER IF EXISTS roadmap_card_lot_base_au");
if (LOT_OFFLINE_REPLICA) {
  db.run(`
    CREATE TRIGGER roadmap_card_lot_base_au
    AFTER UPDATE OF status, kind, inactive, directive, target_peer_ids, depends_on, deleted_at ON roadmap_items
    WHEN ${IS_REPLICA}
     AND NOT ${IS_APPLYING}
     AND new.lot_id IS NOT NULL AND new.lot_id <> '${DEFAULT_ROADMAP_LOT_ID}'
     AND (old.status IS NOT new.status OR old.kind IS NOT new.kind OR old.inactive IS NOT new.inactive
          OR old.directive IS NOT new.directive OR old.target_peer_ids IS NOT new.target_peer_ids
          OR old.depends_on IS NOT new.depends_on OR (old.deleted_at IS NULL) <> (new.deleted_at IS NULL))
     AND ((old.sync_dirty = 0 AND old.sync_state = 'clean')
          OR NOT EXISTS (SELECT 1 FROM roadmap_card_lot_bases WHERE card_id = new.id))
    BEGIN
      INSERT OR REPLACE INTO roadmap_card_lot_bases (card_id, project_key, lot_id, base)
      VALUES (new.id, new.project_key, new.lot_id,
        (SELECT base FROM roadmap_lot_sync_state WHERE project_key = new.project_key AND lot_id = new.lot_id));
    END
  `);
}

db.run(`
  CREATE TRIGGER roadmap_context_document_sync_rev_ai AFTER INSERT ON roadmap_context_documents BEGIN
    ${BUMP_CONTEXT_DOCUMENT_REV_SEQ}
    UPDATE roadmap_context_documents
       SET sync_rev = ${NEXT_CONTEXT_DOCUMENT_REV}, sync_dirty = 1
     WHERE rowid = new.rowid;
  END
`);

db.run(`
  CREATE TRIGGER roadmap_context_document_unit_sync_rev_ai AFTER INSERT ON roadmap_context_document_units BEGIN
    ${BUMP_CONTEXT_DOCUMENT_REV_SEQ}
    UPDATE roadmap_context_documents
       SET sync_rev = ${NEXT_CONTEXT_DOCUMENT_REV}, sync_dirty = 1
     WHERE id = new.document_id;
  END
`);

db.run(`CREATE INDEX IF NOT EXISTS idx_roadmap_project ON roadmap_items(project_key, status)`);

/**
 * Promotes the triage vocabulary out of the free-text tag list and into its
 * column, so one card cannot carry a role twice and disagree with itself.
 * Deliberately AFTER the trigger definitions above: the promotion IS a content
 * edit, so it must version the card and mark it dirty, or a replica would keep
 * a promotion its upstream never learns about.
 * Idempotent by construction -- it only reads cards that still carry a role
 * tag, so the second startup matches nothing and writes nothing.
 * A card carrying several role tags resolves by the order of the role list,
 * where waiting on a human outranks being ready for anyone.
 */
{
  const triageByPrecedence: readonly string[] = [
    "needs-info",
    "needs-triage",
    "ready-for-human",
    "ready-for-agent",
    "wontfix",
  ];
  const rows = db
    .query("SELECT id, tags FROM roadmap_items WHERE triage IS NULL AND tags LIKE '%\"%'")
    .all() as { id: string; tags: string }[];
  let promoted = 0;
  for (const row of rows) {
    let tags: string[];
    try {
      const parsed: unknown = JSON.parse(row.tags);
      if (!Array.isArray(parsed)) continue;
      tags = parsed.filter((t): t is string => typeof t === "string");
    } catch (e) {
      log.error(`triage migration: unreadable tags on ${row.id}: ${String(e)}`);
      continue;
    }
    const role = triageByPrecedence.find((r) => tags.includes(r));
    if (role === undefined) continue;
    const kept = tags.filter((t) => !ROADMAP_TRIAGE_ROLES.includes(t as RoadmapTriage));
    db.run("UPDATE roadmap_items SET triage = ?, tags = ? WHERE id = ?", [
      role,
      JSON.stringify(kept),
      row.id,
    ]);
    promoted += 1;
  }
  if (promoted > 0) log.info(`triage migration: promoted ${promoted} card(s) from tag to column`);
}

/**
 * Single source of truth for the fts5 shadow columns: the virtual table DDL
 * and all three sync triggers below -- including the OF clause that decides
 * which writes even fire roadmap_fts_au -- derive from this one array, the
 * same pattern as revTrackedColumns/syncContentColumns above. A hand-copied
 * OF clause can drift from the DDL with every test still green (card
 * 5ce394ca: dropping `context` from a hand-copied OF list left 18 tests
 * passing while the context-append route, which writes only that column,
 * silently stopped being reindexed).
 */
const ROADMAP_FTS_COLUMNS = ["title", "description", "tags", "rationale", "context"];

// Free-text search index (card 15952e09). External-content table: FTS5 owns
// no data of its own, it indexes roadmap_items by its rowid (written
// EXPLICITLY below even though it is the default, so a reader sees at a
// glance that alignment is on the implicit rowid and NOT on the `id` TEXT
// primary key). title/description/tags default-searched, rationale/context
// opt-in via `q_deep` (their `context` bodies run to thousands of characters
// and would otherwise drown every other match). unicode61 + remove_diacritics
// gives case/accent-insensitive, non-contiguous-term matching for free.
db.run(`
  CREATE VIRTUAL TABLE IF NOT EXISTS roadmap_fts USING fts5(
    ${ROADMAP_FTS_COLUMNS.join(", ")},
    content='roadmap_items', content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  )
`);

// Three triggers keep roadmap_fts in sync with every write to roadmap_items,
// no matter which code path performs it (upsert, import, context-append, a
// future writer) -- the alternative (reindexing from handleRoadmapUpsert)
// would make "who else writes roadmap_items" a question whose answer matters;
// triggers make it not matter. Cheap at this corpus size (~115 cards); worth
// re-arbitrating past a few tens of thousands of rows.
//
// The UPDATE trigger issues a 'delete' using the OLD column values before
// inserting the NEW ones. Skipping the OLD values (e.g. passing new.* twice)
// leaves FTS5 unable to find the terms to remove: the index keeps phantom
// terms from the pre-update text, a silent desync that only shows up as
// stale search hits much later.
db.run(`
  CREATE TRIGGER roadmap_fts_ai AFTER INSERT ON roadmap_items BEGIN
    INSERT INTO roadmap_fts(rowid, ${ROADMAP_FTS_COLUMNS.join(", ")})
    VALUES (new.rowid, ${ROADMAP_FTS_COLUMNS.map((c) => `new.${c}`).join(", ")});
  END
`);
db.run(`
  CREATE TRIGGER roadmap_fts_ad AFTER DELETE ON roadmap_items BEGIN
    INSERT INTO roadmap_fts(roadmap_fts, rowid, ${ROADMAP_FTS_COLUMNS.join(", ")})
    VALUES ('delete', old.rowid, ${ROADMAP_FTS_COLUMNS.map((c) => `old.${c}`).join(", ")});
  END
`);
// Scoped to the searched columns, not a bare AFTER UPDATE: roadmap_rev_ai's
// internal UPDATE (rev bump on insert) also fires an UPDATE event on this
// table, and on any startup past the first it fires before roadmap_fts_ai
// has indexed the new rowid (SQLite runs same-event triggers in reverse
// creation order, and both are dropped/recreated every startup). A bare
// AFTER UPDATE would issue an FTS5 delete for that unindexed rowid, which
// fts5 refuses with SQLITE_CORRUPT_VTAB ("database disk image is
// malformed") whenever the index has zero segments.
db.run(`
  CREATE TRIGGER roadmap_fts_au AFTER UPDATE OF ${ROADMAP_FTS_COLUMNS.join(", ")} ON roadmap_items BEGIN
    INSERT INTO roadmap_fts(roadmap_fts, rowid, ${ROADMAP_FTS_COLUMNS.join(", ")})
    VALUES ('delete', old.rowid, ${ROADMAP_FTS_COLUMNS.map((c) => `old.${c}`).join(", ")});
    INSERT INTO roadmap_fts(rowid, ${ROADMAP_FTS_COLUMNS.join(", ")})
    VALUES (new.rowid, ${ROADMAP_FTS_COLUMNS.map((c) => `new.${c}`).join(", ")});
  END
`);

// Rebuild on every startup: makes a desync (e.g. a row written before the
// triggers existed, or a DB edited outside the broker) impossible to survive
// a restart. Cheap: ~115 cards.
db.run(`INSERT INTO roadmap_fts(roadmap_fts) VALUES('rebuild')`);

// Graph drafts: agent-escalated questions waiting to be opened in the Deck's
// graph view. Same durability philosophy as roadmap_items (no FK, plain-text
// peer snapshot) and deliberately NOT the messages table: listing is
// non-destructive (no drain), the status only flips when the OPERATOR opens
// the draft — a Deck crash or restart never loses a pending draft.
db.run(`
  CREATE TABLE IF NOT EXISTS graph_drafts (
    id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    from_peer TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    opened_at TEXT
  )
`);
db.run(`CREATE INDEX IF NOT EXISTS idx_graph_drafts_project ON graph_drafts(project_key, status)`);

// Dispatch requests (card bf76d37f): an agent asks the Deck to run the head
// wave of the roadmap queue, and the Deck posts back WHAT it dispatched. Same
// durability model as graph_drafts right above (no FK, plain-text peer
// snapshot, status flips, listing non-destructive): a Deck restart loses no
// parked request, and the row survives its answer so the requester can still
// read the outcome after its long poll gave up.
//
// `outcome` is JSON TEXT and stays NULL until resolved. It is deliberately not
// a set of columns: it is a report meant to be read once by the caller, not a
// thing to query on, and cards[] is variable-length.
db.run(`
  CREATE TABLE IF NOT EXISTS dispatch_requests (
    id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    from_peer TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    outcome TEXT
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS idx_dispatch_requests_project ON dispatch_requests(project_key, status)`
);
// All null for the default queue. A named lot's request records the execution it
// was made to: its window (operator, group, run) and its epoch.
for (const column of ["lot_id TEXT", "operator_id TEXT", "group_id TEXT", "run_ref TEXT", "epoch INTEGER"]) {
  try {
    db.run(`ALTER TABLE dispatch_requests ADD COLUMN ${column}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

// operator_id names a PERSON, not a host: two OS accounts on one machine share
// a hostname but must never see each other's approvals.
// Only public keys are stored -- operator_id is a digest of the key, so the
// binding is self-certifying and reading this table grants no ability to
// impersonate anyone.
db.run(`
  CREATE TABLE IF NOT EXISTS approval_operators (
    operator_id TEXT PRIMARY KEY,
    public_key  TEXT NOT NULL,
    label       TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )
`);

// Restricted per-session credentials (PLAN §6.8). Handed to spawned agents —
// including inside a sandbox container — so they may `add`/`wait` for their OWN
// session and nothing else. Never allowed to `claim`.
db.run(`
  CREATE TABLE IF NOT EXISTS approval_session_tokens (
    token_id    TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL,
    public_key  TEXT NOT NULL,
    session_ref TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    revoked_at  TEXT
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS idx_approval_tokens_operator ON approval_session_tokens(operator_id, session_ref)`
);

// Card 1def56da. `project_key` becomes a CREDENTIAL-derived field, like
// `session_ref` already was: before this, an agent chose it in the request body,
// so the scope filter card 4df14b5b made mandatory applied to a dimension
// declared by the party being filtered. The Deck stamps it at mint time.
//
// Idempotent, and the DEFAULT is load-bearing: a token minted before this
// column existed gets '', and `resolveProjectKey` in shared/approval-scope.ts
// refuses it by NAME ("this session token predates project scoping") instead of
// falling back on the body -- the fallback would be the defect reintroduced
// under cover of compatibility.
try {
  db.run("ALTER TABLE approval_session_tokens ADD COLUMN project_key TEXT NOT NULL DEFAULT ''");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Nullable by design: a NULL purpose is a legacy token and is never promoted to
// a run or a mandate.
for (const column of [
  "inbox_purpose TEXT",
  "inbox_version INTEGER",
  "run_ref TEXT",
  "group_id TEXT",
  "parent_token_id TEXT",
  "caller_ref TEXT",
  "authority TEXT",
  "tile_hash TEXT",
]) {
  try {
    db.run(`ALTER TABLE approval_session_tokens ADD COLUMN ${column}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}
db.run(`CREATE INDEX IF NOT EXISTS idx_approval_tokens_parent ON approval_session_tokens(parent_token_id)`);

let revokedTokenCount = 0;
for (const token of db.query("SELECT token_id, operator_id FROM approval_session_tokens WHERE revoked_at IS NULL").all() as Array<{ token_id: string; operator_id: string }>) {
  if (isAuthError(resolveTrustedOperator(token.operator_id))) {
    revokedTokenCount += db.run("UPDATE approval_session_tokens SET revoked_at = ? WHERE token_id = ?", [new Date().toISOString(), token.token_id]).changes;
  }
}
if (revokedTokenCount > 0) {
  log.warn("operator trust revoked active session tokens at startup", {
    count: revokedTokenCount,
    policy_state: operatorTrustSnapshot.state,
  });
}

// Notification channels an operator can be reached on (Telegram/Discord/ntfy).
db.run(`
  CREATE TABLE IF NOT EXISTS approval_channels (
    id           TEXT PRIMARY KEY,
    operator_id  TEXT NOT NULL,
    kind         TEXT NOT NULL,
    address      TEXT NOT NULL,
    label        TEXT NOT NULL DEFAULT '',
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL,
    last_used_at TEXT
  )
`);
db.run(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_channel_uniq ON approval_channels(operator_id, kind, address)`
);

// Bot tokens, encrypted at rest (shared/secret-box.ts). They live here rather
// than in a server-side config file because the operator enrols from the app:
// requiring shell access to the broker host to paste a token is not an
// experience we ship. One row per (operator, kind) -- Telegram allows a single
// getUpdates consumer per token, so the gateway must be this singleton.
db.run(`
  CREATE TABLE IF NOT EXISTS approval_channel_secrets (
    operator_id TEXT NOT NULL,
    kind        TEXT NOT NULL,
    secret_enc  TEXT NOT NULL,
    hint        TEXT NOT NULL DEFAULT '',
    label       TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    PRIMARY KEY (operator_id, kind)
  )
`);

// One-shot pairing codes: the Deck shows one, the operator sends it to the bot,
// the bot binds that address. Short-lived and consumed on first use, exactly
// like the companion's QR token.
db.run(`
  CREATE TABLE IF NOT EXISTS approval_pairing_codes (
    code        TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL,
    kind        TEXT NOT NULL,
    expires_at  TEXT NOT NULL
  )
`);

// Where each approval was posted, so every copy can be rewritten once one of
// them wins the race.
db.run(`
  CREATE TABLE IF NOT EXISTS approval_posts (
    approval_id  TEXT NOT NULL,
    kind         TEXT NOT NULL,
    binding_id   TEXT NOT NULL,
    external_ref TEXT NOT NULL,
    PRIMARY KEY (approval_id, kind, binding_id)
  )
`);
db.run(`CREATE INDEX IF NOT EXISTS idx_approval_posts_ref ON approval_posts(kind, external_ref)`);

db.run(`
  CREATE TABLE IF NOT EXISTS pending_approvals (
    id             TEXT PRIMARY KEY,
    operator_id    TEXT NOT NULL,
    origin_host    TEXT NOT NULL DEFAULT '',
    origin_user    TEXT NOT NULL DEFAULT '',
    project_key    TEXT NOT NULL DEFAULT '',
    group_id       TEXT NOT NULL DEFAULT '',
    from_peer      TEXT NOT NULL DEFAULT '',
    session_ref    TEXT NOT NULL DEFAULT '',
    tile_ref       TEXT NOT NULL DEFAULT '',
    reply_route    TEXT NOT NULL DEFAULT 'pty',
    reply_token    TEXT NOT NULL DEFAULT '',
    reply_group    TEXT NOT NULL DEFAULT '',
    last_wait_at   TEXT,
    producer_secret_hash TEXT NOT NULL DEFAULT '',
    questions_json TEXT,
    answers_json   TEXT,
    kind           TEXT NOT NULL,
    title          TEXT NOT NULL,
    question       TEXT NOT NULL,
    options_json   TEXT NOT NULL DEFAULT '[]',
    status         TEXT NOT NULL DEFAULT 'pending',
    answered_via   TEXT,
    answer_kind    TEXT,
    answer_text    TEXT,
    created_at     TEXT NOT NULL,
    notif_expires_at TEXT NOT NULL,
    answered_at    TEXT,
    delivered_at   TEXT
  )
`);
db.run(
  `CREATE INDEX IF NOT EXISTS idx_approvals_operator ON pending_approvals(operator_id, status)`
);

function migrateAddColumns(table: string, columns: string[]): void {
  for (const column of columns) {
    try {
      db.run(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
    }
  }
}

migrateAddColumns("messages", [
  "inbox_operator_id TEXT",
  "inbox_run_ref TEXT",
  "inbox_group_id TEXT",
  "inbox_project_key TEXT",
  "author_instance_ref TEXT",
  "author_peer_id_snapshot TEXT",
  "source_kind TEXT",
  "provenance_version INTEGER",
]);
for (const column of [
  "inbox_run_ref TEXT",
  "inbox_group_id TEXT",
  "author_instance_ref TEXT",
  "author_peer_id_snapshot TEXT",
  "source_kind TEXT",
  "provenance_version INTEGER",
  "close_reason TEXT",
  "closed_by_authority TEXT",
  "closed_by_instance_ref TEXT",
  "closed_by_peer_id_snapshot TEXT",
  "informational INTEGER NOT NULL DEFAULT 0",
  "danger_json TEXT",
  "recommended_option INTEGER",
]) {
  try {
    db.run(`ALTER TABLE pending_approvals ADD COLUMN ${column}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}
db.run(`CREATE INDEX IF NOT EXISTS idx_messages_inbox_run ON messages(to_token, inbox_run_ref)`);

// No foreign key or cascade: losing a peers or peer_sessions row must never turn a bound token back into a legacy one.
db.run(`
  CREATE TABLE IF NOT EXISTS inbox_instance_bindings (
    author_instance_ref TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL,
    run_ref TEXT NOT NULL,
    group_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    bound_at TEXT NOT NULL
  )
`);

// Business state of a deposit to the operator, apart from `messages`, which is a
// transport destroyed by unregister, by the Courrier purge and by the TTL. No
// foreign key or cascade: none of those paths may touch this table.
db.run(`
  CREATE TABLE IF NOT EXISTS inbox_message_entries (
    entry_id TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL,
    run_ref TEXT NOT NULL,
    group_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    sent_at TEXT NOT NULL,
    author_instance_ref TEXT NOT NULL,
    author_peer_id_snapshot TEXT NOT NULL,
    reply_token TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    settled_at TEXT,
    responded_reply_id TEXT,
    responded_message_id INTEGER,
    closed_by_authority TEXT,
    closed_by_instance_ref TEXT,
    closed_by_peer_id_snapshot TEXT,
    close_reason TEXT,
    UNIQUE (operator_id, run_ref, group_id, message_id, sent_at)
  )
`);

// Read cursors of a Deck RUN. A separate table from operator_inbox_sessions so a
// legacy session_id and a run-scoped one can never address the same cursor, and
// a cursor row names the run it belongs to.
db.run(`
  CREATE TABLE IF NOT EXISTS operator_inbox_run_sessions (
    session_id TEXT NOT NULL,
    operator_id TEXT NOT NULL,
    run_ref TEXT NOT NULL,
    group_id TEXT NOT NULL,
    last_id INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (session_id, operator_id, run_ref, group_id)
  )
`);

const selectInstanceBinding = db.prepare(
  `SELECT operator_id, run_ref, group_id, project_key FROM inbox_instance_bindings WHERE author_instance_ref = ?`
);

/** Resolves a binding by the DIGEST of an instance token; a database error propagates and is never read as "unbound". */
function bindingByRef(instanceRef: string): InboxInstanceBinding | null {
  return (selectInstanceBinding.get(instanceRef) as InboxInstanceBinding | null) ?? null;
}

function bindingOfToken(instanceToken: string): InboxInstanceBinding | null {
  return bindingByRef(deriveInstanceRef(instanceToken));
}

function registerResponse(peerId: string, instanceToken: string, role: string | null): RegisterResponse {
  const binding = bindingOfToken(instanceToken);
  return {
    peer_id: peerId,
    instance_token: instanceToken,
    inbox_binding: binding ? { version: 1, run_ref: binding.run_ref, group_id: binding.group_id } : null,
    role,
  };
}

/** The only part of an instance digest that leaves the broker: 12 characters, for display. */
function instanceHint(instanceRef: string): string {
  return instanceRef.slice(-12);
}

// Card 1def56da: rows written before project scoping carry project_key = '',
// which compares as an ordinary value here, not a wildcard -- nothing can claim
// them once every handler requires a scope.
// They are set abandoned rather than left pending forever, matching that
// status's own definition (producer gone, session closed).
// The WHERE clause only matches rows still pending, so rerunning this migration
// is a no-op on rows already handled.
{
  const stranded = db.run(
    `UPDATE pending_approvals SET status = 'abandoned'
      WHERE project_key = '' AND status IN ('pending','expired_notif')`
  ).changes;
  if (stranded > 0) {
    log.info(
      `migration: ${stranded} approval(s) predating project scoping marked abandoned (card 1def56da)`
    );
  }
}
db.run(
  `CREATE INDEX IF NOT EXISTS idx_approvals_project ON pending_approvals(project_key, status)`
);

// Migration: routing hint added once the hook stopped blocking — the verdict is
// now applied by the Deck, which needs to know WHICH tile to type into.
try {
  db.run("ALTER TABLE pending_approvals ADD COLUMN tile_ref TEXT NOT NULL DEFAULT ''");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (chantier 3189b002+874e9053): whether a row PARTICIPATES in
// tile-scoped merging at all. A row from before this migration reads back 1,
// which is today's behaviour -- every row merged, because only notifications
// existed.
try {
  db.run("ALTER TABLE pending_approvals ADD COLUMN mergeable INTEGER NOT NULL DEFAULT 1");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// A tile question whose permission raise has its own row: it takes no verdict.
try {
  db.run("ALTER TABLE pending_approvals ADD COLUMN absorbed_permission INTEGER NOT NULL DEFAULT 0");
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
}

// Migration (C-9): the return path. 'channel' delivers the answer to the peer
// as a claude-peers message; 'pty' leaves it to the Deck's keystrokes.
// last_wait_at: when the producer last waited on a 'hook' row, i.e. whether
// anyone is still there to receive a verdict. producer_secret_hash: sha256 of
// the secret handed to that producer alone, since every tile of a Deck window
// shares one session credential.
for (const col of [
  "reply_route TEXT NOT NULL DEFAULT 'pty'",
  "reply_token TEXT NOT NULL DEFAULT ''",
  "reply_group TEXT NOT NULL DEFAULT ''",
  "last_wait_at TEXT",
  "producer_secret_hash TEXT NOT NULL DEFAULT ''",
  "questions_json TEXT",
  "answers_json TEXT",
]) {
  try {
    db.run(`ALTER TABLE pending_approvals ADD COLUMN ${col}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("duplicate column name")) log.error(`migration: ${msg}`);
  }
}

// --- Helpers ---

/**
 * The PRE-L3-a identity key: sha256(host, cwd, group_id). Kept verbatim, and
 * kept CALLED (by sessionKey below, on BOTH its branches) rather than merely
 * kept around: that is what makes "a legacy row is still resurrected by a
 * register with no discriminant" true BY CONSTRUCTION for every non-Deck CLI
 * user, instead of an equality a test would have to pin with a frozen hex
 * literal. This is the ONLY base chain in the file, so a change to it moves
 * both the legacy and the widened key together -- see sessionKey, which hashes
 * this DIGEST rather than re-listing the same fields (an earlier revision
 * re-copied them inline, and a review measured that a separator changed here
 * would then not have followed there).
 */
function legacySessionKey(host: string, cwd: string, groupId: GroupId): string {
  return createHash("sha256")
    .update(host)
    .update("\0")
    .update(cwd)
    .update("\0")
    .update(groupId)
    .digest("hex");
}

/**
 * deskSession must be an unguessable capability (a randomUUID stable across
 * /clear, compact and restart), never a derivable value like a tile index, slot
 * number, or pid -- those are visible to any agent in the same repo and would
 * turn this widening into a regression.
 * Residual: an agent that can already read another tile's environment can still
 * impersonate it; this only raises the bar, it does not create a new exposure.
 */
function sessionKey(
  host: string,
  cwd: string,
  groupId: GroupId,
  deskSession?: string | null
): string {
  const discriminant = (deskSession ?? "").trim();
  const base = legacySessionKey(host, cwd, groupId);
  if (!discriminant) return base;
  return createHash("sha256").update(base).update("\0").update(discriminant).digest("hex");
}

function deriveDefaultId(host: string, cwd: string, groupId: GroupId): string {
  const sanitize = (s: string): string =>
    s.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const hostPart = sanitize(host).slice(0, 20) || "peer";
  const cwdPart = sanitize(cwd.split(/[/\\]/).pop() ?? "").slice(0, 12);
  const base = cwdPart ? `${hostPart}-${cwdPart}` : hostPart;

  const exists = db.query("SELECT 1 FROM peers WHERE peer_id = ? AND group_id = ?");
  // Card 39c40571 layer 2: this is the THIRD path that mints a peer_id, and it
  // was the only one not consulting RESERVED_PEER_IDS (set_id refuses them,
  // cleanPeerIds strips them). `host` and `cwd` come straight from the request
  // body, and sanitize("deck") is "deck" with an empty cwd basename, so a
  // caller could register a peer literally NAMED after a reserved identity and
  // then author writes as it with a perfectly real token. The collision loop
  // could not catch it either: it only looks inside the SAME group, while the
  // sentinel rows live in 'default'. Suffixed rather than refused, so a machine
  // whose hostname happens to be 'deck' still registers instead of being
  // locked out of the product by its own name.
  let candidate = RESERVED_PEER_IDS.includes(base) ? `${base}-1` : base;
  let suffix = 1;
  const MAX_SUFFIX = 1000;
  while (exists.get(candidate, groupId) || RESERVED_PEER_IDS.includes(candidate)) {
    suffix += 1;
    if (suffix > MAX_SUFFIX) {
      candidate = `${base}-${Date.now().toString(36)}`;
      break;
    }
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

// --- Stale cleanup (dormant lifecycle) ---

// Hostname of THIS broker process. PID-based liveness only applies to peers
// registered from the same machine. Cross-machine peers are reaped via the
// heartbeat staleness sweep (sweepInactivePeers).
const BROKER_HOST = hostname();
const peerTelemetryRegistry = createPeerTelemetryRegistry({ isLive: peerIsLive });

// Telemetry imported through federation stays in RAM beside the launch
// registry. A namespace is the answering side's identity (the replica id on an
// upstream, the upstream id on a replica); a key is the LOCAL token of the
// relayed or mirrored row, never a value read off the wire.
const peerTelemetryImports = createPeerTelemetryImportCache();
const telemetryImportNamespaces = new Set<string>();
let federationImportNamespace: string | null = null;

type TelemetryImportAction =
  | { kind: "replace"; namespace: string; directory: Map<string, unknown> }
  | { kind: "drop"; namespace: string };

function applyTelemetryImports(actions: TelemetryImportAction[]): void {
  for (const action of actions) {
    if (action.kind === "drop") {
      peerTelemetryImports.removeNamespace(action.namespace);
      telemetryImportNamespaces.delete(action.namespace);
      continue;
    }
    telemetryImportNamespaces.add(action.namespace);
    const result = peerTelemetryImports.applyNamespace(action.namespace, action.directory);
    if (result.refusedCount > 0) {
      log.warn("federation: telemetry entries were refused, each peer keeps its previous observation", {
        refusedCount: result.refusedCount,
        reasons: result.refused.map((r) => r.reason),
      });
    }
  }
}

function forgetImportedTelemetry(token: InstanceToken): void {
  for (const namespace of telemetryImportNamespaces) peerTelemetryImports.removeToken(namespace, token);
}

function resolvePeerTelemetry(p: { instance_token: InstanceToken; via: string | null }): PeerTelemetrySnapshot | null {
  if (p.via === null) return peerTelemetryRegistry.telemetryFor(p.instance_token);
  if (BROKER_MODE === "replica") {
    return federationImportNamespace === null
      ? null
      : peerTelemetryImports.read(federationImportNamespace, p.instance_token);
  }
  const row = db.query("SELECT relay_id FROM peers WHERE instance_token = ?").get(p.instance_token) as
    | { relay_id: string | null }
    | null;
  return row?.relay_id ? peerTelemetryImports.read(row.relay_id, p.instance_token) : null;
}

function telemetryFields(t: PeerTelemetrySnapshot): PeerTelemetrySnapshot {
  return {
    model: t.model,
    modelId: t.modelId,
    contextPct: t.contextPct,
    contextWindow: t.contextWindow,
    observedAt: t.observedAt,
  };
}

function purgeTelemetryRunsWithoutLiveCredential(): void {
  for (const run of peerTelemetryRegistry.runs()) {
    if (!hasLiveRunCredential(run.operatorId, run.runRef, run.groupId)) peerTelemetryRegistry.forgetRun(run);
  }
}

function cleanStalePeers(): void {
  // Phase 1: bascule active -> dormant pour les pids morts (same-host only).
  // A relayed or mirrored row (pid 0) is excluded by its columns, not by its
  // host: it may well carry this very hostname, and its liveness is the
  // replica's business, propagated through last_seen.
  const actives = db.query(
    `SELECT instance_token, pid FROM peers
     WHERE status = 'active' AND host = ? AND relay_id IS NULL AND via IS NULL`
  ).all(BROKER_HOST) as { instance_token: string; pid: number }[];
  for (const peer of actives) {
    if (!pidExists(peer.pid)) {
      db.run(
        "UPDATE peers SET status = 'dormant' WHERE instance_token = ?",
        [peer.instance_token]
      );
      peerTelemetryRegistry.forgetOwner(peer.instance_token);
    }
  }

  // Phase 2: purge dormants au-dela du TTL. Every reserved sentinel row (card
  // 37a2b8c7 volet 3: derived from SENTINEL_INSTANCE_TOKENS, not one literal
  // per constant) is exempt -- it is permanently dormant and must outlive the
  // TTL so /announce's and the operator inbox's from_token FK always resolves.
  const cutoff = `-${DORMANT_TTL_HOURS} hours`;
  const sentinelPlaceholders = SENTINEL_INSTANCE_TOKENS.map(() => "?").join(", ");
  const expired = db.query(
    `SELECT instance_token FROM peers
     WHERE status = 'dormant' AND last_seen < datetime('now', ?)
       AND instance_token NOT IN (${sentinelPlaceholders})`
  ).all(cutoff, ...SENTINEL_INSTANCE_TOKENS) as { instance_token: string }[];
  for (const { instance_token } of expired) {
    purgeDormantPeerTx(instance_token);
  }
  purgeTelemetryRunsWithoutLiveCredential();
}

// Must clear BOTH FK directions before deleting the peer row (messages.from_token
// and messages.to_token both reference peers), and the three deletes must land
// together: an abrupt death in between would leave a peer without its sessions.
const purgeDormantPeerTx = db.transaction((instance_token: string) => {
  db.run("DELETE FROM messages WHERE from_token = ? OR to_token = ?", [instance_token, instance_token]);
  db.run("DELETE FROM peer_sessions WHERE instance_token = ?", [instance_token]);
  db.run("DELETE FROM peers WHERE instance_token = ?", [instance_token]);
  peerTelemetryRegistry.forgetOwner(instance_token);
  forgetImportedTelemetry(instance_token);
});

cleanStalePeers();
guardedInterval("cleanStalePeers", cleanStalePeers, CLEAN_INTERVAL_MS);

// --- Heartbeat-staleness sweep (active_stale_sec) ---

const processGenerationLog = log.child("process-generation");
const measureGeneration = (pid: number) => measureWriterGeneration(pid, processGenerationLog);

async function sweepInactivePeers(): Promise<void> {
  // Two cutoffs: a mirror has no heartbeat of its own and gets the longer,
  // pass-interval-derived cutoff; every other row (local peers, and rows an
  // upstream relays for a replica) gets the operator's ACTIVE_STALE_SEC.
  const cutoff = new Date(Date.now() - ACTIVE_STALE_SEC * 1000).toISOString();
  const mirrorCutoff = new Date(Date.now() - MIRROR_ACTIVE_STALE_SEC * 1000).toISOString();
  const silent = db
    .query(
      `SELECT instance_token, host, pid, pid_generation, relay_id, via FROM peers
        WHERE status = 'active' AND last_seen < ? AND NOT ${MIRROR_ROW_SQL}`
    )
    .all(cutoff) as {
    instance_token: string;
    host: string;
    pid: number;
    pid_generation: string | null;
    relay_id: string | null;
    via: string | null;
  }[];
  const dormantUnlessHeartbeat = (token: string): void => {
    db.run(`UPDATE peers SET status = 'dormant' WHERE instance_token = ? AND status = 'active' AND last_seen < ?`, [
      token,
      cutoff,
    ]);
    peerTelemetryRegistry.forgetOwner(token);
    forgetImportedTelemetry(token);
  };
  // Everything that needs no measure is judged in one synchronous block, so a
  // pass stays atomic for all rows but the few whose process must be measured.
  const toMeasure = silent.filter((row) => {
    if (mayStayActiveWithoutHeartbeat(BROKER_MODE, row, BROKER_HOST)) return true;
    dormantUnlessHeartbeat(row.instance_token);
    return false;
  });
  const staleMirrors = db
    .query(`SELECT instance_token FROM peers WHERE status = 'active' AND last_seen < ? AND ${MIRROR_ROW_SQL}`)
    .all(mirrorCutoff) as { instance_token: InstanceToken }[];
  db.run(`UPDATE peers SET status = 'dormant' WHERE status = 'active' AND last_seen < ? AND ${MIRROR_ROW_SQL}`, [
    mirrorCutoff,
  ]);
  for (const mirror of staleMirrors) forgetImportedTelemetry(mirror.instance_token);
  for (const row of toMeasure) {
    if (!(await keepsActiveWithoutHeartbeat(BROKER_MODE, row, BROKER_HOST, measureGeneration))) {
      dormantUnlessHeartbeat(row.instance_token);
    }
  }
  purgeTelemetryRunsWithoutLiveCredential();
}
guardedInterval("sweepInactivePeers", sweepInactivePeers, SWEEP_INTERVAL_SEC * 1000);

// --- Context deposits: RAM only, never persisted, federated or logged ---

const selectLiveLocalOwner = db.query(
  `SELECT peer_id, group_id FROM peers
    WHERE instance_token = ? AND status = 'active' AND relay_id IS NULL AND via IS NULL`
);
const contextRegistry = new ContextRegistry({
  ownerIfActive: (instanceToken) =>
    selectLiveLocalOwner.get(instanceToken) as { peer_id: string; group_id: string } | null,
});
guardedInterval("sweepContextDeposits", () => contextRegistry.sweep(), CLEAN_INTERVAL_MS);

/**
 * Routes off the card's own locked_group column, never re-derived by joining
 * locked_by against a live peers row -- the sweep fires precisely when no live
 * peer for locked_by exists, so a join-based route would silently miss the
 * abandonment it exists to report.
 * A NULL locked_group (migration-era row) is logged and dropped, never
 * defaulted to 'default': that group pins no secret, so a misrouted message
 * would be readable by any holder of the shared token.
 * Sender is DECK_INSTANCE_TOKEN directly, not routed through the normal
 * message-send path: the sweep is not a peer, and there is no row for the usual
 * bookkeeping to update.
 */
function emitLockAbandonedEvent(row: {
  id: string;
  title: string;
  locked_by: string | null;
  locked_group: string | null;
  held_minutes: number | null;
  status: RoadmapStatus;
  lock_parked_at: string | null;
}): void {
  if (row.locked_group === null) {
    log.warn("releaseStaleLocks: dropped an abandonment event, row has no locked_group to route it (migration-era row)", {
      roadmap_id: row.id,
    });
    return;
  }
  if (!groupMayCarryOperatorInbox(row.locked_group)) {
    log.warn("releaseStaleLocks: dropped an abandonment event, group cannot carry the operator inbox", {
      roadmap_id: row.id,
      group_id: row.locked_group,
    });
    return;
  }
  const minutes = Math.max(0, row.held_minutes ?? 0);
  // An expired park was a deliberate release, an abandonment was not, and only an in_progress row goes back to 'planned'.
  const eventFragment = row.lock_parked_at !== null ? "its park expired" : "abandoned";
  const statusFragment = row.status === "in_progress" ? " -- it is back to 'planned'" : "";
  const text = `Card ${JSON.stringify(row.title)} (${row.id}) was held by '${row.locked_by ?? "unknown"}' for ${minutes} minute${minutes === 1 ? "" : "s"}, then ${eventFragment}${statusFragment}.`;
  insertSystemMessage.run(DECK_INSTANCE_TOKEN, OPERATOR_INSTANCE_TOKEN, row.locked_group, text, new Date().toISOString());
}

/**
 * The columns a lock RELEASE (or a hand-over to another holder) must clear
 * beside the lock itself. `lock_relay` is what tells this broker "the holder is
 * that replica's agent", and every right a replica has over a card it does not
 * otherwise own -- writing behind the lock, releasing it -- is read from it: a
 * pointer left behind by a released lock is a right left behind. The
 * contested list goes with it, because contestation is defined against a
 * holder and there is none any more.
 * Written as a SET fragment so a release path cannot half-apply it.
 */
const CLEAR_LOCK_RELAY_SET =
  "lock_relay = NULL, lock_relay_seen = NULL, lock_contested_by = '[]'";

/**
 * The lock columns every release path clears. Park, relay, operator_id and
 * status stay outside it: what each path does with them differs on purpose
 * (on a replica, the upsert leaves the relay columns to the replication pass).
 */
const CLEAR_LOCK_SET =
  "locked = 0, locked_by = NULL, locked_group = NULL, locked_by_token = NULL, locked_at = NULL";

/**
 * A lock RELAYED for a replica's agent has no `peers` row on this broker and no
 * local write refreshing its `updated_at`: the replica's own heartbeat
 * (`lock_relay_seen`, rewritten by every claim of its replication pass) is the
 * liveness signal, and it stands in for BOTH -- the absent owner row and the
 * silent card. Written once and bound with the grace window, so the two
 * LIVENESS clauses of the sweep cannot disagree on what "still there" means.
 * Once the replica goes quiet for LOCK_GRACE_SEC the lock falls exactly like an
 * abandoned local one.
 *
 * The park-expiry clause deliberately does NOT read it: that clause releases a
 * card whose park outlived its TTL whatever the owner's liveness -- an operator
 * decision that has expired, not a silence to interpret -- and a relay is an
 * owner like any other there.
 */
const RELAY_HEARTBEAT_FRESH =
  "COALESCE(lock_relay IS NOT NULL AND datetime(lock_relay_seen) >= datetime('now', ?), 0)";

// --- Stale roadmap-lock sweep (PLAN K2) ---
// Releases agent work-locks whose owner is gone or that outlived the TTL, so a
// crashed or abandoned session never freezes an item forever. A released item
// drops back to 'planned': visibly up for grabs again. `datetime(...)` wraps
// the stored values because locked_at/updated_at may mix SQLite and ISO-8601
// formats depending on the writer.
// Card c33a5968: no inactive guard here, deliberately -- this sweep only
// RELEASES (locked -> 0, in_progress -> planned), it never claims a card, so
// it cannot violate the "inactive card can't become in_progress/locked" rule.
function releaseStaleLocks(): void {
  // Each clause SELECTs the rows before the UPDATE clears them, so the
  // abandonment event reports the row's pre-release state, not the NULLs the
  // UPDATE just wrote.
  // held_minutes is computed in SQL via julianday, sidestepping the
  // space-vs-'T'-timestamp parsing pitfall that has to be handled explicitly in
  // JS.
  // A 'remote' scope means the lock is a MIRROR of one held on the upstream
  // broker, refreshed by the replication pull and by nothing else: no local
  // peer carries its owner and no local write refreshes updated_at, so every
  // clause below would release it on sight -- and the release would then be
  // pushed back as a local content change. Exempted once, in the shared
  // helper, so a fourth clause inherits the exemption.
  const release = (where: string, params: string[]): void => {
    const abandoned = db
      .query(
        `SELECT id, title, locked_by, locked_group, status, lock_parked_at,
                CAST((julianday('now') - julianday(locked_at)) * 1440 AS INTEGER) AS held_minutes
           FROM roadmap_items
          WHERE locked = 1 AND lock_scope IS NOT 'remote' AND ${where}`
      )
      .all(...params) as {
      id: string;
      title: string;
      locked_by: string | null;
      locked_group: string | null;
      status: RoadmapStatus;
      lock_parked_at: string | null;
      held_minutes: number | null;
    }[];
    db.run(
      `UPDATE roadmap_items SET
         ${CLEAR_LOCK_SET}, operator_id = NULL,
         lock_parked_at = NULL, lock_parked_by = NULL, ${CLEAR_LOCK_RELAY_SET},
         status = CASE WHEN status = 'in_progress' THEN 'planned' ELSE status END,
         updated_by = 'lock-sweep', updated_at = datetime('now')
       WHERE locked = 1 AND lock_scope IS NOT 'remote' AND ${where}`,
      params
    );
    for (const row of abandoned) emitLockAbandonedEvent(row);
  };
  // TTL: no write at all on the item for LOCK_TTL_SEC (any roadmap_update,
  // e.g. a context enrichment by the working agent, refreshes updated_at).
  // Card aaf4537d: prefixed with the park-immunity guard -- a PARKED card
  // (Pause stop) is exempt from this ordinary staleness timeout; clause 3
  // below is the only clause that may release it, and only once the park
  // itself expires (LOCK_PARK_TTL_SEC), or the park would defeat the sweep
  // that a paused agent's owner-gone silence would otherwise trigger.
  release(
    `lock_parked_at IS NULL
     AND ${RELAY_HEARTBEAT_FRESH} = 0
     AND datetime(updated_at) < datetime('now', ?)`,
    [`-${LOCK_GRACE_SEC} seconds`, `-${LOCK_TTL_SEC} seconds`]
  );
  // Grace is anchored on the owner's last real heartbeat, not on when the lock
  // was taken -- anchoring on lock time gave zero effective grace to any lock
  // held longer than the grace window, the common case.
  // Liveness is scoped by project_key alone; group_id stays out by design.
  // Uses SQL's NULL-safe `IS`, not `=`, so a NULL project_key only matches
  // other NULL project_keys rather than comparing as NULL/false against
  // everything.
  release(
    `lock_parked_at IS NULL
     AND ${RELAY_HEARTBEAT_FRESH} = 0
     AND NOT EXISTS (
       SELECT 1 FROM peers p
       WHERE p.peer_id = roadmap_items.locked_by
         AND p.project_key IS roadmap_items.project_key
         AND (roadmap_items.locked_group IS NULL OR p.group_id IS roadmap_items.locked_group)
         AND (p.status = 'active' OR datetime(p.last_seen) >= datetime('now', ?))
     )`,
    [`-${LOCK_GRACE_SEC} seconds`, `-${LOCK_GRACE_SEC} seconds`]
  );
  // The park itself expires: a card parked past the park TTL is swept even if
  // its updated_at was refreshed by a permitted edit meanwhile and its owner is
  // still alive -- the other two clauses never catch that case on their own.
  release(`lock_parked_at IS NOT NULL AND datetime(lock_parked_at) < datetime('now', ?)`, [
    `-${LOCK_PARK_TTL_SEC} seconds`,
  ]);
}
guardedInterval("releaseStaleLocks", releaseStaleLocks, LOCK_SWEEP_SEC * 1000);

// --- Lot send registry lifecycle ---

migrateAddColumns("roadmap_lot_dispatched", ["claimed_at TEXT", "settled_at TEXT", "settled_as TEXT"]);
db.run("CREATE INDEX IF NOT EXISTS idx_roadmap_lot_dispatched_lot ON roadmap_lot_dispatched(project_key, lot_id)");
db.run(
  "CREATE INDEX IF NOT EXISTS idx_roadmap_lot_dispatched_open ON roadmap_lot_dispatched(card_id) WHERE settled_at IS NULL"
);
// A closed card settles its sends for good. A claimed card handed back settles
// a default queue send always; a named lot's only while its epoch is running and
// the lock sweep did not do it: past that, the operator decides card by card.
// Only the write that releases counts: every upsert rewrites status and lock.
db.run("DROP TRIGGER IF EXISTS roadmap_lot_dispatched_lifecycle");
db.run(`
  CREATE TRIGGER roadmap_lot_dispatched_lifecycle AFTER UPDATE OF status, locked ON roadmap_items
  BEGIN
    UPDATE roadmap_lot_dispatched SET claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE card_id = NEW.id AND settled_at IS NULL AND claimed_at IS NULL AND NEW.status = 'in_progress';
    UPDATE roadmap_lot_dispatched
       SET settled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), settled_as = 'card_closed'
     WHERE card_id = NEW.id AND settled_at IS NULL AND NEW.status IN ('done', 'archived');
    UPDATE roadmap_lot_dispatched
       SET settled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), settled_as = 'abandoned'
     WHERE card_id = NEW.id AND settled_at IS NULL AND claimed_at IS NOT NULL
       AND NEW.status IN ('idea', 'planned') AND NEW.locked = 0 AND (OLD.status = 'in_progress' OR OLD.locked = 1)
       AND (lot_id = '${DEFAULT_ROADMAP_LOT_ID}' OR (NEW.updated_by IS NOT 'lock-sweep' AND EXISTS (
         SELECT 1 FROM roadmap_lot_executions e
          WHERE e.project_key = roadmap_lot_dispatched.project_key AND e.lot_id = roadmap_lot_dispatched.lot_id
            AND e.epoch = roadmap_lot_dispatched.epoch AND e.state = 'running')));
  END
`);

// A claim or a settlement waiting to become a fact: SQL takes no digest. It names its send alone, the send
// registry holding only sends made on this broker.
db.run(`
  CREATE TABLE IF NOT EXISTS roadmap_lot_pending_facts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    operator_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    blocked_code TEXT
  )
`);
// A blocked row is tried again by the next broker to open this database.
db.run("UPDATE roadmap_lot_pending_facts SET blocked_code = NULL");
/** The most waiting rows one drain turns into facts; the next one takes up where it stopped. */
const LOT_DRAIN_MAX = 200;
for (const [column, kind] of [["claimed_at", "claim"], ["settled_at", "settle"]] as const) {
  db.run(`DROP TRIGGER IF EXISTS roadmap_lot_pending_${kind}`);
  db.run(`
    CREATE TRIGGER roadmap_lot_pending_${kind} AFTER UPDATE OF ${column} ON roadmap_lot_dispatched
    WHEN OLD.${column} IS NULL AND NEW.${column} IS NOT NULL AND EXISTS (
      SELECT 1 FROM roadmap_lot_executions e
       WHERE e.project_key = NEW.project_key AND e.lot_id = NEW.lot_id AND e.epoch = NEW.epoch
         AND e.execution_ref IS NOT NULL)
    BEGIN
      INSERT INTO roadmap_lot_pending_facts (kind, operator_id, operation_id, card_id)
      VALUES ('${kind}', NEW.operator_id, NEW.operation_id, NEW.card_id);
    END
  `);
}

/** The sends of one lot still waited on, oldest first. */
function openLotSends(projectKey: string, lotId: string): LotSendRow[] {
  return db
    .query(
      `SELECT s.* FROM roadmap_lot_dispatched s JOIN roadmap_items i ON i.id = s.card_id
        WHERE s.project_key = ? AND s.lot_id = ? AND s.settled_at IS NULL AND i.status NOT IN ('done', 'archived')
        ORDER BY s.sent_at, s.card_id`
    )
    .all(projectKey, lotId) as LotSendRow[];
}

type LotSendRow = LotSendRecord & { claimed_at: string | null };

/** Whether a write would take a card with an open send out of its lot; no lot and the default queue are one. */
function strandsOpenSend(card: { id: string; lot_id: string | null }, nextLotId: string | null): boolean {
  if ((card.lot_id ?? DEFAULT_ROADMAP_LOT_ID) === (nextLotId ?? DEFAULT_ROADMAP_LOT_ID)) return false;
  const open = db
    .query(
      `SELECT 1 FROM roadmap_lot_dispatched s JOIN roadmap_items i ON i.id = s.card_id
        WHERE s.card_id = ? AND s.settled_at IS NULL AND i.status NOT IN ('done', 'archived')`
    )
    .get(card.id);
  return open !== null;
}

/** The epoch of the lot's latest closed execution, 0 when none: what a start signs. */
function lastClosedEpoch(projectKey: string, lotId: string): number {
  const row = db
    .query(
      "SELECT COALESCE(MAX(epoch), 0) AS epoch FROM roadmap_lot_executions WHERE project_key = ? AND lot_id = ? AND state = 'closed'"
    )
    .get(projectKey, lotId) as { epoch: number };
  return row.epoch;
}

// --- Lot execution guard ---

function hasLiveRunCredential(operatorId: string, runRef: string, groupId: string): boolean {
  const row = db
    .query(
      `SELECT EXISTS(
         SELECT 1 FROM approval_session_tokens
          WHERE operator_id = ? AND inbox_purpose = 'run' AND run_ref = ? AND group_id = ?
            AND revoked_at IS NULL AND expires_at > ?
       ) AS live`
    )
    .get(operatorId, runRef, groupId, new Date().toISOString()) as { live: number };
  return row.live === 1;
}

function lotExecutionPresence(execution: LotExecution): LotExecutionPresence {
  const peers = db
    .query("SELECT instance_token, status, last_seen FROM peers WHERE group_id = ?")
    .all(execution.group_id) as { instance_token: string; status: string; last_seen: string }[];
  const controller = peers.find((p) => deriveInstanceRef(p.instance_token) === execution.controller_ref);
  return {
    runCredentialLive: hasLiveRunCredential(execution.operator_id, execution.run_ref, execution.group_id),
    controller: controller
      ? { active: controller.status === "active", lastSeenMs: Date.parse(controller.last_seen) }
      : null,
  };
}

/** The stored facts found unservable and not since read again: traced once each, counted in the sync status. */
const unreadableLotFacts = new Set<string>();

/** The facts of this broker that the upstream refused for good, with the code: held in front of the sent cursor, never skipped. */
const refusedLotFacts = new Map<string, string>();

/**
 * The facts held of one lot, in the order this broker got them: whoever wrote them, or those it wrote itself.
 * Its own are told by its mark alone, the origin a fact declares being whatever its sender put there.
 */
function heldLotFacts(projectKey: string, lotId: string, writtenHere = false): LotFact[] {
  const rows = db
    .query("SELECT * FROM roadmap_lot_facts WHERE project_key = ? AND lot_id = ? AND written_here >= ? ORDER BY seq")
    .all(projectKey, lotId, writtenHere ? 1 : 0) as LotFactRow[];
  return rows.flatMap((row) => storedLotFact(row) ?? []);
}

function writeOwnLotFact(fact: LotFact): void {
  insertLotFact(fact, lotFactFingerprint(canonicalLotFact(fact)), null, true);
}

class LotFrontierTooWide extends Error {
  readonly code = "frontier_too_wide";
  constructor(lotId: string, readonly count: number) {
    super(`lot ${lotId}: frontier_too_wide, a new fact would cite ${count} facts`);
  }
}

/** The facts of a lot that no other fact of it cites, as `lotFactHeads` counts them. */
function lotHeadCount(projectKey: string, lotId: string): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM roadmap_lot_fact_heads WHERE project_key = ? AND lot_id = ?")
    .get(projectKey, lotId) as { n: number };
  return row.n;
}

/** Throws rather than write a fact citing less than its writer holds. */
function wholeCitation<T extends { ok: true }>(citation: T | Extract<LotCitation, { ok: false }>, lotId: string): T {
  if (!citation.ok) throw new LotFrontierTooWide(lotId, citation.count);
  return citation;
}

/**
 * The start of a new execution. It follows this broker's latest closure, and through it the earlier ones;
 * another broker's closure is only seen, no gesture here having accepted it. The caller holds the transaction.
 */
function recordLotStart(projectKey: string, lotId: string, executionRef: string, epoch: number): void {
  const held = heldLotFacts(projectKey, lotId);
  const closed = heldLotFacts(projectKey, lotId, true).filter((fact) => fact.kind === "close").at(-1);
  const { parents, frontier } = wholeCitation(
    lotStartFrontier(new Map(held.map((fact) => [fact.fact_id, fact])), closed ? [closed.fact_id] : []),
    lotId
  );
  writeOwnLotFact({
    fact_id: randomUUID(),
    origin_broker_id: BROKER_ID,
    project_key: projectKey,
    lot_id: lotId,
    execution_ref: executionRef,
    kind: "start",
    parents,
    frontier,
    payload: { epoch },
  });
}

/** What the next fact of an execution cites: the last ones this broker wrote of it. */
function ownChainHeads(projectKey: string, lotId: string, executionRef: string): string[] {
  const own = heldLotFacts(projectKey, lotId, true).filter((fact) => fact.execution_ref === executionRef);
  return wholeCitation(lotFactHeads(own), lotId).ids;
}

/** Null for an execution born without one, and on the default queue, which has no execution. */
function executionRefOf(projectKey: string, lotId: string, epoch: number): string | null {
  const row = db
    .query("SELECT execution_ref FROM roadmap_lot_executions WHERE project_key = ? AND lot_id = ? AND epoch = ?")
    .get(projectKey, lotId, epoch) as { execution_ref: string | null } | null;
  return row?.execution_ref ?? null;
}

/**
 * Turns waiting claims and settlements into facts, oldest first and a batch at most, in one write transaction:
 * a row leaves with its fact or stays, blocked under the code of its failure, which fails no caller. To run
 * before the journal is read, never between two reads of one answer.
 */
function drainLotPendingFacts(): void {
  if (db.query("SELECT 1 FROM roadmap_lot_pending_facts WHERE blocked_code IS NULL LIMIT 1").get() === null) return;
  db.transaction(() => {
    const rows = db
      .query(
        `SELECT p.seq, p.kind, s.project_key, s.lot_id, e.execution_ref, s.operator_id, s.operation_id, s.card_id
           FROM roadmap_lot_pending_facts p
           JOIN roadmap_lot_dispatched s
             ON s.operator_id = p.operator_id AND s.operation_id = p.operation_id AND s.card_id = p.card_id
           JOIN roadmap_lot_executions e
             ON e.project_key = s.project_key AND e.lot_id = s.lot_id AND e.epoch = s.epoch
          WHERE p.blocked_code IS NULL ORDER BY p.seq LIMIT ?`
      )
      .all(LOT_DRAIN_MAX) as (PendingLotSettlement & { seq: number; kind: "claim" | "settle" })[];
    // Each execution's heads, read once: a fact citing them all is then the only one.
    const heads = new Map<string, string[]>();
    for (const { seq, kind, ...send } of rows) {
      const { project_key, lot_id, execution_ref, operator_id, operation_id, card_id } = send;
      try {
        // Nested, so that a failure undoes this row's writes alone.
        const written = db.transaction(() => {
          const writer = {
            fact_id: randomUUID(),
            origin_broker_id: BROKER_ID,
            parents: heads.get(execution_ref) ?? ownChainHeads(project_key, lot_id, execution_ref),
          };
          if (kind === "settle") writeOwnLotFact(settleFactFromRow(send, writer));
          else {
            writeOwnLotFact({
              ...writer,
              project_key,
              lot_id,
              execution_ref,
              kind: "claim",
              payload: { origin_broker_id: BROKER_ID, operator_id, operation_id, card_id },
            });
          }
          db.run("DELETE FROM roadmap_lot_pending_facts WHERE seq = ?", [seq]);
          return writer.fact_id;
        })();
        heads.set(execution_ref, [written]);
      } catch (error) {
        const { code, name } = error as { code?: string; name?: string };
        const blocked = code ?? name ?? "unknown";
        db.run("UPDATE roadmap_lot_pending_facts SET blocked_code = ? WHERE seq = ?", [blocked, seq]);
        log.error(`lot fact: a waiting ${kind} cannot be written and stays blocked (${blocked})`, {
          project_key,
          lot_id,
          card_id,
          error: String(error),
        });
      }
    }
  }).immediate();
}

/** The send of one card, after what its execution already told. The caller holds the transaction. */
function recordLotSend(send: LotSendRecord): void {
  const { project_key, lot_id, operator_id, operation_id, card_id } = send;
  // The resend that settled the card's earlier send is told first.
  drainLotPendingFacts();
  const execution_ref = executionRefOf(project_key, lot_id, send.epoch);
  if (execution_ref === null) return;
  writeOwnLotFact({
    fact_id: randomUUID(),
    origin_broker_id: BROKER_ID,
    project_key,
    lot_id,
    execution_ref,
    kind: "send",
    parents: ownChainHeads(project_key, lot_id, execution_ref),
    payload: { operator_id, operation_id, card_id },
  });
}

type LotEnd =
  | { kind: "interrupt"; payload: { reason: LotInterruptionReason } }
  | { kind: "close"; payload: Record<string, never> };

/**
 * How an execution ended, over what this broker last wrote of it. It goes by the execution's ref and not by
 * the flag: a start once written gets its end. The caller holds the transaction.
 */
function recordLotEnd(projectKey: string, lotId: string, epoch: number, end: LotEnd): void {
  drainLotPendingFacts();
  const execution_ref = executionRefOf(projectKey, lotId, epoch);
  if (execution_ref === null) return;
  writeOwnLotFact({
    fact_id: randomUUID(),
    origin_broker_id: BROKER_ID,
    project_key: projectKey,
    lot_id: lotId,
    execution_ref,
    parents: ownChainHeads(projectKey, lotId, execution_ref),
    ...end,
  });
}

/** The caller holds the transaction. */
function closeLotExecution(projectKey: string, lotId: string, epoch: number): void {
  db.run("UPDATE roadmap_lot_executions SET state = 'closed' WHERE project_key = ? AND lot_id = ? AND epoch = ?", [
    projectKey,
    lotId,
    epoch,
  ]);
  recordLotEnd(projectKey, lotId, epoch, { kind: "close", payload: {} });
  if (LOT_OFFLINE_REPLICA) restartUpstreamPull(`the execution of lot ${lotId} closed`);
}

/** Persists the interruption of a running execution whose holder is gone, and returns the row as it now stands. */
function settleLotExecution(execution: LotExecution): LotExecution {
  if (execution.state !== "running") return execution;
  const reason = lotExecutionInterruption(lotExecutionPresence(execution), Date.now(), LOT_EXECUTION_TTL_SEC * 1000);
  if (reason === null) return execution;
  const at = new Date().toISOString();
  db.transaction(() => {
    db.run(
      `UPDATE roadmap_lot_executions SET state = 'interrupted', interrupted_at = ?, interrupted_reason = ?
        WHERE project_key = ? AND lot_id = ? AND epoch = ? AND state = 'running'`,
      [at, reason, execution.project_key, execution.lot_id, execution.epoch]
    );
    recordLotEnd(execution.project_key, execution.lot_id, execution.epoch, { kind: "interrupt", payload: { reason } });
  })();
  log.warn(`lot execution interrupted (${reason})`, {
    project_key: execution.project_key,
    lot_id: execution.lot_id,
    epoch: execution.epoch,
    controller: execution.controller_peer_id,
  });
  return { ...execution, state: "interrupted", interrupted_at: at, interrupted_reason: reason };
}

function sweepLotExecutions(): void {
  const running = db
    .query("SELECT * FROM roadmap_lot_executions WHERE state = 'running'")
    .all() as LotExecution[];
  for (const execution of running) settleLotExecution(execution);
}
// Once at startup too: a heartbeat arriving before the first tick would revive a holder that had expired.
sweepLotExecutions();
guardedInterval("sweepLotExecutions", sweepLotExecutions, LOCK_SWEEP_SEC * 1000);

/** A lot nothing works on any more: closed, with no execution left open and no open conflict naming it. */
const IDLE_CLOSED_LOT = `closed_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM roadmap_lot_executions e
   WHERE e.project_key = roadmap_lots.project_key AND e.lot_id = roadmap_lots.id AND e.state <> 'closed')
  AND NOT EXISTS (
  SELECT 1 FROM roadmap_sync_conflict_lots l JOIN roadmap_sync_conflicts c ON c.conflict_id = l.conflict_id
   WHERE l.project_key = roadmap_lots.project_key AND l.lot_id = roadmap_lots.id AND ${OPEN_CONFLICT})`;

/**
 * Drops each closed lot past its retention, cards first: a card naming a lot
 * that is gone could be neither queued nor claimed. A replica drops none: a lot
 * it dropped alone would come back with the next pull while the upstream keeps
 * it. A lot that cannot be dropped is logged and kept.
 */
function sweepClosedLots(nowMs: number = Date.now()): { purged: number; failures: number } {
  const swept = { purged: 0, failures: 0 };
  if (BROKER_MODE === "replica") return swept;
  const closed = db
    .query(
      `SELECT project_key, id, closed_at,
          (SELECT s.kept_at FROM roadmap_lot_sync_state s
            WHERE s.project_key = roadmap_lots.project_key AND s.lot_id = roadmap_lots.id) AS kept_at
         FROM roadmap_lots WHERE ${IDLE_CLOSED_LOT}`
    )
    .all() as (Pick<RoadmapLot, "project_key" | "id" | "closed_at"> & { kept_at: string | null })[];
  // Keeping a lot starts its retention again, so it expires once both dates have.
  const expired = closed.filter(
    (lot) =>
      closedLotExpired(lot.closed_at, nowMs, CLOSED_LOT_TTL_DAYS) &&
      (lot.kept_at === null || closedLotExpired(lot.kept_at, nowMs, CLOSED_LOT_TTL_DAYS))
  );
  const drop = db.transaction((projectKey: string, lotId: string): void => {
    // updated_at stays: leaving an expired lot says nothing new about a card.
    db.run("UPDATE roadmap_items SET lot_id = NULL, queue = NULL WHERE project_key = ? AND lot_id = ?", [
      projectKey,
      lotId,
    ]);
    const gone = db.run(`DELETE FROM roadmap_lots WHERE project_key = ? AND id = ? AND ${IDLE_CLOSED_LOT}`, [
      projectKey,
      lotId,
    ]);
    // Throwing rolls the cards back into a lot that is no longer to be dropped.
    if (gone.changes === 0) throw new Error("the lot is no longer closed and idle");
  });
  for (const lot of expired) {
    const named = { project_key: lot.project_key, lot_id: lot.id };
    try {
      drop(lot.project_key, lot.id);
      swept.purged += 1;
      log.info(`purged a closed lot (>${CLOSED_LOT_TTL_DAYS}d)`, named);
    } catch (e) {
      swept.failures += 1;
      log.error("a closed lot could not be purged, it is kept", { ...named, error: String(e) });
    }
  }
  return swept;
}
try {
  sweepClosedLots();
} catch (e) {
  // Retention never stops the broker; the interval tries again.
  log.error("the closed lot sweep failed at startup", { error: String(e) });
}
guardedInterval("sweepClosedLots", sweepClosedLots, PURGE_INTERVAL_SEC * 1000);

/**
 * Who is writing, as a lot execution judges it. An agent is read from the
 * binding of its own proven token, never from the body. `claimed` is the run
 * and group a claim names: they count only under an operator signature, which
 * covers them.
 */
function lotExecutionSubject(
  author: RoadmapAuthor,
  claimed: { run_ref?: unknown; group_id?: unknown } = {}
): LotExecutionSubject {
  if (author.operator_id !== undefined) {
    const window =
      typeof claimed.run_ref === "string" && typeof claimed.group_id === "string"
        ? { run_ref: claimed.run_ref.toLowerCase(), group_id: claimed.group_id }
        : null;
    return { kind: "operator", operator_id: author.operator_id, window };
  }
  if (!author.instance_token) return { kind: "unproven" };
  const instanceRef = deriveInstanceRef(author.instance_token);
  const binding = bindingByRef(instanceRef);
  if (
    !binding ||
    binding.group_id !== author.group_id ||
    isAuthError(resolveTrustedOperator(binding.operator_id)) ||
    !hasLiveRunCredential(binding.operator_id, binding.run_ref, binding.group_id)
  ) {
    return { kind: "unproven" };
  }
  return {
    kind: "instance",
    operator_id: binding.operator_id,
    group_id: binding.group_id,
    run_ref: binding.run_ref,
    project_key: binding.project_key,
    instance_ref: instanceRef,
  };
}

type ProvenRunWindow = LotRunWindow & { operator_id: string; project_key: string };

/**
 * The window a run-credential proof over `body` speaks for, read from the stored
 * token: a run_ref or group_id the body declares decides nothing, and the project
 * it asks about must be the token's. It keeps windows apart against mistakes, not
 * against a holder of the operator key, who can have another credential minted.
 */
function proveRunWindow(
  body: { auth?: ApprovalAuthProof } & Record<string, unknown>,
  gate: InboxGate
): ProvenRunWindow | LotRouteRefusal {
  const identity = approvalAuth.authenticateInbox(body, "inbox-window-proof", gate);
  if (isAuthError(identity)) return { ...identity, code: "lot_execution_unproven" };
  // The operation table opens this gate to a run credential alone, which carries its run and project.
  const { run_ref, group_id } = identity.inbox!;
  const project_key = identity.project_key!;
  if (project_key !== body.project_key) {
    return { error: "this run credential was minted for another project", status: 403, code: "lot_execution_unproven" };
  }
  return { operator_id: identity.operator_id, project_key, run_ref, group_id };
}

/** The lot's execution that is not closed, with an interruption already due recorded. */
function openLotExecution(projectKey: string, lotId: string): LotExecution | null {
  const open = db
    .query("SELECT * FROM roadmap_lot_executions WHERE project_key = ? AND lot_id = ? AND state <> 'closed'")
    .get(projectKey, lotId) as LotExecution | null;
  return open ? settleLotExecution(open) : null;
}

/** Judges one act against the lot's execution that is not closed, and traces a refusal. */
function judgeNamedLot(
  projectKey: string,
  lotId: string,
  subject: LotExecutionSubject,
  act: LotExecutionAct,
  route: string,
  target: string
): { execution: LotExecution | null } | { error: string; status: number; code: LotExecutionRefusal } {
  const execution = openLotExecution(projectKey, lotId);
  const participants = execution
    ? (db
        .query("SELECT instance_ref FROM roadmap_lot_participants WHERE project_key = ? AND lot_id = ? AND epoch = ?")
        .all(projectKey, lotId, execution.epoch) as { instance_ref: string }[])
    : [];
  const verdict = judgeLotExecution({
    project_key: projectKey,
    execution,
    subject,
    act,
    participants: new Set(participants.map((p) => p.instance_ref)),
    replica: BROKER_MODE === "replica" && !LOT_OFFLINE_REPLICA,
  });
  if (verdict.ok) return { execution };
  const lot = db
    .query("SELECT name FROM roadmap_lots WHERE project_key = ? AND id = ?")
    .get(projectKey, lotId) as { name: string } | null;
  log.warn(`${route}: refused a ${act.kind} on ${target} (${verdict.code})`, { lot_id: lotId, writer: subject.kind });
  return {
    error: formatLotExecutionRefusal(verdict.code, lot?.name ?? lotId, execution?.controller_peer_id ?? null),
    status: lotExecutionRefusalStatus(verdict.code),
    code: verdict.code,
  };
}

/** A writer no door of its route can identify: an upstream relay, an import, a lot move. */
const UNPROVEN_WRITER: LotExecutionSubject = { kind: "unproven" };

/**
 * The one door a card write passes before it touches a card of a named lot:
 * the lot is resolved from the card, then the writer is judged against its
 * execution. Null lets the write through. Synchronous, so the caller's write
 * follows with nothing in between.
 */
function beginOrContinueExecution(
  card: { id: string; project_key: string; lot_id?: string | null },
  subject: LotExecutionSubject,
  act: "claim" | "change" | "restructure",
  route: string
): { error: string; status: number; code: LotExecutionRefusal } | null {
  const lotId = card.lot_id;
  if (typeof lotId !== "string" || !isNamedRoadmapLot(lotId)) return null;
  const judged = judgeNamedLot(card.project_key, lotId, subject, { kind: act }, route, `card ${card.id}`);
  return "error" in judged ? judged : null;
}

// --- Prepared statements ---

const insertPeer = db.prepare(`
  INSERT INTO peers (
    instance_token, peer_id, group_id, pid, cwd, git_root, tty, summary,
    registered_at, last_seen, last_activity_at, host, client_pid, project_key, claude_cli_pid, role, status
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
`);

const updateLastSeen = db.prepare(
  `UPDATE peers SET last_seen = ? WHERE instance_token = ?`
);

const updateSummary = db.prepare(
  `UPDATE peers SET summary = ? WHERE instance_token = ?`
);

const updateLastActivity = db.prepare(
  `UPDATE peers SET last_activity_at = ? WHERE instance_token = ?`
);

const recordPidGeneration = db.prepare(`UPDATE peers SET pid_generation = ? WHERE instance_token = ?`);

// role is included in this SET list deliberately: it is a property of the
// launch, not persisted state, so the transport value overwrites on every
// register.
// An empty or absent transport value is a declaratively empty role and clears
// whatever role is stored, rather than leaving it untouched.
const updateActiveOnRegister = db.prepare(`
  UPDATE peers
  SET status = 'active',
      pid_generation = CASE WHEN pid = ? THEN pid_generation ELSE NULL END,
      pid = ?,
      cwd = ?,
      git_root = ?,
      tty = ?,
      summary = ?,
      last_seen = ?,
      last_activity_at = ?,
      host = ?,
      client_pid = ?,
      project_key = ?,
      claude_cli_pid = ?,
      role = ?
  WHERE instance_token = ?
`);

const insertMessage = db.prepare(`
  INSERT INTO messages (from_token, to_token, group_id, text, sent_at, delivered)
  VALUES (?, ?, ?, ?, ?, 0)
`);

const insertTaskMessage = db.prepare(`
  INSERT INTO messages (from_token, to_token, group_id, text, sent_at, delivered, task_id)
  VALUES (?, ?, ?, ?, ?, 0, ?)
`);

// Stamped by the broker's own producers and by nothing else: no request field
// reaches this statement, and a legacy NULL row is not a system row.
const insertSystemMessage = db.prepare(`
  INSERT INTO messages (from_token, to_token, group_id, text, sent_at, delivered, source_kind, provenance_version)
  VALUES (?, ?, ?, ?, ?, 0, 'system', 1)
`);

interface MessageProvenance extends InboxInstanceBinding {
  author_instance_ref: string;
  author_peer_id_snapshot: string;
}

const insertAgentMessage = db.prepare(`
  INSERT INTO messages (from_token, to_token, group_id, text, sent_at, delivered,
    inbox_operator_id, inbox_run_ref, inbox_group_id, inbox_project_key,
    author_instance_ref, author_peer_id_snapshot, source_kind, provenance_version)
  VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'agent', 1)
`);

const setMessageContext = db.prepare(
  `UPDATE messages SET from_context_pct = ?, from_context_observed_at = ? WHERE id = ?`
);

const MESSAGE_ENTRY_EXCERPT_MAX = 280;

const insertMessageEntry = db.prepare(`
  INSERT INTO inbox_message_entries (entry_id, operator_id, run_ref, group_id, project_key,
    message_id, sent_at, author_instance_ref, author_peer_id_snapshot, reply_token, excerpt, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

// Ordered by sent_at then id, not id alone: sent_at stays the primary sort key
// so intended chronological order is preserved, while id only breaks a genuine
// sent_at tie -- two sends can land in the same millisecond.
const selectUndelivered = db.prepare(
  `SELECT * FROM messages WHERE to_token = ? AND delivered = 0 ORDER BY sent_at ASC, id ASC`
);

// Capped variant used only to avoid replaying the whole backlog on every
// reconnect; the uncapped query stays in use elsewhere so an explicit full
// check still returns everything.
// Unlike the uncapped query, this one filters group_id -- the uncapped query's
// own callers already refuse a sentinel-shaped token by shape before it runs,
// so it doesn't need the same filter.
const selectUndeliveredCapped = db.prepare(
  `SELECT * FROM (
     SELECT * FROM messages
     WHERE to_token = ? AND group_id = ? AND delivered = 0
       AND sent_at > datetime('now', ?)
     ORDER BY sent_at DESC, id DESC
     LIMIT ?
   ) ORDER BY sent_at ASC, id ASC`
);

const markDelivered = db.prepare(`UPDATE messages SET delivered = 1 WHERE id = ?`);

// --- Courrier lot 1A/1C: operator_inbox_sessions cursor + purge statements ---
// (design doc desktop/docs/design-courrier-lot1.md section 6.1, cards
// 54b1c71a and 1e81ee7b broker half)

// A brand-new session_id seeds its cursor at the box's CURRENT MAX(id), not 0
// -- the design doc's explicit "starts empty" rule (section 6.1): a message
// sent while no Deck is attached is never retroactively shown to a session
// that mints later. Re-registering an EXISTING session_id only refreshes
// last_seen_at (keeps it alive for the purge GC below) and must NOT reset
// last_id back to MAX(id), or every poll would silently re-seed the cursor
// and the drain would never advance past "empty".
const upsertOperatorInboxSession = db.prepare(`
  INSERT INTO operator_inbox_sessions (session_id, group_id, last_id, started_at, last_seen_at)
  VALUES (
    ?, ?,
    COALESCE((SELECT MAX(id) FROM messages WHERE to_token = ? AND group_id = ? AND source_kind IS NOT 'agent'), 0),
    ?, ?
  )
  ON CONFLICT (session_id, group_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
`);

const selectOperatorInboxSession = db.prepare(
  `SELECT session_id, group_id, last_id FROM operator_inbox_sessions WHERE session_id = ? AND group_id = ?`
);

const selectOperatorInboxByCursor = db.prepare(
  `SELECT m.id, m.text, m.sent_at, COALESCE(p.peer_id, '<gone>') AS from_peer_id
   FROM messages m LEFT JOIN peers p ON p.instance_token = m.from_token
   WHERE m.to_token = ? AND m.group_id = ? AND m.id > ? AND m.source_kind IS NOT 'agent'
   ORDER BY m.id`
);

// `AND group_id = ?` is load-bearing (card 1e81ee7b BLOCKER 1): without it,
// a caller who only holds group A's secret can advance group B's session
// cursor by NAMING its session_id, permanently and silently hiding B's
// unread mail from its own Deck (messages.id is a GLOBAL autoincrement, so
// jumping to group A's MAX(id) jumps past B's pending ids too).
const advanceOperatorInboxCursor = db.prepare(
  `UPDATE operator_inbox_sessions SET last_id = ? WHERE session_id = ? AND group_id = ?`
);

// GC of dead sessions. Must run BEFORE computing MIN(last_id) for a 'session'
// scope purge: a session that stopped polling would otherwise pin the deletion
// floor forever, since a dead session's last_id never advances again.
// `group_id = ?` is load-bearing (card 1e81ee7b BLOCKER 2): without it this
// reaps every group's sessions, and it is reachable by an UNAUTHENTICATED
// caller naming a never-registered group (checkGroupSecret accepts an
// unknown group by construction, TOFU) -- see groupExists() and its two
// call sites, which are the actual gate against that.
const gcDeadOperatorInboxSessions = db.prepare(
  `DELETE FROM operator_inbox_sessions WHERE group_id = ? AND julianday(last_seen_at) < julianday('now', ?)`
);

const minLiveOperatorInboxCursor = db.prepare(
  `SELECT MIN(last_id) AS floor FROM operator_inbox_sessions WHERE group_id = ?`
);

// `WHERE session_id = ? AND group_id = ?` (card 1e81ee7b BLOCKER 1, same
// reasoning as advanceOperatorInboxCursor above): this is the purge route's
// own cursor-bump, the second of the two places the cross-group hijack was
// reachable from.
const bumpOperatorInboxCursorToMax = db.prepare(
  `UPDATE operator_inbox_sessions
     SET last_id = COALESCE((SELECT MAX(id) FROM messages WHERE to_token = ? AND group_id = ? AND source_kind IS NOT 'agent'), last_id)
   WHERE session_id = ? AND group_id = ?`
);

// The legacy purge never reaches an entry stamped by an agent of a run:
// 'IS NOT' keeps NULL (legacy) and 'system' rows in its reach, nothing else.
const purgeOperatorInboxUpToId = db.prepare(
  `DELETE FROM messages WHERE to_token = ? AND group_id = ? AND id <= ? AND source_kind IS NOT 'agent'`
);

const purgeOperatorInboxByIds = (ids: number[]) =>
  db.prepare(
    `DELETE FROM messages WHERE to_token = ? AND group_id = ? AND source_kind IS NOT 'agent' AND id IN (${ids.map(() => "?").join(",")})`
  );

// --- Run-scoped cursors and reads: the domain of ONE run, plus the group's
// broker notifications. A run's cursor starts at zero because its domain is new
// and isolated: seeding it at the box's current MAX(id) would lose an entry
// deposited before the Deck's first poll.

const upsertRunInboxSession = db.prepare(`
  INSERT INTO operator_inbox_run_sessions (session_id, operator_id, run_ref, group_id, last_id, started_at, last_seen_at)
  VALUES (?, ?, ?, ?, 0, ?, ?)
  ON CONFLICT (session_id, operator_id, run_ref, group_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
`);

const selectRunInboxSession = db.prepare(
  `SELECT last_id FROM operator_inbox_run_sessions
    WHERE session_id = ? AND operator_id = ? AND run_ref = ? AND group_id = ?`
);

const selectRunInboxByCursor = db.prepare(
  `SELECT m.id, m.text, m.sent_at, m.source_kind, m.author_instance_ref,
          COALESCE(m.author_peer_id_snapshot, p.peer_id, '<gone>') AS from_peer_id
   FROM messages m LEFT JOIN peers p ON p.instance_token = m.from_token
   WHERE m.to_token = ? AND m.group_id = ? AND m.id > ?
     AND ((m.inbox_operator_id = ? AND m.inbox_run_ref = ?) OR m.source_kind = 'system')
   ORDER BY m.id`
);

const selectRunEntryStates = db.prepare(
  `SELECT * FROM inbox_message_entries
    WHERE operator_id = ? AND run_ref = ? AND group_id = ?
    ORDER BY message_id DESC LIMIT 500`
);

const advanceRunInboxCursor = db.prepare(
  `UPDATE operator_inbox_run_sessions SET last_id = ?
    WHERE session_id = ? AND operator_id = ? AND run_ref = ? AND group_id = ?`
);

const gcDeadRunInboxSessions = db.prepare(
  `DELETE FROM operator_inbox_run_sessions
    WHERE operator_id = ? AND run_ref = ? AND group_id = ? AND julianday(last_seen_at) < julianday('now', ?)`
);

const minLiveRunInboxCursor = db.prepare(
  `SELECT MIN(last_id) AS floor FROM operator_inbox_run_sessions
    WHERE operator_id = ? AND run_ref = ? AND group_id = ?`
);

const bumpRunInboxCursorToMax = db.prepare(
  `UPDATE operator_inbox_run_sessions
      SET last_id = COALESCE((
        SELECT MAX(id) FROM messages
         WHERE to_token = ? AND group_id = ?
           AND ((inbox_operator_id = ? AND inbox_run_ref = ?) OR source_kind = 'system')
      ), last_id)
    WHERE session_id = ? AND operator_id = ? AND run_ref = ? AND group_id = ?`
);

// The floor deletes the run's OWN agent entries only: a broker notification is
// shared by every Deck of the group and is removed by an explicit id.
const purgeRunInboxUpToId = db.prepare(
  `DELETE FROM messages
    WHERE to_token = ? AND group_id = ? AND id <= ?
      AND inbox_operator_id = ? AND inbox_run_ref = ? AND source_kind = 'agent'`
);

const purgeRunInboxByIds = (ids: number[]) =>
  db.prepare(
    `DELETE FROM messages
      WHERE to_token = ? AND group_id = ?
        AND ((inbox_operator_id = ? AND inbox_run_ref = ?) OR source_kind = 'system')
        AND id IN (${ids.map(() => "?").join(",")})`
  );

// Heuristic ack: a peer sending a message in a group has necessarily processed
// everything addressed to it in that group before sent_at, so those get
// promoted to delivered=1, avoiding a flush avalanche on the next reconnect.
// Ordered by row id, not sent_at -- sent_at is millisecond-resolution and two
// sends can tie or invert, so a strict sent_at cutoff can miss a message
// actually inserted earlier.
// This is a deliberate asymmetry from the recency queries' sent_at-first order,
// not an inconsistency: this needs a tie-free cutoff, those need a
// business-meaningful recency window.
// Never applied to a relayed or mirrored sender: "X answered, so X has read
// what awaited it" holds for a client reading its own broker, not for a peer
// whose messages still wait to be pulled by its replica, or for a mirror whose
// queued messages have not left this broker yet.
const ackPriorMessagesForSender = db.prepare(
  `UPDATE messages
     SET delivered = 1
   WHERE to_token = ?
     AND group_id = ?
     AND delivered = 0
     AND id < ?
     AND NOT EXISTS (
       SELECT 1 FROM peers
        WHERE peers.instance_token = messages.to_token
          AND (peers.relay_id IS NOT NULL OR peers.via IS NOT NULL)
     )`
);

function recordMessage(
  fromToken: string,
  toToken: string,
  groupId: string,
  text: string,
  sentAt: string,
  taskId: string | null = null,
  provenance: MessageProvenance | null = null,
  context: MessageContextSnapshot | null
): number {
  const result =
    provenance !== null
      ? insertAgentMessage.run(
          fromToken,
          toToken,
          groupId,
          text,
          sentAt,
          provenance.operator_id,
          provenance.run_ref,
          provenance.group_id,
          provenance.project_key,
          provenance.author_instance_ref,
          provenance.author_peer_id_snapshot
        )
      : taskId === null
        ? insertMessage.run(fromToken, toToken, groupId, text, sentAt)
        : insertTaskMessage.run(fromToken, toToken, groupId, text, sentAt, taskId);
  const messageId = Number(result.lastInsertRowid);
  if (context !== null) setMessageContext.run(context.contextPct, context.observedAt, messageId);
  if (provenance !== null) {
    insertMessageEntry.run(
      `m_${randomUUID()}`,
      provenance.operator_id,
      provenance.run_ref,
      provenance.group_id,
      provenance.project_key,
      messageId,
      sentAt,
      provenance.author_instance_ref,
      provenance.author_peer_id_snapshot,
      fromToken,
      Array.from(text).slice(0, MESSAGE_ENTRY_EXCERPT_MAX).join(""),
      sentAt
    );
  }
  updateLastActivity.run(sentAt, fromToken);
  updateLastActivity.run(sentAt, toToken);
  ackPriorMessagesForSender.run(fromToken, groupId, messageId);
  return messageId;
}

// Message insert + activity refresh + heuristic ack land atomically: an abrupt
// broker death mid-sequence must not leave a message without its bookkeeping.
const recordMessageTx = db.transaction(recordMessage);

const purgeOldUndeliveredStmt = db.prepare(
  `DELETE FROM messages
   WHERE delivered = 0
     AND sent_at < datetime('now', ?)`
);

// A pulled message keeps its row after delivery so its federation_id keeps
// deduplicating a re-pull; past the TTL the upstream has purged its own copy
// and nothing can present the id again.
const purgeDeliveredFederatedStmt = db.prepare(
  `DELETE FROM messages
   WHERE federation_id IS NOT NULL
     AND delivered = 1
     AND sent_at < datetime('now', ?)`
);

const upsertPeerSession = db.prepare(`
  INSERT INTO peer_sessions (session_key, instance_token, group_id, host, cwd, last_active_at, cc_session_id, desk_session_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (session_key) DO UPDATE SET
    instance_token = excluded.instance_token,
    last_active_at = excluded.last_active_at,
    cc_session_id = excluded.cc_session_id,
    desk_session_hash = excluded.desk_session_hash
`);

function deskSessionHash(deskSession: unknown): string {
  const token = typeof deskSession === "string" ? deskSession.trim() : "";
  return token ? createHash("sha256").update(token).digest("hex") : "";
}

// --- TTL purge of undelivered messages ---

// Opened graph drafts are kept for reference then swept; retention is
// operator-tunable (CLAUDE_PEERS_GRAPH_DRAFT_TTL_DAYS, default 30). Pending
// drafts are NEVER purged: they wait for the operator, however long.
const GRAPH_DRAFT_TTL_DAYS = envDuration("CLAUDE_PEERS_GRAPH_DRAFT_TTL_DAYS", {
  min: 1,
  max: 3650,
  fallback: 30,
  belowMin: "fallback",
});
const purgeOpenedDraftsStmt = db.prepare(
  `DELETE FROM graph_drafts
   WHERE status = 'opened'
     AND opened_at < datetime('now', ?)`
);

function purgeOldMessages(): { messages: number; federated: number; drafts: number } {
  const cutoff = `-${MESSAGE_TTL_DAYS} days`;
  const result = purgeOldUndeliveredStmt.run(cutoff);
  if (result.changes > 0) {
    log.info(
      `purged ${result.changes} stale undelivered messages (>${MESSAGE_TTL_DAYS}d)`
    );
  }
  const federated = purgeDeliveredFederatedStmt.run(cutoff);
  if (federated.changes > 0) {
    log.info(`purged ${federated.changes} delivered federated messages (>${MESSAGE_TTL_DAYS}d)`);
  }
  const drafts = purgeOpenedDraftsStmt.run(`-${GRAPH_DRAFT_TTL_DAYS} days`);
  return { messages: result.changes, federated: federated.changes, drafts: drafts.changes };
}
purgeOldMessages();
guardedInterval("purgeOldMessages", purgeOldMessages, PURGE_INTERVAL_SEC * 1000);

// --- /register: TOFU + resume ---

// Card a2f61172: the ONE normalization point for `role` (trim -> lowercase ->
// validate). Empty/absent/malformed all collapse to NULL, never ''. /register
// must never fail because of a malformed role -- reject-to-null + log.warn
// instead of an error response, so a typo in CLAUDE_PEERS_ROLE can never kill
// a session's registration.
function normalizeRole(raw: unknown): string | null {
  // Card a2f61172 review fix: the router casts the parsed JSON body with a
  // bare `as RegisterRequest` (no runtime shape validation), so a hostile or
  // buggy HTTP client can send role: null / 42 / {} straight through. Without
  // this guard raw.trim() throws and /register 500s -- exactly the failure
  // mode this function's own comment above promises never happens.
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return null;
  if (!ROLE_REGEX.test(trimmed)) {
    log.warn(`register: rejected malformed role (falling back to null)`, {
      role: trimmed.slice(0, 64),
    });
    return null;
  }
  return trimmed;
}

// register must never fail on a malformed project_key -- a session still needs
// to come up -- so an invalid value collapses to null (not stored) with a warn
// trace, like a malformed role does.
// Trade-off: a peer stored with project_key=null owns zero roadmap locks
// (compared via IS, NULL matches nothing), so its locks get swept as owner-gone
// even while it keeps heartbeating.
function normalizeIncomingProjectKey(
  raw: unknown,
  context: { host: string; client_pid: number }
): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const result = validateProjectKey(raw);
  if (!result.ok) {
    log.warn(`register: rejected invalid project_key, storing null instead`, {
      reason: result.reason,
      length: raw.length,
      host: context.host,
      client_pid: context.client_pid,
    });
    return null;
  }
  return raw;
}

const insertInstanceBinding = db.prepare(
  `INSERT INTO inbox_instance_bindings (author_instance_ref, operator_id, run_ref, group_id, project_key, bound_at)
   VALUES (?, ?, ?, ?, ?, ?)`
);

function sameRunScope(a: InboxInstanceBinding, b: InboxInstanceBinding): boolean {
  return (
    a.operator_id === b.operator_id &&
    a.run_ref === b.run_ref &&
    a.group_id === b.group_id &&
    a.project_key === b.project_key
  );
}

/** A peer that is registered and genuinely running: same pid probe as the resume path, without mutating the row. */
function peerIsLive(instanceToken: string): boolean {
  const row = db
    .query("SELECT status, pid, host FROM peers WHERE instance_token = ?")
    .get(instanceToken) as { status: string; pid: number; host: string } | null;
  if (!row || row.status !== "active") return false;
  if (row.host !== BROKER_HOST) return true;
  return pidExists(row.pid);
}

/**
 * Judges the optional Inbox attestation of a /register body. No proof means a
 * bare client and no scope. A proof means the whole body was signed by the run
 * credential: any failure is a refusal, and the run must cover the group being
 * joined. The project the instance is bound to is the credential's, not the
 * peer's declared project_key, which a tile in another repository may differ on.
 */
function admitRegisterAttestation(
  body: RegisterRequest
): { scope: InboxInstanceBinding | null } | { error: string; status: number } {
  if (body.auth === undefined) {
    if (body.inbox_operation !== undefined) {
      return { error: "an inbox attestation needs an auth proof", status: 400 };
    }
    return { scope: null };
  }
  if (body.inbox_operation !== "register") return { error: "inbox_operation must be 'register'", status: 400 };
  const identity = approvalAuth.authenticateInbox(
    body as unknown as { auth?: ApprovalAuthProof } & Record<string, unknown>,
    "inbox-register",
    INBOX_GATES.register
  );
  if (isAuthError(identity)) return identity;
  if (identity.purpose !== "run" || !identity.inbox) {
    return { error: "a run credential is required to register", status: 403 };
  }
  if (identity.inbox.group_id !== body.group_id) {
    return { error: "run credential does not cover this group", status: 403 };
  }
  return {
    scope: {
      operator_id: identity.operator_id,
      run_ref: identity.inbox.run_ref,
      group_id: identity.inbox.group_id,
      project_key: identity.project_key ?? "",
    },
  };
}

const RESUME_FIELD_MAX_CHARS = 256;

/** A resume field of the wrong type is a refusal, never ignored: an ignored one would register a fresh identity. */
function resumeFieldRefusal(body: RegisterRequest): { error: string; status: number } | null {
  for (const field of ["resume_instance_token", "pid_generation"] as const) {
    const value: unknown = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length === 0 || value.length > RESUME_FIELD_MAX_CHARS) {
      return { error: `${field} must be a non-empty string of at most ${RESUME_FIELD_MAX_CHARS} characters`, status: 400 };
    }
  }
  return null;
}

/** Whether the row still holds its session key against another registrant: pid-based on this host, status-based elsewhere. */
function rowHoldsSessionKey(instanceToken: string): boolean {
  const row = db.query("SELECT status, pid, host FROM peers WHERE instance_token = ?").get(instanceToken) as
    | { status: string; pid: number; host: string }
    | null;
  if (!row) return false;
  return row.host === BROKER_HOST ? pidExists(row.pid) : row.status === "active";
}

function handleRegister(body: RegisterRequest): RegisterResponse | { error: string; status: number } {
  const fieldRefusal = resumeFieldRefusal(body);
  if (fieldRefusal) return fieldRefusal;
  const groupId = body.group_id;
  const secretHash = body.group_secret_hash;
  const now = new Date().toISOString();
  const normalizedRole = normalizeRole(body.role);
  const projectKey = normalizeIncomingProjectKey(body.project_key, {
    host: body.host,
    client_pid: body.client_pid,
  });

  // 0) Inbox attestation, judged BEFORE the group is pinned: a refused attested
  // register must not leave a group behind. An auth that is present and invalid
  // is a refusal, never a fallback to the bare behaviour.
  const attested = admitRegisterAttestation(body);
  if ("error" in attested) return attested;
  const runScope = attested.scope;

  // 1) Group authentication / TOFU. /register is the one caller that also
  // PINS the secret on first sight, so it keeps its own existing/insert
  // branch (card 37a2b8c7 volet 4) but shares the single exemption predicate.
  if (!isTofuExemptGroup(groupId)) {
    const existing = db.query(
      "SELECT secret_hash FROM groups WHERE group_id = ?"
    ).get(groupId) as { secret_hash: string | null } | null;

    if (existing) {
      if (!safeEqual(existing.secret_hash, secretHash)) {
        return { error: "group_secret_hash mismatch (TOFU rejected)", status: 401 };
      }
    } else {
      db.run(
        "INSERT INTO groups (group_id, secret_hash, name, created_at) VALUES (?, ?, NULL, ?)",
        [groupId, secretHash, now]
      );
    }
  }
  // For 'default', secret_hash is ignored.

  // 2) Resume lookup keyed on (host, cwd, group_id, desk_session).
  // Card 3d121a74 lot L3-a: the tile token widens the key so N agents sharing
  // one directory each own a row. Absent (non-Deck CLI), the key delegates to
  // the legacy triplet, so an existing legacy row still resurrects.
  const ccSessionId = (body.cc_session_id ?? "").trim();
  const sk = sessionKey(body.host, body.cwd, groupId, body.desk_session);
  let session = db.query(
    "SELECT instance_token FROM peer_sessions WHERE session_key = ?"
  ).get(sk) as { instance_token: string } | null;
  // True when the candidate holds THIS session key. A candidate found through
  // cc_session_id sits under another key, so this key is free to associate.
  const keyIsOccupied = session !== null;

  // Resume by the presented token. The row is found by the token, never by the
  // session key, so two peers sharing host, cwd and group each get their own
  // back. A refused resume falls through to the ordinary path below.
  const refuseResume = (reason: string): null => {
    // A relaunched Deck tile presents the pid of its dead predecessor: the ordinary flow.
    const line = `register: resume by token refused (${reason})`;
    if (reason === "pid") log.info(line, { group_id: groupId });
    else log.warn(line, { group_id: groupId });
    return null;
  };
  const resumeByToken = (token: string): RegisterResponse | null => {
    if (isSentinelInstanceToken(token)) return refuseResume("sentinel");
    const row = db
      .query("SELECT peer_id, group_id, host, pid, pid_generation, relay_id, via FROM peers WHERE instance_token = ?")
      .get(token) as (ResumeCandidate & { peer_id: string }) | null;
    if (!row) return refuseResume("unknown_token");
    const refusal = resumeRefusal(
      row,
      { host: body.host, group_id: groupId, pid: body.pid, pid_generation: body.pid_generation ?? null },
      BROKER_HOST
    );
    if (refusal) return refuseResume(refusal);
    const binding = bindingOfToken(token);
    if (binding !== null) {
      if (runScope === null || !sameRunScope(binding, runScope)) return refuseResume("bound_unproven");
    } else if (runScope !== null) {
      return refuseResume("attested_over_unbound");
    }
    const keyHeldByOther =
      session !== null && session.instance_token !== token && rowHoldsSessionKey(session.instance_token);
    db.transaction(() => {
      updateActiveOnRegister.run(
        body.pid,
        body.pid,
        body.cwd,
        body.git_root,
        body.tty,
        body.summary,
        now,
        now,
        body.host,
        body.client_pid,
        projectKey,
        body.claude_cli_pid ?? null,
        normalizedRole,
        token
      );
      if (!keyHeldByOther) {
        upsertPeerSession.run(sk, token, groupId, body.host, body.cwd, now, ccSessionId, deskSessionHash(body.desk_session));
      }
    })();
    return { ...registerResponse(row.peer_id, token, normalizedRole), resumed: "token" };
  };
  if (typeof body.resume_instance_token === "string") {
    const resumed = resumeByToken(body.resume_instance_token);
    if (resumed) return resumed;
  }

  if (!session && ccSessionId) {
    // Secondary lookup only on a key miss, for the Restore gesture (a new tile
    // id, same CC session); the CC session id stays out of the primary key
    // since it rotates on /clear.
    // The empty-string check matters: cc_session_id defaults to '', so an
    // unguarded match would hand out any legacy row's token.
    // Scoped to (group_id, host, cwd) and fails closed when two rows match,
    // rather than picking one and misrouting a token.
    const candidates = db.query(
      `SELECT instance_token FROM peer_sessions
        WHERE group_id = ? AND host = ? AND cwd = ? AND cc_session_id = ?
        LIMIT 2`
    ).all(groupId, body.host, body.cwd, ccSessionId) as { instance_token: string }[];
    if (candidates.length === 1) {
      session = candidates[0] ?? null;
    } else if (candidates.length > 1) {
      log.warn(
        `cc_session_id ${ccSessionId.slice(0, 16)} matches ${candidates.length} session rows; refusing to pick one, minting a fresh peer`
      );
    }
  }

  // A new instance: one transaction for the peer, its binding to the run and,
  // when it takes over the session key, the association. Nothing is visible
  // unless every part landed, so a token never exists without its marker.
  const registerNewInstance = (opts: { associate: boolean }): RegisterResponse => {
    const token = randomUUID();
    const peerId = deriveDefaultId(body.host, body.cwd, groupId);
    db.transaction(() => {
      insertPeer.run(
        token,
        peerId,
        groupId,
        body.pid,
        body.cwd,
        body.git_root,
        body.tty,
        body.summary,
        now,
        now,
        now,
        body.host,
        body.client_pid,
        projectKey,
        body.claude_cli_pid ?? null,
        normalizedRole
      );
      if (runScope) {
        insertInstanceBinding.run(
          deriveInstanceRef(token),
          runScope.operator_id,
          runScope.run_ref,
          runScope.group_id,
          runScope.project_key,
          now
        );
      }
      if (opts.associate) {
        upsertPeerSession.run(sk, token, groupId, body.host, body.cwd, now, ccSessionId, deskSessionHash(body.desk_session));
      }
    })();
    return registerResponse(peerId, token, normalizedRole);
  };

  // A candidate that was ever bound to a run is a security identity, not an
  // index entry. Without the proof of its own token (signed, same run) it is not
  // resumed, not resurrected and its association is not rewritten: the caller
  // gets a new instance and nothing else moves. Judged before every branch
  // below, so no branch can forget it.
  if (session) {
    const candidateBinding = bindingOfToken(session.instance_token);
    if (candidateBinding !== null) {
      const proven =
        runScope !== null &&
        typeof body.resume_instance_token === "string" &&
        safeEqual(body.resume_instance_token, session.instance_token) &&
        sameRunScope(candidateBinding, runScope);
      if (!proven) {
        log.warn(`register: a bound session candidate was not proven, minting a new instance`, {
          group_id: groupId,
          attested: runScope !== null,
        });
        return registerNewInstance({ associate: !keyIsOccupied });
      }
    } else if (runScope !== null) {
      // An attested instance never converts an unattested row in place. It gets
      // a new bound identity, and takes the association only when no live legacy
      // process holds the key.
      return registerNewInstance({ associate: !keyIsOccupied || !peerIsLive(session.instance_token) });
    }
  }

  if (session) {
    const existingPeer = db.query(
      "SELECT instance_token, peer_id, status, pid, host, role FROM peers WHERE instance_token = ?"
    ).get(session.instance_token) as
      | { instance_token: string; peer_id: string; status: "active" | "dormant"; pid: number; host: string; role: string | null }
      | null;

    // If marked active but the local pid is dead, treat as dormant to shrink
    // the post-crash window before the next cleanup tick.
    // Only valid for same-host peers -- probing a different host's pid always
    // throws, and treating that as dead would let the resurrect path silently
    // steal the active peer's identity.
    if (existingPeer && existingPeer.status === "active" && existingPeer.host === BROKER_HOST) {
      if (!pidExists(existingPeer.pid)) {
        db.run(
          "UPDATE peers SET status = 'dormant' WHERE instance_token = ?",
          [existingPeer.instance_token]
        );
        peerTelemetryRegistry.forgetOwner(existingPeer.instance_token);
        existingPeer.status = "dormant";
      }
    }

    // A dormant row whose relay is still alive belongs to that relay: another
    // process of the same folder takes a new identity instead of its own.
    const heldByLiveRelay =
      existingPeer !== null &&
      existingPeer.status === "dormant" &&
      existingPeer.pid !== body.pid &&
      relayPidAlive(existingPeer, BROKER_HOST);

    if (existingPeer && existingPeer.status === "dormant" && !heldByLiveRelay) {
      // Resurrect dormant.
      // Card a2f61172 (operator-arbitrated design reversal): role is a
      // property of the LAUNCH, not persistent identity like peer_id/
      // instance_token -- the transport's normalizedRole wins unconditionally
      // here too, overwriting whatever was stored. No comparison, no refusal.
      updateActiveOnRegister.run(
        body.pid,
        body.pid,
        body.cwd,
        body.git_root,
        body.tty,
        body.summary,
        now,
        now,
        body.host,
        body.client_pid,
        projectKey,
        body.claude_cli_pid ?? null,
        normalizedRole,
        existingPeer.instance_token
      );
      upsertPeerSession.run(sk, existingPeer.instance_token, groupId, body.host, body.cwd, now, ccSessionId, deskSessionHash(body.desk_session));
      return registerResponse(existingPeer.peer_id, existingPeer.instance_token, normalizedRole);
    }

    if (existingPeer && (existingPeer.status === "active" || heldByLiveRelay)) {
      // Active collision: another process is already holding this session_key.
      // Mint a fresh peer with a derived id; do NOT touch peer_sessions
      // (the existing active row keeps the canonical session).
      log.warn(
        `session_key collision: existing ${existingPeer.status} peer ${existingPeer.peer_id} keeps the session, minting new peer`
      );
      if (runScope !== null) return registerNewInstance({ associate: false });
      const freshToken = randomUUID();
      const freshId = deriveDefaultId(body.host, body.cwd, groupId);
      // Card a2f61172: same rule as every other branch -- the transport's
      // normalizedRole applies.
      insertPeer.run(
        freshToken,
        freshId,
        groupId,
        body.pid,
        body.cwd,
        body.git_root,
        body.tty,
        body.summary,
        now,
        now,
        now,
        body.host,
        body.client_pid,
        projectKey,
        body.claude_cli_pid ?? null,
        normalizedRole
      );
      return registerResponse(freshId, freshToken, normalizedRole);
    }

    // peer row purged but the session_key remembered the token: reinsert reusing it.
    // Card a2f61172: same rule as every other branch -- the transport's
    // normalizedRole applies.
    const reusedId = deriveDefaultId(body.host, body.cwd, groupId);
    insertPeer.run(
      session.instance_token,
      reusedId,
      groupId,
      body.pid,
      body.cwd,
      body.git_root,
      body.tty,
      body.summary,
      now,
      now,
      now,
      body.host,
      body.client_pid,
      projectKey,
      body.claude_cli_pid ?? null,
      normalizedRole
    );
    upsertPeerSession.run(sk, session.instance_token, groupId, body.host, body.cwd, now, ccSessionId, deskSessionHash(body.desk_session));
    return registerResponse(reusedId, session.instance_token, normalizedRole);
  }

  // 3) Fresh registration.
  if (runScope !== null) return registerNewInstance({ associate: true });
  const newToken = randomUUID();
  const newPeerId = deriveDefaultId(body.host, body.cwd, groupId);
  insertPeer.run(
    newToken,
    newPeerId,
    groupId,
    body.pid,
    body.cwd,
    body.git_root,
    body.tty,
    body.summary,
    now,
    now,
    now,
    body.host,
    body.client_pid,
    projectKey,
    body.claude_cli_pid ?? null,
    normalizedRole
  );
  upsertPeerSession.run(sk, newToken, groupId, body.host, body.cwd, now, ccSessionId, deskSessionHash(body.desk_session));
  return registerResponse(newPeerId, newToken, normalizedRole);
}

// Card 37a2b8c7 review follow-up (MAJOR-2): the client-declared instance_token
// is treated as identity proof on 8 routes, not just the 3 volet-2 originally
// covered (send-message/poll-messages/peek-messages). A sentinel's row is REAL
// (seeded at boot, group_id 'default'), so these 5 handlers don't merely leak
// a read -- they let an attacker who guesses/knows the public "__operator__"
// or "__deck__" string mutate or DESTROY that row directly by declaring it as
// their own instance_token. Same guard, same shape predicate, at the same
// refuse-before-lookup point as the original 3.
function refuseSentinelInstanceToken(route: string, token: string): string | null {
  if (!isSentinelInstanceToken(token)) return null;
  log.warn(`${route}: refused a sentinel-shaped instance_token`, {
    instance_token: token.slice(0, 64),
  });
  return "instance_token cannot be a reserved sentinel identity";
}

function handleHeartbeat(body: HeartbeatRequest): { error: string } | void {
  const refused = refuseSentinelInstanceToken("heartbeat", body.instance_token);
  if (refused) return { error: refused };
  updateLastSeen.run(new Date().toISOString(), body.instance_token);
}

function handleSetSummary(body: SetSummaryRequest): { error: string } | void {
  const refused = refuseSentinelInstanceToken("set-summary", body.instance_token);
  if (refused) return { error: refused };
  updateSummary.run(body.summary, body.instance_token);
}

function handleDisconnect(body: DisconnectRequest): { error: string } | void {
  const refused = refuseSentinelInstanceToken("disconnect", body.instance_token);
  if (refused) return { error: refused };
  db.run(
    "UPDATE peers SET status = 'dormant', last_seen = ? WHERE instance_token = ?",
    [new Date().toISOString(), body.instance_token]
  );
}

function handleUnregister(body: UnregisterRequest): { error: string } | void {
  // Worst blast radius of the 5: unguarded, this DELETEs every undelivered
  // operator-inbox message across every group in one call, then the sentinel
  // row itself -- after which /send-message to 'operator' 404s on the FK
  // until the next boot reseeds it. Disclosure (volet 2) and destruction
  // (this route) are the same primitive, same prerequisite, two doors.
  const refused = refuseSentinelInstanceToken("unregister", body.instance_token);
  if (refused) return { error: refused };
  db.run("DELETE FROM messages WHERE from_token = ? OR to_token = ?", [body.instance_token, body.instance_token]);
  db.run("DELETE FROM peer_sessions WHERE instance_token = ?", [body.instance_token]);
  db.run("DELETE FROM peers WHERE instance_token = ?", [body.instance_token]);
}

function handleSetId(body: SetIdRequest): SetIdResponse | { error: string; status: number } {
  if (!PEER_ID_REGEX.test(body.new_peer_id)) {
    return {
      error: "invalid peer_id (must match ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$)",
      status: 400,
    };
  }
  // Reserved names are owned by the Deck system sender; refuse them so the
  // 'deck' sentinel stays unambiguous across every group.
  if (RESERVED_PEER_IDS.includes(body.new_peer_id)) {
    return { error: `peer_id '${body.new_peer_id}' is reserved`, status: 400 };
  }
  // The check above only guards the TARGET name. Without also refusing a
  // sentinel-shaped CALLER instance_token, a request could rename the
  // '__operator__'/'__deck__' row itself to any non-reserved peer_id.
  const refused = refuseSentinelInstanceToken("set-id", body.instance_token);
  if (refused) return { error: refused, status: 403 };
  const me = db.query(
    "SELECT peer_id, group_id FROM peers WHERE instance_token = ?"
  ).get(body.instance_token) as { peer_id: string; group_id: string } | null;
  if (!me) return { error: "instance_token not found", status: 404 };

  if (me.peer_id === body.new_peer_id) {
    return { peer_id: me.peer_id, previous: me.peer_id };
  }

  // Conflict check covers BOTH active and dormant peers in the group.
  const conflict = db.query(
    "SELECT 1 FROM peers WHERE peer_id = ? AND group_id = ? AND instance_token <> ?"
  ).get(body.new_peer_id, me.group_id, body.instance_token);
  if (conflict) {
    return {
      error: `peer_id '${body.new_peer_id}' already taken in group '${me.group_id}'`,
      status: 409,
    };
  }

  db.run("UPDATE peers SET peer_id = ? WHERE instance_token = ?", [
    body.new_peer_id,
    body.instance_token,
  ]);
  return { peer_id: body.new_peer_id, previous: me.peer_id };
}

/**
 * The binding is posed here, after any successful /register, so the four
 * return branches of handleRegister are covered by one call site. A
 * TOFU-exempt group pins no secret and never binds.
 */
function bindDepositCapability(body: RegisterRequest, instanceToken: string, resumedByToken: boolean): void {
  const declared: unknown = body.deposit_capability_hash;
  if (declared !== undefined && declared !== null && !isCapabilityHashShape(declared)) {
    log.warn("register: malformed deposit_capability_hash, launch left without a deposit capability");
  }
  const hash = !isTofuExemptGroup(body.group_id) && isCapabilityHashShape(declared) ? declared : null;
  const resume: unknown = body.context_resume_version;
  const resumeVersion = typeof resume === "number" ? resume : null;
  if (resumedByToken) contextRegistry.onResume(instanceToken, hash, resumeVersion);
  else contextRegistry.onRegister(instanceToken, hash, resumeVersion);
}

function bindPeerTelemetry(body: RegisterRequest, instanceToken: string): void {
  const scope = bindingOfToken(instanceToken);
  const capabilityHash = body.telemetry_capability_hash;
  if (!scope || !isCapabilityHashShape(capabilityHash)) return;
  peerTelemetryRegistry.register({
    instanceToken,
    operatorId: scope.operator_id,
    runRef: scope.run_ref,
    groupId: scope.group_id,
    deskSessionHash: deskSessionHash(body.desk_session),
    capabilityHash,
  });
}

function handleTileTelemetry(body: unknown): Response {
  const request = validateTileTelemetryRequest(body);
  if (!request) return Response.json({ error: "invalid tile telemetry request" }, { status: 400 });
  const identity = approvalAuth.authenticateInbox(
    body as { auth?: ApprovalAuthProof } & Record<string, unknown>,
    "tile-telemetry",
    INBOX_GATES.tileTelemetry
  );
  if (isAuthError(identity)) return Response.json({ error: identity.error }, { status: identity.status });
  if (identity.kind !== "operator") return Response.json({ error: "the operator key is required" }, { status: 403 });
  const run = { operatorId: identity.operator_id, runRef: request.run_ref, groupId: request.group_id };
  if (!hasLiveRunCredential(identity.operator_id, request.run_ref, request.group_id)) {
    peerTelemetryRegistry.forgetRun(run);
    return Response.json({ error: "no live credential for this run" }, { status: 403 });
  }
  const launch = {
    ...run,
    deskSessionHash: deskSessionHash(request.desk_session),
    capabilityHash: request.launch_hash,
  };
  if (request.action === "stop") {
    peerTelemetryRegistry.stop(launch);
    return Response.json({ ok: true });
  }
  const outcome = peerTelemetryRegistry.publish({
    ...launch,
    snapshot: request.snapshot,
  });
  if (outcome.outcome === "stale") return Response.json(outcome, { status: 409 });
  if (outcome.outcome === "conflict") return Response.json(outcome, { status: 409 });
  if (outcome.outcome === "unattributed") return Response.json(outcome, { status: 409 });
  if (outcome.outcome === "ambiguous") return Response.json(outcome, { status: 409 });
  if (outcome.outcome === "closed") return Response.json(outcome, { status: 409 });
  return Response.json(outcome);
}

const DEPOSIT_REFUSAL_TEXT: Record<ContextDepositRefusal["reason"], string> = {
  bad_body: "malformed deposit body",
  empty_text: "the deposit text is empty",
  ill_formed_text: "the deposit text holds a lone surrogate",
  forbidden_characters: "the deposit text holds a control, bidirectional or line-separator character",
  bad_git_fact: "head, branch or git_root is malformed",
  bad_replace_id: "replace is not a deposit id",
  length_required: "a Content-Length header is required",
  capability: "deposit capability refused",
  replace_not_found: "no such deposit to replace",
  contested: "several live sessions share this deposit capability",
  too_long: "the deposit text exceeds the limit",
  body_too_large: "the request body exceeds the limit",
  quota_owner: "this session already holds its maximum of deposits",
  quota_group: "this group already holds its maximum of deposits",
  quota_total: "this broker already holds its maximum of deposits",
};

function refuse(status: number, reason: ContextDepositRefusal["reason"], extra: Partial<ContextDepositRefusal> = {}): Response {
  const refusal: ContextDepositRefusal = { error: DEPOSIT_REFUSAL_TEXT[reason], reason, ...extra };
  return Response.json(refusal, { status });
}

/**
 * Bun leaves an unread chunked body on the keep-alive connection, where the
 * client's next request then fails with an empty 400; Connection: close and
 * cancel() do not prevent it, reading does. Bounded: the read stops at the
 * first chunk past the body limit, so it overshoots by at most one chunk of
 * Bun's stream (measured: 262144 bytes for a 4 MiB chunk).
 */
async function drainBounded(req: Request): Promise<void> {
  const reader = req.body?.getReader();
  if (!reader) return;
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    read += value.byteLength;
    if (read > CONTEXT_DEPOSIT_MAX_BODY_BYTES) {
      await reader.cancel();
      return;
    }
  }
}

/** The whole body, or null once it passes `maxBytes`: the rest is then neither read nor kept. */
async function readBodyUpTo(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, read);
    read += value.byteLength;
    if (read > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/**
 * Bounded before parsing: the generic router parses every body first. A parse
 * error is never logged with its cause, whose message can quote the body.
 */
async function handleContextDeposit(req: Request): Promise<Response> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength === null) {
    await drainBounded(req);
    return refuse(400, "length_required");
  }
  const length = Number(declaredLength);
  if (!Number.isInteger(length) || length < 0) return refuse(400, "length_required");
  if (length > CONTEXT_DEPOSIT_MAX_BODY_BYTES) return refuse(413, "body_too_large");
  const raw = await req.arrayBuffer();
  if (raw.byteLength > CONTEXT_DEPOSIT_MAX_BODY_BYTES) return refuse(413, "body_too_large");

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return refuse(400, "bad_body");
    body = parsed as Record<string, unknown>;
  } catch {
    log.warn("/context/deposit: body is not valid UTF-8 JSON");
    return refuse(400, "bad_body");
  }

  if (typeof body.text !== "string") return refuse(400, "bad_body");
  const replace = body.replace ?? null;
  if (replace !== null && !isDepositIdShape(replace)) return refuse(400, "bad_replace_id");
  const facts = { head: body.head ?? null, branch: body.branch ?? null, git_root: body.git_root ?? null };
  if (!validateGitFacts(facts)) return refuse(400, "bad_git_fact");
  if (!isCapabilityShape(body.deposit_capability)) return refuse(401, "capability");

  const outcome = contextRegistry.deposit({
    capability_hash: hashCapability(body.deposit_capability),
    text: body.text,
    head: facts.head as string | null,
    branch: facts.branch as string | null,
    git_root: facts.git_root as string | null,
    replace: replace as string | null,
  });
  if (!outcome.ok) {
    const { ok: _ok, status, reason, ...extra } = outcome;
    return refuse(status, reason, extra);
  }
  const response: ContextDepositResponse = {
    ok: true,
    deposit_id: outcome.deposit.deposit_id,
    owner_peer_id: outcome.owner_peer_id,
    chars: outcome.deposit.chars,
    limit_chars: outcome.limit_chars,
    deposited_at: outcome.deposit.deposited_at,
    head_at_deposit: outcome.deposit.head_at_deposit,
    branch: outcome.deposit.branch,
    state: "held",
    ...(outcome.replaced ? { replaced: outcome.replaced } : {}),
    held: outcome.held.map((d) => ({ deposit_id: d.deposit_id, chars: d.chars, deposited_at: d.deposited_at })),
  };
  return Response.json(response);
}

function handleContextTransaction(body: unknown): Response {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "context transaction body must be an object" }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  const groupId = typeof input.group_id === "string" ? input.group_id : "";
  if (!groupId) return Response.json({ error: "group_id is required" }, { status: 400 });
  if (isTofuExemptGroup(groupId)) {
    return Response.json({ error: "context transaction group pins no secret on this broker" }, { status: 403 });
  }
  const group = db.query("SELECT secret_hash FROM groups WHERE group_id = ?").get(groupId) as { secret_hash: string | null } | null;
  if (!group || group.secret_hash === null) {
    return Response.json({ error: "context transaction group pins no secret on this broker" }, { status: 403 });
  }
  const secretError = checkGroupSecret(groupId, typeof input.group_secret_hash === "string" ? input.group_secret_hash : null);
  if (secretError) return Response.json({ error: secretError.error }, { status: secretError.status });
  const auth = approvalAuth.authenticateOperator(
    input as { auth?: ApprovalAuthProof } & Record<string, unknown>,
    "context-transaction"
  );
  if (isAuthError(auth)) return Response.json({ error: auth.error }, { status: auth.status });
  if (typeof input.target_peer_id !== "string" || !input.target_peer_id) {
    return Response.json({ error: "target_peer_id is required" }, { status: 400 });
  }
  if (!isDepositIdShape(input.deposit_id)) return Response.json({ error: "deposit_id is invalid" }, { status: 400 });
  if (input.action !== "reserve" && input.action !== "release") {
    return Response.json({ error: "action must be reserve or release" }, { status: 400 });
  }
  const attemptId = input.attempt_id;
  if (input.action === "release" && !isAttemptIdShape(attemptId)) {
    return Response.json({ error: "attempt_id is invalid" }, { status: 400 });
  }
  if (input.action === "release" && input.cleared !== undefined && typeof input.cleared !== "boolean") {
    return Response.json({ error: "cleared must be a boolean" }, { status: 400 });
  }
  const cleared = input.cleared === true;

  const outcome =
    input.action === "reserve"
      ? contextRegistry.reserve(input.deposit_id, { peer_id: input.target_peer_id, group_id: groupId })
      : contextRegistry.release(input.deposit_id, groupId, attemptId as string, cleared);
  if (!outcome.ok) return Response.json({ ok: false, reason: outcome.reason }, { status: 409 });
  if (input.action === "release" && cleared && "released" in outcome && outcome.released) {
    pushContextResume(outcome.deposit.deposit_id, outcome.attempt_id);
  }
  const resumeDelivery = input.action === "release" && cleared
    ? contextRegistry.resumeDelivery(outcome.deposit.deposit_id, outcome.attempt_id)
    : null;
  return Response.json({
    ok: true,
    deposit_id: outcome.deposit.deposit_id,
    chars: outcome.deposit.chars,
    deposited_at: outcome.deposit.deposited_at,
    head_at_deposit: outcome.deposit.head_at_deposit,
    branch: outcome.deposit.branch,
    git_root: outcome.deposit.git_root,
    state: outcome.deposit.state,
    attempt_id: outcome.attempt_id,
    ...(resumeDelivery ? { resume_delivery: resumeDelivery } : {}),
  });
}

function handleContextAck(body: unknown): Response {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "context acknowledgement body must be an object" }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  if (!isDepositIdShape(input.deposit_id) || !isAttemptIdShape(input.attempt_id) || typeof input.instance_token !== "string") {
    return Response.json({ error: "context acknowledgement is invalid" }, { status: 400 });
  }
  if (refuseSentinelInstanceToken("context-ack", input.instance_token) !== null) {
    return Response.json({ ok: false, reason: "unavailable" }, { status: 409 });
  }
  const outcome = contextRegistry.acknowledgeResume(input.deposit_id, input.attempt_id, input.instance_token);
  if (!outcome.ok) return Response.json(outcome, { status: 409 });
  return Response.json(outcome);
}

// Explicit projection fails closed when Peer gains private fields.
function toPublicPeer(p: Peer): PublicPeer {
  const telemetry = resolvePeerTelemetry(p);
  return {
    peer_id: p.peer_id,
    group_id: p.group_id,
    cwd: p.cwd,
    git_root: p.git_root,
    tty: p.tty,
    summary: p.summary,
    registered_at: p.registered_at,
    last_seen: p.last_seen,
    host: p.host,
    project_key: p.project_key,
    status: p.status,
    last_activity_at: p.last_activity_at,
    activity_status: p.activity_status,
    role: p.role,
    via: p.via,
    upstream_peer_id: p.upstream_peer_id,
    ...(telemetry
      ? {
          telemetry: {
            model: telemetry.model,
            modelId: telemetry.modelId,
            contextPct: telemetry.contextPct,
            contextWindow: telemetry.contextWindow,
            observedAt: telemetry.observedAt,
          },
        }
      : {}),
  };
}

// NF-A: resolve a message's sender to its public identity (peer_id + meta),
// server-side, so poll/peek never expose from_token/to_token. Reserved senders
// (deck/operator) map to their sentinel peer_id; an unresolvable/gone sender
// yields an empty from_peer_id (the client renders a "<dormant peer>" placeholder).
function resolveSenderMeta(
  fromToken: InstanceToken
): { from_peer_id: string; from_summary: string; from_host: string; from_cwd: string } {
  // Card 37a2b8c7 volet 3: loop over SENTINEL_DEFINITIONS instead of one
  // literal `if` per sentinel, so a third entry is mapped automatically.
  const sentinel = SENTINEL_DEFINITIONS.find((d) => d.instanceToken === fromToken);
  if (sentinel) {
    return { from_peer_id: sentinel.peerId, from_summary: "", from_host: "", from_cwd: "" };
  }
  const s = db.query(
    "SELECT peer_id, summary, host, cwd FROM peers WHERE instance_token = ?"
  ).get(fromToken) as { peer_id: string; summary: string; host: string; cwd: string } | null;
  return s
    ? { from_peer_id: s.peer_id, from_summary: s.summary, from_host: s.host, from_cwd: s.cwd }
    : { from_peer_id: "", from_summary: "", from_host: "", from_cwd: "" };
}

function handleListPeers(body: ListPeersRequest): PublicPeer[] {
  // Review pass 2 (card 37a2b8c7): the 9th route trusting a client-declared
  // instance_token as identity proof -- found by enumerating shared/types.ts
  // request interfaces carrying the field, not by re-reading handlers. No
  // live exploit today ('default' has no secret, so the same list is already
  // visible legitimately), but it holds only by two CONTINGENT properties
  // (sentinel rows live in 'default'; 'default' has no secret), one of which
  // volet 1's pending arbitration may change -- guard now rather than
  // document-and-hope. Empty result on refusal (never [error]) matches
  // poll/peek's validated "don't confirm to attacker" asymmetry.
  if (refuseSentinelInstanceToken("list-peers", body.instance_token)) return [];
  // Filter implicitly by the caller's group_id, derived from instance_token.
  const callerRow = db.query(
    "SELECT group_id FROM peers WHERE instance_token = ?"
  ).get(body.instance_token) as { group_id: string } | null;
  if (!callerRow) return [];
  const groupId = callerRow.group_id;

  type PeerRow = Omit<Peer, "activity_status">;
  let rows: PeerRow[];
  switch (body.scope) {
    case "machine":
      rows = db.query(
        "SELECT * FROM peers WHERE group_id = ? AND status = 'active'"
      ).all(groupId) as PeerRow[];
      break;
    case "directory":
      rows = db.query(
        "SELECT * FROM peers WHERE group_id = ? AND status = 'active' AND cwd = ?"
      ).all(groupId, body.cwd) as PeerRow[];
      break;
    case "repo":
      if (body.project_key) {
        rows = db.query(
          "SELECT * FROM peers WHERE group_id = ? AND status = 'active' AND project_key = ?"
        ).all(groupId, body.project_key) as PeerRow[];
      } else if (body.git_root) {
        rows = db.query(
          "SELECT * FROM peers WHERE group_id = ? AND status = 'active' AND git_root = ?"
        ).all(groupId, body.git_root) as PeerRow[];
      } else {
        rows = db.query(
          "SELECT * FROM peers WHERE group_id = ? AND status = 'active' AND cwd = ?"
        ).all(groupId, body.cwd) as PeerRow[];
      }
      break;
    default:
      rows = [];
  }

  const now = Date.now();
  // A mirrored remote peer stays listed while the upstream link is down and
  // the federation grace runs; the moment the link fell rides along so the
  // agent can tell a peer it can reach from one it can only queue for.
  const linkDownSince =
    BROKER_MODE === "replica" && syncOnlineState === "offline" ? syncStateSince : null;
  return rows
    .filter((p) => p.instance_token !== body.instance_token)
    .map((p): PublicPeer => {
      let activity_status: Peer["activity_status"];
      if (p.status === "dormant") {
        activity_status = "closed";
      } else if (p.last_activity_at && now - new Date(p.last_activity_at).getTime() <= ACTIVITY_TIMEOUT_MS) {
        activity_status = "active";
      } else {
        activity_status = "sleep";
      }
      // Project to the public shape: instance_token / pids never leave the broker.
      const pub = toPublicPeer({ ...p, activity_status });
      if (linkDownSince && p.via !== null) pub.link_down_since = linkDownSince;
      return pub;
    });
}

type DelegatedTaskRow = {
  task_id: string;
  group_id: GroupId;
  owner_broker_id: string;
  delegator_token: InstanceToken;
  delegate_kind: "local";
  delegate_binding: InstanceToken;
  delegator_peer_id_snapshot: string;
  delegate_peer_id_snapshot: string;
  label: string;
  status: DelegationTaskStatus;
  due_at_ms: number | null;
  decision_due_at_ms: number | null;
  rearm_count: number;
  generation: number;
  max_rearms: number;
  lead_silence_sec: number;
  max_deadline_sec: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  closed_by_binding: string | null;
  terminal_reason: string | null;
  escalation_result: string | null;
  source_message_id: number | null;
};

type MessageSender = {
  instance_token: InstanceToken;
  peer_id: string;
  group_id: GroupId;
  summary: string;
  host: string;
  cwd: string;
  via: string | null;
};

type MessageTarget = {
  instance_token: InstanceToken;
  peer_id: string;
  via: string | null;
  upstream_peer_id: string | null;
};

type TaskResult<T> = T | { error: string; status: number };

function senderForDelegation(token: InstanceToken): MessageSender | null {
  return db.query(
    "SELECT instance_token, peer_id, group_id, summary, host, cwd, via FROM peers WHERE instance_token = ?"
  ).get(token) as MessageSender | null;
}

function taskRow(taskId: string, groupId: GroupId): DelegatedTaskRow | null {
  return db.query("SELECT * FROM delegated_tasks WHERE task_id = ? AND group_id = ?").get(taskId, groupId) as DelegatedTaskRow | null;
}

function taskParticipant(row: DelegatedTaskRow, token: InstanceToken): boolean {
  return row.delegator_token === token || row.delegate_binding === token;
}

function publicTaskPeerName(token: InstanceToken, groupId: GroupId, fallback: string): string {
  const peer = db.query("SELECT peer_id FROM peers WHERE instance_token = ? AND group_id = ?").get(token, groupId) as
    | { peer_id: string }
    | null;
  return peer?.peer_id ?? fallback;
}

function toDelegatedTask(row: DelegatedTaskRow): DelegatedTask {
  return {
    task_id: row.task_id,
    group_id: row.group_id,
    delegator_peer_id: publicTaskPeerName(row.delegator_token, row.group_id, row.delegator_peer_id_snapshot),
    delegate_peer_id: publicTaskPeerName(row.delegate_binding, row.group_id, row.delegate_peer_id_snapshot),
    label: row.label,
    status: row.status,
    due_at_ms: row.due_at_ms,
    decision_due_at_ms: row.decision_due_at_ms,
    rearm_count: row.rearm_count,
    generation: row.generation,
    policy: {
      max_rearms: row.max_rearms,
      lead_silence_sec: row.lead_silence_sec,
      max_deadline_sec: row.max_deadline_sec,
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
    closed_at: row.closed_at,
    terminal_reason: row.terminal_reason,
    escalation_result: row.escalation_result,
  };
}

function activeTaskTarget(row: DelegatedTaskRow, sender: MessageSender): MessageTarget | null {
  const token = row.delegator_token === sender.instance_token ? row.delegate_binding : row.delegator_token;
  return db.query(
    "SELECT instance_token, peer_id, via, upstream_peer_id FROM peers WHERE instance_token = ? AND group_id = ? AND status = 'active'"
  ).get(token, sender.group_id) as MessageTarget | null;
}

function taskForParticipant(taskId: string, sender: MessageSender): TaskResult<DelegatedTaskRow> {
  const row = taskRow(taskId, sender.group_id);
  if (!row) return { error: "Task not found in your group", status: 404 };
  if (!taskParticipant(row, sender.instance_token)) return { error: "You are not a participant in this task", status: 403 };
  return row;
}

const DELEGATION_CONTEXT_MAX_TASKS = 5;

function toDelegationTaskRef(row: DelegatedTaskRow): DelegationTaskRef {
  return {
    task_id: row.task_id,
    label: row.label,
    due_at: row.due_at_ms === null ? null : new Date(row.due_at_ms).toISOString(),
    status: row.status,
  };
}

type DelegationContextSource = {
  id: number;
  from_token: string;
  to_token: string;
  group_id: string;
  task_id: string | null;
};

function computeDelegationContext(message: DelegationContextSource): DelegationContext | undefined {
  if (message.from_token === DECK_INSTANCE_TOKEN) {
    // Only an attachment notice stores a task id on a Deck message, and only the broker writes that sender.
    const armed = message.task_id === null ? null : taskRow(message.task_id, message.group_id);
    return armed?.delegate_binding === message.to_token
      ? { task: { ...toDelegationTaskRef(armed), recipient_side: "delegate" } }
      : undefined;
  }
  if (message.task_id !== null) {
    const cited = taskRow(message.task_id, message.group_id);
    if (cited?.delegator_token === message.from_token && cited.delegate_binding === message.to_token) {
      return { task: { ...toDelegationTaskRef(cited), recipient_side: "delegate" } };
    }
    if (cited?.delegate_binding === message.from_token && cited.delegator_token === message.to_token) {
      return { task: { ...toDelegationTaskRef(cited), recipient_side: "delegator" } };
    }
  }
  // group_id leads both delegation indexes; without it the lookup scans every group's tasks.
  // A non-closed task always has a due date: only closing clears due_at_ms.
  const open = db.query(
    `SELECT * FROM delegated_tasks
      WHERE group_id = ? AND delegator_token = ? AND delegate_binding = ? AND status <> 'closed'
      ORDER BY due_at_ms, task_id`
  ).all(message.group_id, message.to_token, message.from_token) as DelegatedTaskRow[];
  if (open.length === 0) return undefined;
  return {
    open_from_recipient_to_sender: {
      total: open.length,
      tasks: open.slice(0, DELEGATION_CONTEXT_MAX_TASKS).map(toDelegationTaskRef),
    },
  };
}

/** Never throws: a failed projection delivers the message without its context. */
function delegationContextFor(message: DelegationContextSource): DelegationContext | undefined {
  try {
    return computeDelegationContext(message);
  } catch (e) {
    log.error(`delegation context: projection failed for message ${message.id}, delivered without it`, e);
    return undefined;
  }
}

/** Never throws, like delegationContextFor. */
function messageDelegationContext(messageId: number): DelegationContext | undefined {
  try {
    const row = db.query("SELECT id, from_token, to_token, group_id, task_id FROM messages WHERE id = ?").get(messageId) as
      | DelegationContextSource
      | null;
    return row ? computeDelegationContext(row) : undefined;
  } catch (e) {
    log.error(`delegation context: projection failed for message ${messageId}, delivered without it`, e);
    return undefined;
  }
}

const UNTRACKED_REPLY_VERSION = 1;
const UNTRACKED_REPLY_REFUSAL =
  "Message not sent. Add deadline_sec, cite an existing task, or use expects_reply:false if no reply is expected.";

type UntrackedSend = { policy: UntrackedReplyPolicy; expectsReply: boolean };

// The decision and the insertion share one transaction: two concurrent sends cannot both see the
// same history. Only ids, tokens and the group are compared.
const recordUnlessUnanswered = db.transaction(
  (
    sender: MessageSender,
    target: MessageTarget,
    text: string,
    sentAt: string,
    context: MessageContextSnapshot | null
  ): number | null => {
    const answered = db.query(
      `SELECT 1 FROM messages
        WHERE group_id = ? AND from_token = ? AND to_token = ?
          AND id > COALESCE(
            (SELECT MAX(id) FROM messages WHERE group_id = ? AND from_token = ? AND to_token = ?), 0)
        LIMIT 1`
    ).get(
      sender.group_id, target.instance_token, sender.instance_token,
      sender.group_id, sender.instance_token, target.instance_token
    );
    return answered
      ? recordMessage(sender.instance_token, target.instance_token, sender.group_id, text, sentAt, null, null, context)
      : null;
  }
);

function trackingUnavailable(sender: MessageSender, target: MessageTarget): TrackingUnavailableReason | undefined {
  if (target.instance_token === sender.instance_token) return "self_target";
  if (sender.via !== null || target.via !== null) return "remote_peer";
  return groupMayCarryOperatorInbox(sender.group_id) ? undefined : "no_operator_inbox";
}

/**
 * Admission of a deposit addressed to the operator, judged before anything is
 * written. A sender that was ever bound to a run must sign: removing the proof
 * is not a way back to the unattested behaviour. A proof is a v1 proof of a run
 * credential over the final body, and the sender must be bound to exactly that
 * run, so a credential of one run never speaks for an instance of another.
 * The provenance returned is built here from the credential and the binding;
 * nothing in the body names an author.
 */
function admitOperatorDeposit(
  body: SendMessageRequest,
  sender: MessageSender
): { provenance: MessageProvenance | null } | { error: string; status: number } {
  const binding = bindingOfToken(sender.instance_token);
  if (body.auth === undefined) {
    if (binding !== null) return { error: "an attested instance must sign its operator deposits", status: 401 };
    // A group without a secret has no operator inbox at all: the send path
    // refuses it next with that more precise reason, and stores nothing.
    if (!groupMayCarryOperatorInbox(sender.group_id)) return { provenance: null };
    return {
      error:
        "the operator inbox only accepts messages from a session launched by a Koryphaios Deck and registered with its run credential; restart this session from the Deck, or ask the operator on screen",
      status: 403,
    };
  }
  const identity = approvalAuth.authenticateInbox(
    body as unknown as { auth?: ApprovalAuthProof } & Record<string, unknown>,
    "inbox-deposit",
    INBOX_GATES.deposit
  );
  if (isAuthError(identity)) return identity;
  if (identity.purpose !== "run" || !identity.inbox) {
    return { error: "a run credential is required to deposit", status: 403 };
  }
  const credentialScope: InboxInstanceBinding = {
    operator_id: identity.operator_id,
    run_ref: identity.inbox.run_ref,
    group_id: identity.inbox.group_id,
    project_key: identity.project_key ?? "",
  };
  if (binding === null || !sameRunScope(binding, credentialScope) || sender.group_id !== credentialScope.group_id) {
    return { error: "the sender instance is not bound to this run", status: 403 };
  }
  return {
    provenance: {
      ...credentialScope,
      author_instance_ref: deriveInstanceRef(sender.instance_token),
      author_peer_id_snapshot: sender.peer_id,
    },
  };
}

async function sendOrdinaryMessage(
  sender: MessageSender,
  targetId: string,
  text: string,
  taskId: string | null = null,
  untracked: UntrackedSend | undefined,
  provenance: MessageProvenance | null,
  context: MessageContextSnapshot | null
): Promise<SendMessageResponse> {
  if (text.length > MESSAGE_TEXT_MAX) {
    return { ok: false, error: `text must be a string of at most ${MESSAGE_TEXT_MAX} characters` };
  }
  if (targetId === OPERATOR_PEER_ID && !groupMayCarryOperatorInbox(sender.group_id)) {
    log.warn(`send-message: refused operator deposit in a secret-less group`, {
      group_id: sender.group_id,
      from_peer_id: sender.peer_id,
    });
    return {
      ok: false,
      error: `The operator inbox is unavailable in the '${sender.group_id}' group: it pins no secret, so anyone could read it. Join a group with a secret (a Koryphaios Deck always does) to message the operator.`,
    };
  }
  const target =
    targetId === OPERATOR_PEER_ID
      ? { instance_token: OPERATOR_INSTANCE_TOKEN, peer_id: OPERATOR_PEER_ID, via: null, upstream_peer_id: null }
      : (db.query(
          "SELECT instance_token, peer_id, via, upstream_peer_id FROM peers WHERE peer_id = ? AND group_id = ? AND status = 'active'"
        ).get(targetId, sender.group_id) as MessageTarget | null);
  if (!target) {
    if (BROKER_MODE === "replica" && federationUnsupported && targetId !== OPERATOR_PEER_ID) {
      const hidden = db
        .query("SELECT 1 FROM peers WHERE peer_id = ? AND group_id = ? AND via IS NOT NULL")
        .get(targetId, sender.group_id);
      if (hidden) return { ok: false, error: unfederatedPeerError(targetId) };
    }
    return { ok: false, error: `Peer '${targetId}' not found in your group` };
  }
  if (taskId !== null && target.via !== null) {
    return { ok: false, error: "A task citation cannot be relayed to a remote peer" };
  }
  const unavailable =
    untracked !== undefined && target.instance_token !== OPERATOR_INSTANCE_TOKEN ? trackingUnavailable(sender, target) : undefined;
  const withTracking = (response: SendMessageResponse): SendMessageResponse =>
    response.ok && unavailable !== undefined ? { ...response, tracking_unavailable: unavailable } : response;
  if (BROKER_MODE === "replica" && target.via !== null) {
    return withTracking(
      await relayOutboundMessage(sender, { ...target, upstream_peer_id: target.upstream_peer_id ?? target.peer_id }, text, context)
    );
  }
  const sentAt = new Date().toISOString();
  const refusable =
    untracked?.policy === "lead" &&
    untracked.expectsReply &&
    target.instance_token !== OPERATOR_INSTANCE_TOKEN &&
    target.instance_token !== sender.instance_token &&
    unavailable === undefined;
  const messageId = refusable
    ? recordUnlessUnanswered(sender, target, text, sentAt, context)
    : recordMessageTx(sender.instance_token, target.instance_token, sender.group_id, text, sentAt, taskId, provenance, context);
  if (messageId === null) return { ok: false, error: UNTRACKED_REPLY_REFUSAL };
  pushPeerMessage(target.instance_token, messageId, sender, text, sentAt);
  return withTracking(taskId === null ? { ok: true, message_id: messageId } : { ok: true });
}

function messageForTask(
  body: SendMessageRequest,
  row: DelegatedTaskRow,
  sender: MessageSender
): TaskResult<{ target: MessageTarget; text: string }> {
  if (typeof body.text !== "string" || typeof body.to_peer_id !== "string") {
    return { error: "A task message requires text and to_peer_id", status: 400 };
  }
  if (body.text.length > MESSAGE_TEXT_MAX) {
    return { error: `text must be a string of at most ${MESSAGE_TEXT_MAX} characters`, status: 400 };
  }
  if (!taskLabelFromText(body.text)) return { error: "text must contain visible text", status: 400 };
  const target = activeTaskTarget(row, sender);
  if (!target) return { error: "The task participant is not active", status: 409 };
  if (target.peer_id !== body.to_peer_id) {
    return { error: `to_peer_id must name the current task participant '${target.peer_id}'`, status: 400 };
  }
  return { target, text: body.text };
}

const createDelegatedTaskTx = db.transaction(
  (
    sender: MessageSender,
    target: MessageTarget,
    deadlineSec: number,
    label: string,
    text: string,
    nowMs: number,
    context: MessageContextSnapshot | null
  ) => {
    const open = db.query(
      "SELECT COUNT(*) AS n FROM delegated_tasks WHERE group_id = ? AND delegator_token = ? AND status <> 'closed'"
    ).get(sender.group_id, sender.instance_token) as { n: number };
    if (open.n >= MAX_OPEN_DELEGATED_TASKS) return null;
    const taskId = randomUUID();
    const now = new Date(nowMs).toISOString();
    db.run(
      `INSERT INTO delegated_tasks (
        task_id, group_id, owner_broker_id, delegator_token, delegate_kind, delegate_binding,
        delegator_peer_id_snapshot, delegate_peer_id_snapshot, label, status, due_at_ms,
        decision_due_at_ms, rearm_count, generation, max_rearms, lead_silence_sec, max_deadline_sec,
        created_at, updated_at, closed_at, closed_by_binding, terminal_reason, escalation_result
      ) VALUES (?, ?, ?, ?, 'local', ?, ?, ?, ?, 'armed', ?, NULL, 0, 0, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
      [
        taskId,
        sender.group_id,
        BROKER_ID,
        sender.instance_token,
        target.instance_token,
        sender.peer_id,
        target.peer_id,
        label,
        nowMs + deadlineSec * 1000,
        DELEGATION_POLICY.values.max_rearms,
        DELEGATION_POLICY.values.lead_silence_sec,
        DELEGATION_POLICY.values.max_deadline_sec,
        now,
        now,
      ]
    );
    const messageId = recordMessage(sender.instance_token, target.instance_token, sender.group_id, text, now, taskId, null, context);
    return { row: taskRow(taskId, sender.group_id)!, messageId, sentAt: now };
  }
);

const closeDelegatedTaskTx = db.transaction(
  (
    row: DelegatedTaskRow,
    sender: MessageSender,
    report: { target: MessageTarget; text: string } | null,
    context: MessageContextSnapshot | null
  ) => {
    if (row.status === "closed") return { row, messageId: null, sentAt: null };
    const now = new Date().toISOString();
    db.run(
      `UPDATE delegated_tasks
          SET status = 'closed', due_at_ms = NULL, decision_due_at_ms = NULL, updated_at = ?, closed_at = ?,
              closed_by_binding = ?, terminal_reason = NULL
        WHERE task_id = ? AND group_id = ? AND status <> 'closed'`,
      [now, now, sender.instance_token, row.task_id, row.group_id]
    );
    const messageId = report
      ? recordMessage(sender.instance_token, report.target.instance_token, sender.group_id, report.text, now, row.task_id, null, context)
      : null;
    return { row: taskRow(row.task_id, row.group_id)!, messageId, sentAt: report ? now : null };
  }
);

const rearmDelegatedTaskTx = db.transaction(
  (
    row: DelegatedTaskRow,
    sender: MessageSender,
    target: MessageTarget,
    text: string,
    deadlineSec: number,
    nowMs: number,
    context: MessageContextSnapshot | null
  ) => {
    const now = new Date(nowMs).toISOString();
    const result =
      row.status === "armed"
        ? db.run(
            `UPDATE delegated_tasks
                SET due_at_ms = ?, updated_at = ?
              WHERE task_id = ? AND group_id = ? AND status = 'armed' AND due_at_ms = ? AND due_at_ms > ?`,
            [nowMs + deadlineSec * 1000, now, row.task_id, row.group_id, row.due_at_ms, nowMs]
          )
        : db.run(
            `UPDATE delegated_tasks
                SET status = 'armed', due_at_ms = ?, decision_due_at_ms = NULL, rearm_count = rearm_count + 1,
                    generation = generation + 1, updated_at = ?
              WHERE task_id = ? AND group_id = ? AND status = 'overdue' AND decision_due_at_ms > ? AND rearm_count < max_rearms`,
            [nowMs + deadlineSec * 1000, now, row.task_id, row.group_id, nowMs]
          );
    if (result.changes !== 1) return null;
    const messageId = recordMessage(sender.instance_token, target.instance_token, sender.group_id, text, now, row.task_id, null, context);
    return { row: taskRow(row.task_id, row.group_id)!, messageId, sentAt: now };
  }
);

async function handleSendMessage(
  body: SendMessageRequest,
  source: MessageContextSource = { kind: "local" }
): Promise<SendMessageResponse & { status?: number }> {
  if (isSentinelInstanceToken(body.from_token)) {
    log.warn(`send-message: refused sentinel-shaped from_token`, { from_token: body.from_token.slice(0, 64) });
    return { ok: false, error: "from_token cannot be a reserved sentinel identity" };
  }
  const sender = senderForDelegation(body.from_token);
  if (!sender) return { ok: false, error: "Sender not registered" };
  // Frozen before any await: the registry is directory state and moves on while this send runs.
  const context =
    source.kind === "local"
      ? messageContextFromTelemetry(peerTelemetryRegistry.telemetryFor(sender.instance_token))
      : source.snapshot;
  if (body.untracked_reply_policy !== undefined && body.untracked_reply_policy !== "lead" && body.untracked_reply_policy !== "warn") {
    return { ok: false, error: "untracked_reply_policy must be 'lead' or 'warn'" };
  }
  if (body.expects_reply !== undefined && typeof body.expects_reply !== "boolean") {
    return { ok: false, error: "expects_reply must be a boolean" };
  }
  const hasDeadline = body.deadline_sec !== undefined;
  const hasTaskId = body.task_id !== undefined;
  const hasTaskAction = body.task_action !== undefined;
  if (!hasDeadline && !hasTaskId && !hasTaskAction) {
    if (typeof body.to_peer_id !== "string" || typeof body.text !== "string") {
      return { ok: false, error: "to_peer_id and text are required" };
    }
    const untracked =
      body.untracked_reply_policy === undefined
        ? undefined
        : { policy: body.untracked_reply_policy, expectsReply: body.expects_reply !== false };
    if (body.to_peer_id === OPERATOR_PEER_ID) {
      const admitted = admitOperatorDeposit(body, sender);
      if ("error" in admitted) return { ok: false, error: admitted.error, status: admitted.status };
      return sendOrdinaryMessage(sender, body.to_peer_id, body.text, null, untracked, admitted.provenance, context);
    }
    return sendOrdinaryMessage(sender, body.to_peer_id, body.text, null, untracked, null, context);
  }
  if (hasTaskAction && !isDelegationTaskAction(body.task_action)) {
    return { ok: false, error: "task_action must be 'close'" };
  }
  if (hasTaskAction && !hasTaskId) return { ok: false, error: "task_action requires task_id" };
  if (hasDeadline && hasTaskAction) return { ok: false, error: "deadline_sec cannot accompany task_action" };
  if (hasTaskId && !isDelegationTaskId(body.task_id)) return { ok: false, error: "task_id must be a UUID" };

  if (!hasTaskId) {
    if (!DELEGATION_POLICY.available) {
      return { ok: false, error: `Delegation policy unavailable: ${DELEGATION_POLICY.diagnostics.join("; ")}` };
    }
    if (typeof body.to_peer_id !== "string" || typeof body.text !== "string") {
      return { ok: false, error: "A tracked task requires to_peer_id and text" };
    }
    const deadline = validateDeadlineSec(body.deadline_sec, DELEGATION_POLICY.values);
    if (!deadline.ok) return { ok: false, error: deadline.error };
    const label = validateTaskLabel(body.task_label);
    if (!label.ok) return { ok: false, error: label.error };
    if (body.text.length > MESSAGE_TEXT_MAX) {
      return { ok: false, error: `text must be a string of at most ${MESSAGE_TEXT_MAX} characters` };
    }
    if (!taskLabelFromText(body.text)) return { ok: false, error: "text must contain visible text" };
    if (!groupMayCarryOperatorInbox(sender.group_id)) {
      return { ok: false, error: "Tracked tasks require a group with an operator inbox" };
    }
    if (body.to_peer_id === OPERATOR_PEER_ID || body.to_peer_id === DECK_PEER_ID) {
      return { ok: false, error: "Tracked tasks cannot target a sentinel" };
    }
    const target = db.query(
      "SELECT instance_token, peer_id, via, upstream_peer_id FROM peers WHERE peer_id = ? AND group_id = ? AND status = 'active'"
    ).get(body.to_peer_id, sender.group_id) as MessageTarget | null;
    if (!target) return { ok: false, error: `Peer '${body.to_peer_id}' not found in your group` };
    if (target.instance_token === sender.instance_token || sender.via !== null || target.via !== null) {
      return { ok: false, error: "Tracked tasks require two distinct local peers" };
    }
    const created = createDelegatedTaskTx(sender, target, deadline.value, label.value, body.text, Date.now(), context);
    if (!created) return { ok: false, error: `You already have ${MAX_OPEN_DELEGATED_TASKS} open delegated tasks in this group` };
    pushPeerMessage(target.instance_token, created.messageId, sender, body.text, created.sentAt);
    return { ok: true, task: toDelegatedTask(created.row) };
  }

  const taskId = body.task_id;
  if (!isDelegationTaskId(taskId)) return { ok: false, error: "task_id must be a UUID" };
  const task = taskForParticipant(taskId, sender);
  if ("error" in task) return { ok: false, error: task.error, status: task.status };
  if (body.task_label !== undefined) return { ok: false, error: "task_label is only allowed when creating a task" };

  if (body.task_action === "close") {
    if (task.status === "closed") return { ok: true, task: toDelegatedTask(task) };
    const report = body.text === undefined && body.to_peer_id === undefined ? null : messageForTask(body, task, sender);
    if (report && "error" in report) return { ok: false, error: report.error };
    const closed = closeDelegatedTaskTx(task, sender, report, context);
    if (report && closed.messageId !== null && closed.sentAt !== null) {
      pushPeerMessage(report.target.instance_token, closed.messageId, sender, report.text, closed.sentAt);
    }
    return { ok: true, task: toDelegatedTask(closed.row) };
  }

  if (hasDeadline) {
    if (sender.instance_token !== task.delegator_token) return { ok: false, error: "Only the delegator can rearm this task" };
    const deadline = validateDeadlineSec(body.deadline_sec, {
      max_rearms: task.max_rearms,
      lead_silence_sec: task.lead_silence_sec,
      max_deadline_sec: task.max_deadline_sec,
    });
    if (!deadline.ok) return { ok: false, error: deadline.error };
    const nowMs = Date.now();
    if (task.status === "armed" && task.due_at_ms !== null && nowMs + deadline.value * 1000 <= task.due_at_ms) {
      return { ok: false, error: "The new deadline must extend the task deadline" };
    }
    const report = messageForTask(body, task, sender);
    if ("error" in report) return { ok: false, error: report.error };
    const rearmed = rearmDelegatedTaskTx(task, sender, report.target, report.text, deadline.value, nowMs, context);
    if (!rearmed) return { ok: false, error: "Task cannot be rearmed in its current state" };
    pushPeerMessage(report.target.instance_token, rearmed.messageId, sender, report.text, rearmed.sentAt);
    return { ok: true, task: toDelegatedTask(rearmed.row) };
  }

  const report = messageForTask(body, task, sender);
  if ("error" in report) return { ok: false, error: report.error };
  return sendOrdinaryMessage(sender, report.target.peer_id, report.text, task.task_id, undefined, null, context);
}

function handleDelegationsList(body: DelegationsListRequest): TaskResult<DelegationsListResponse> {
  if (isSentinelInstanceToken(body.from_token)) return { error: "from_token cannot be a reserved sentinel identity", status: 400 };
  const sender = senderForDelegation(body.from_token);
  if (!sender) return { error: "Sender not registered", status: 404 };
  if (body.peer_id !== undefined && body.peer_id !== "*" && typeof body.peer_id !== "string") {
    return { error: "peer_id must be a peer id or '*'", status: 400 };
  }
  const rows = db.query(
    `SELECT * FROM delegated_tasks
      WHERE group_id = ? AND delegator_token = ? AND status <> 'closed'
        AND (? = '*' OR delegate_peer_id_snapshot = ? OR delegate_binding IN (
          SELECT instance_token FROM peers WHERE group_id = ? AND peer_id = ?
        ))
      ORDER BY due_at_ms IS NULL, due_at_ms, task_id`
  ).all(sender.group_id, sender.instance_token, body.peer_id ?? "*", body.peer_id ?? "*", sender.group_id, body.peer_id ?? "*") as DelegatedTaskRow[];
  return { tasks: rows.map(toDelegatedTask) };
}

function handleDelegationsClose(body: DelegationsCloseRequest): TaskResult<DelegationsCloseResponse> {
  if (isSentinelInstanceToken(body.from_token)) return { error: "from_token cannot be a reserved sentinel identity", status: 400 };
  const sender = senderForDelegation(body.from_token);
  if (!sender) return { error: "Sender not registered", status: 404 };
  if (!isDelegationTaskId(body.task_id)) return { error: "task_id must be a UUID", status: 400 };
  const task = taskForParticipant(body.task_id, sender);
  if ("error" in task) return task;
  return { task: toDelegatedTask(closeDelegatedTaskTx(task, sender, null, null).row) };
}

type AttachedSourceRow = {
  id: number;
  from_token: InstanceToken;
  to_token: InstanceToken;
  group_id: GroupId;
  text: string;
  task_id: string | null;
  federation_id: string | null;
};

// The id never changes; the current deadline and the close instruction come from the projected task
// note, so the body cannot disagree with them after a rearm or a close.
const attachNoticeBody = (taskId: string): string => `A deadline was attached to the sender's earlier request: task ${taskId}.`;

type AttachedTaskResult = { row: DelegatedTaskRow; push: DeckPush | null; alreadyTracked: boolean } | null;

const attachDelegatedTaskTx = db.transaction(
  (source: AttachedSourceRow, sender: MessageSender, target: MessageTarget, deadlineSec: number, nowMs: number): AttachedTaskResult => {
    const existing = db.query(
      "SELECT * FROM delegated_tasks WHERE group_id = ? AND source_message_id = ?"
    ).get(sender.group_id, source.id) as DelegatedTaskRow | null;
    if (existing) return { row: existing, push: null, alreadyTracked: true };

    const open = db.query(
      "SELECT COUNT(*) AS n FROM delegated_tasks WHERE group_id = ? AND delegator_token = ? AND status <> 'closed'"
    ).get(sender.group_id, sender.instance_token) as { n: number };
    if (open.n >= MAX_OPEN_DELEGATED_TASKS) return null;

    const taskId = randomUUID();
    const now = new Date(nowMs).toISOString();
    const dueAtMs = nowMs + deadlineSec * 1000;
    const label = taskLabelFromText(source.text);
    db.run(
      `INSERT INTO delegated_tasks (
        task_id, group_id, owner_broker_id, delegator_token, delegate_kind, delegate_binding,
        delegator_peer_id_snapshot, delegate_peer_id_snapshot, label, status, due_at_ms,
        decision_due_at_ms, rearm_count, generation, max_rearms, lead_silence_sec, max_deadline_sec,
        created_at, updated_at, closed_at, closed_by_binding, terminal_reason, escalation_result, source_message_id
      ) VALUES (?, ?, ?, ?, 'local', ?, ?, ?, ?, 'armed', ?, NULL, 0, 0, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`,
      [
        taskId,
        sender.group_id,
        BROKER_ID,
        sender.instance_token,
        target.instance_token,
        sender.peer_id,
        target.peer_id,
        label,
        dueAtMs,
        DELEGATION_POLICY.values.max_rearms,
        DELEGATION_POLICY.values.lead_silence_sec,
        DELEGATION_POLICY.values.max_deadline_sec,
        now,
        now,
        source.id,
      ]
    );
    const linked = db.run(
      "UPDATE messages SET task_id = ? WHERE id = ? AND group_id = ? AND from_token = ? AND to_token = ? AND task_id IS NULL",
      [taskId, source.id, source.group_id, sender.instance_token, target.instance_token]
    );
    if (linked.changes !== 1) throw new Error("source message changed while attaching delegation");
    const push = depositDeckMessage(
      target.instance_token,
      sender.group_id,
      attachNoticeBody(taskId),
      now,
      taskId
    );
    return { row: taskRow(taskId, sender.group_id)!, push, alreadyTracked: false };
  }
);

function handleDelegationsAttach(body: unknown): TaskResult<DelegationsAttachResponse> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "delegation attachment requires from_token, message_id and deadline_sec", status: 400 };
  }
  const input = body as DelegationsAttachRequest & Record<string, unknown>;
  if (!Object.keys(input).every((key) => key === "from_token" || key === "message_id" || key === "deadline_sec")) {
    return { error: "delegation attachment only accepts from_token, message_id and deadline_sec", status: 400 };
  }
  if (typeof input.from_token !== "string") return { error: "from_token is required", status: 400 };
  if (isSentinelInstanceToken(input.from_token)) return { error: "from_token cannot be a reserved sentinel identity", status: 400 };
  if (typeof input.message_id !== "number" || !Number.isSafeInteger(input.message_id) || input.message_id < 1) {
    return { error: "message_id must be a positive safe integer", status: 400 };
  }
  const sender = senderForDelegation(input.from_token);
  if (!sender) return { error: "Sender not registered", status: 404 };

  const existing = db.query(
    "SELECT * FROM delegated_tasks WHERE group_id = ? AND source_message_id = ?"
  ).get(sender.group_id, input.message_id) as DelegatedTaskRow | null;
  if (existing) {
    if (existing.delegator_token !== sender.instance_token) {
      return { error: "Only the source message sender can attach its task", status: 403 };
    }
    const frozen = validateDeadlineSec(input.deadline_sec, {
      max_rearms: existing.max_rearms,
      lead_silence_sec: existing.lead_silence_sec,
      max_deadline_sec: existing.max_deadline_sec,
    });
    if (!frozen.ok) return { error: frozen.error, status: 400 };
    return { task: toDelegatedTask(existing), already_tracked: true };
  }
  if (!DELEGATION_POLICY.available) {
    return { error: `Delegation policy unavailable: ${DELEGATION_POLICY.diagnostics.join("; ")}`, status: 409 };
  }
  const deadline = validateDeadlineSec(input.deadline_sec, DELEGATION_POLICY.values);
  if (!deadline.ok) return { error: deadline.error, status: 400 };
  const source = db.query(
    "SELECT id, from_token, to_token, group_id, text, task_id, federation_id FROM messages WHERE id = ? AND group_id = ?"
  ).get(input.message_id, sender.group_id) as AttachedSourceRow | null;
  if (!source) return { error: "Source message not found in your group", status: 404 };
  if (source.from_token !== sender.instance_token) return { error: "Only the source message sender can attach its task", status: 403 };
  if (source.task_id !== null) return { error: "Only an ordinary message can receive a delegation attachment", status: 400 };
  if (source.federation_id !== null || sender.via !== null) return { error: "A remote message cannot receive a delegation attachment", status: 400 };
  if (!groupMayCarryOperatorInbox(sender.group_id)) {
    return { error: "Tracked tasks require a group with an operator inbox", status: 409 };
  }
  if (isSentinelInstanceToken(source.to_token)) return { error: "Tracked tasks cannot target a sentinel", status: 400 };
  const target = db.query(
    "SELECT instance_token, peer_id, via, upstream_peer_id FROM peers WHERE instance_token = ? AND group_id = ? AND status = 'active'"
  ).get(source.to_token, sender.group_id) as MessageTarget | null;
  if (!target) return { error: "The source message recipient is not active", status: 409 };
  if (target.instance_token === sender.instance_token || target.via !== null) {
    return { error: "Tracked tasks require two distinct local peers", status: 400 };
  }
  if (!taskLabelFromText(source.text)) return { error: "source message must contain visible text", status: 400 };

  try {
    const attached = attachDelegatedTaskTx(source, sender, target, deadline.value, Date.now());
    if (!attached) {
      return {
        error: `You already have ${MAX_OPEN_DELEGATED_TASKS} open delegated tasks in this group; list them with check_messages(open_tasks_with="*") and close the finished ones`,
        status: 409,
      };
    }
    if (attached.push) pushDeckMessage(attached.push.token, attached.push.messageId, attached.push.text, attached.push.sentAt);
    return { task: toDelegatedTask(attached.row), already_tracked: attached.alreadyTracked };
  } catch (e) {
    const raced = db.query(
      "SELECT * FROM delegated_tasks WHERE group_id = ? AND source_message_id = ?"
    ).get(sender.group_id, source.id) as DelegatedTaskRow | null;
    if (raced && raced.delegator_token === sender.instance_token) {
      return { task: toDelegatedTask(raced), already_tracked: true };
    }
    throw e;
  }
}

const DELEGATION_SWEEP_BATCH = 100;
const DELEGATION_SWEEP_SEC = envDuration("CLAUDE_PEERS_DELEGATION_SWEEP_SEC", {
  min: 1,
  max: DAY_SEC,
  fallback: 15,
  belowMin: "fallback",
});

type DeckPush = { token: InstanceToken; messageId: number; text: string; sentAt: string };
type TaskSettlement = "escalated" | "orphaned";
type TaskSettleReason = "rearms_exhausted" | "lead_silent" | "participant_gone";

function describeDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
}

function taskPeerExists(token: InstanceToken, groupId: GroupId): boolean {
  return db.query("SELECT 1 FROM peers WHERE instance_token = ? AND group_id = ?").get(token, groupId) != null;
}

/** Runs inside the caller's transaction; the caller pushes after commit. */
function depositDeckMessage(
  token: InstanceToken,
  groupId: GroupId,
  text: string,
  sentAt: string,
  taskId: string | null = null
): DeckPush {
  const result =
    taskId === null
      ? insertMessage.run(DECK_INSTANCE_TOKEN, token, groupId, text, sentAt)
      : insertTaskMessage.run(DECK_INSTANCE_TOKEN, token, groupId, text, sentAt, taskId);
  updateLastActivity.run(sentAt, token);
  return { token, messageId: Number(result.lastInsertRowid), text, sentAt };
}

function reserveDelegationEvent(
  row: DelegatedTaskRow,
  kind: "due" | "escalate",
  destination: string,
  payload: string,
  at: string
): void {
  db.run(
    `INSERT INTO delegation_events (
       event_id, task_id, generation, kind, destination_binding, payload, transport_status, created_at, emitted_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'emitted', ?, ?)`,
    [randomUUID(), row.task_id, row.generation, kind, destination, payload, at, at]
  );
}

const markTaskOverdueTx = db.transaction(
  (row: DelegatedTaskRow, nowMs: number): { pushes: DeckPush[]; delegateMissing: boolean } | null => {
    const decisionDueMs = (row.due_at_ms ?? nowMs) + row.lead_silence_sec * 1000;
    const at = new Date(nowMs).toISOString();
    const result = db.run(
      `UPDATE delegated_tasks SET status = 'overdue', decision_due_at_ms = ?, updated_at = ?
        WHERE task_id = ? AND group_id = ? AND status = 'armed' AND generation = ? AND due_at_ms <= ?`,
      [decisionDueMs, at, row.task_id, row.group_id, row.generation, nowMs]
    );
    if (result.changes !== 1) return null;
    const delegate = publicTaskPeerName(row.delegate_binding, row.group_id, row.delegate_peer_id_snapshot);
    const text =
      `No explicit closure from '${delegate}' for task ${row.task_id} (${JSON.stringify(row.label)}); its deadline has passed. ` +
      `Check the outcome, then close the task or rearm it with a new deadline (${row.max_rearms - row.rearm_count} rearm(s) left). ` +
      `Escalation to the operator at ${new Date(decisionDueMs).toISOString()}, in ${describeDuration(decisionDueMs - nowMs)}, without a decision.`;
    reserveDelegationEvent(row, "due", row.delegator_token, text, at);
    const pushes = [depositDeckMessage(row.delegator_token, row.group_id, text, at)];
    if (!taskPeerExists(row.delegate_binding, row.group_id)) return { pushes, delegateMissing: true };
    const reminder = `Task ${row.task_id} deadline passed. Send your report or blocker while citing this task.`;
    pushes.push(depositDeckMessage(row.delegate_binding, row.group_id, reminder, at));
    return { pushes, delegateMissing: false };
  }
);

const PARTICIPANT_GONE_SQL = `(
  NOT EXISTS (SELECT 1 FROM peers p WHERE p.instance_token = delegated_tasks.delegator_token AND p.group_id = delegated_tasks.group_id)
  OR NOT EXISTS (SELECT 1 FROM peers p WHERE p.instance_token = delegated_tasks.delegate_binding AND p.group_id = delegated_tasks.group_id)
)`;

const SETTLE_REASON_TEXT: Record<TaskSettleReason, string> = {
  rearms_exhausted: "the rearm limit was reached without a closure",
  lead_silent: "the delegator did not decide before the escalation time",
  participant_gone: "a participant no longer exists on this broker",
};

/**
 * `emit` false settles the state alone: the fallback after a failed
 * notification, so a persistent inbox error cannot make every tick retry.
 */
const settleTaskTx = db.transaction(
  (row: DelegatedTaskRow, target: TaskSettlement, reason: TaskSettleReason, nowMs: number, emit: boolean): DeckPush[] | null => {
    const at = new Date(nowMs).toISOString();
    const timeGuard =
      target === "orphaned" ? PARTICIPANT_GONE_SQL : row.status === "armed" ? "due_at_ms <= ?" : "decision_due_at_ms <= ?";
    const result = db.run(
      `UPDATE delegated_tasks SET status = ?, terminal_reason = ?, escalation_result = ?, updated_at = ?
        WHERE task_id = ? AND group_id = ? AND status = ? AND generation = ? AND ${timeGuard}`,
      [
        target,
        reason,
        emit ? null : "failed",
        at,
        row.task_id,
        row.group_id,
        row.status,
        row.generation,
        ...(target === "orphaned" ? [] : [nowMs]),
      ]
    );
    if (result.changes !== 1) return null;
    if (!emit) return [];

    const delegator = publicTaskPeerName(row.delegator_token, row.group_id, row.delegator_peer_id_snapshot);
    const delegate = publicTaskPeerName(row.delegate_binding, row.group_id, row.delegate_peer_id_snapshot);
    const text =
      `Task ${row.task_id} (${JSON.stringify(row.label)}) from '${delegator}' to '${delegate}' is unresolved: ` +
      `${SETTLE_REASON_TEXT[reason]} (${row.rearm_count}/${row.max_rearms} rearms used). ` +
      `The broker will not follow this task up again; close it explicitly once it is settled.`;
    const pushes: DeckPush[] = [];
    insertSystemMessage.run(DECK_INSTANCE_TOKEN, OPERATOR_INSTANCE_TOKEN, row.group_id, text, at);
    reserveDelegationEvent(row, "escalate", OPERATOR_INSTANCE_TOKEN, text, at);
    if (taskPeerExists(row.delegator_token, row.group_id)) {
      pushes.push(depositDeckMessage(row.delegator_token, row.group_id, text, at));
    }
    const consumer = db.query(
      "SELECT 1 FROM operator_inbox_sessions WHERE group_id = ? AND datetime(last_seen_at) >= datetime('now', ?) LIMIT 1"
    ).get(row.group_id, `-${OPERATOR_INBOX_SESSION_TTL_MIN} minutes`);
    db.run("UPDATE delegated_tasks SET escalation_result = ? WHERE task_id = ? AND group_id = ?", [
      consumer ? "emitted" : "no_consumer",
      row.task_id,
      row.group_id,
    ]);
    return pushes;
  }
);

function sweepDelegatedTasks(nowMs: number = Date.now()): void {
  const pushes: DeckPush[] = [];
  const settle = (row: DelegatedTaskRow, target: TaskSettlement, reason: TaskSettleReason): void => {
    try {
      pushes.push(...(settleTaskTx(row, target, reason, nowMs, true) ?? []));
    } catch (e) {
      log.error(`delegation sweep: notifying ${target} task ${row.task_id} failed, settling without notification`, e);
      try {
        settleTaskTx(row, target, reason, nowMs, false);
      } catch (e2) {
        log.error(`delegation sweep: settling ${target} task ${row.task_id} failed`, e2);
      }
    }
  };

  const orphans = db.query(
    `SELECT * FROM delegated_tasks WHERE status IN ('armed', 'overdue') AND ${PARTICIPANT_GONE_SQL} ORDER BY task_id LIMIT ?`
  ).all(DELEGATION_SWEEP_BATCH) as DelegatedTaskRow[];
  for (const row of orphans) {
    log.warn(`delegation sweep: task ${row.task_id} has a missing participant; no deadline reminder will be sent`);
    settle(row, "orphaned", "participant_gone");
  }

  const expired = db.query(
    "SELECT * FROM delegated_tasks WHERE status = 'armed' AND due_at_ms <= ? ORDER BY due_at_ms, task_id LIMIT ?"
  ).all(nowMs, DELEGATION_SWEEP_BATCH) as DelegatedTaskRow[];
  for (const row of expired) {
    if (row.rearm_count >= row.max_rearms) {
      settle(row, "escalated", "rearms_exhausted");
    } else if ((row.due_at_ms ?? nowMs) + row.lead_silence_sec * 1000 <= nowMs) {
      settle(row, "escalated", "lead_silent");
    } else {
      try {
        const overdue = markTaskOverdueTx(row, nowMs);
        if (overdue) {
          pushes.push(...overdue.pushes);
          if (overdue.delegateMissing) {
            log.warn(`delegation sweep: task ${row.task_id} has a missing participant; no deadline reminder will be sent`);
          }
        }
      } catch (e) {
        log.error(`delegation sweep: alerting task ${row.task_id} failed`, e);
      }
    }
  }

  const silent = db.query(
    "SELECT * FROM delegated_tasks WHERE status = 'overdue' AND decision_due_at_ms <= ? ORDER BY decision_due_at_ms, task_id LIMIT ?"
  ).all(nowMs, DELEGATION_SWEEP_BATCH) as DelegatedTaskRow[];
  for (const row of silent) settle(row, "escalated", "lead_silent");

  for (const push of pushes) pushDeckMessage(push.token, push.messageId, push.text, push.sentAt);
}

/**
 * A half-closed socket makes ws.send throw; the polling fallback ships the
 * message, so the failure is traced once per socket rather than per message.
 */
const wsPushWarned = new Set<InstanceToken>();
function warnWsPushFailed(token: InstanceToken, e: unknown): void {
  if (wsPushWarned.has(token)) return;
  wsPushWarned.add(token);
  log.warn("ws push failed, polling fallback will deliver", { instance_token: token.slice(0, 8), error: e instanceof Error ? e.message : String(e) });
}

function pushContextResume(depositId: string, attemptId: string): boolean {
  const resume = contextRegistry.takeReleasedForResume(depositId, attemptId);
  if (!resume) return false;
  const ws = wsPool.get(resume.owner_instance_token);
  if (!ws || ws.readyState !== 1) return false;
  const frame: WsFrame = {
    type: "context_resume",
    deposit_id: resume.deposit_id,
    attempt_id: resume.released_attempt_id,
    deposited_at: resume.deposited_at,
    head_at_deposit: resume.head_at_deposit,
    branch: resume.branch,
    git_root: resume.git_root,
    text: resume.text,
  };
  try {
    // Bun: 0 = frame dropped, -1 = enqueued under backpressure and still flushed later.
    if (ws.send(JSON.stringify(frame)) === 0) {
      log.warn("context resume ws push failed", { deposit_id: depositId, attempt_id: attemptId });
      return false;
    }
    contextRegistry.markResumeSent(depositId, attemptId);
    return true;
  } catch {
    log.warn("context resume ws push failed", { deposit_id: depositId, attempt_id: attemptId });
    return false;
  }
}

function flushContextResumesForToken(instanceToken: InstanceToken): void {
  for (const { deposit_id, attempt_id } of contextRegistry.pendingResumesForOwner(instanceToken)) {
    pushContextResume(deposit_id, attempt_id);
  }
}

/** Upper bound of a message body, on the local route and the federation relay alike. */
const MESSAGE_TEXT_MAX = 64 * 1024;

function persistedContextFields(row: { from_context_pct: number | null; from_context_observed_at: number | null }) {
  return messageContextWireFields(validateMessageContextPair(row.from_context_pct, row.from_context_observed_at));
}

function messageContextFields(messageId: number) {
  const row = db
    .query("SELECT from_context_pct, from_context_observed_at FROM messages WHERE id = ?")
    .get(messageId) as { from_context_pct: number | null; from_context_observed_at: number | null } | null;
  return row ? persistedContextFields(row) : {};
}

/** Fire-and-forget WS push of a peer-to-peer message to a connected recipient. */
function pushPeerMessage(
  token: InstanceToken,
  messageId: number,
  sender: { peer_id: string; summary: string; host: string; cwd: string },
  text: string,
  sentAt: string
): void {
  const ws = wsPool.get(token);
  if (!ws || ws.readyState !== 1) return;
  const delegationContext = messageDelegationContext(messageId);
  try {
    ws.send(
      JSON.stringify({
        type: "message",
        id: messageId,
        from_peer_id: sender.peer_id,
        from_summary: sender.summary,
        from_host: sender.host,
        from_cwd: sender.cwd,
        text,
        sent_at: sentAt,
        ...(delegationContext ? { delegation_context: delegationContext } : {}),
        ...messageContextFields(messageId),
      })
    );
  } catch (e) {
    warnWsPushFailed(token, e);
  }
}

// Fire-and-forget WS push for a Deck announcement. Mirrors handleSendMessage's
// push but with the reserved 'deck' sender; never marks delivered.
function pushDeckMessage(
  token: InstanceToken,
  messageId: number,
  text: string,
  sentAt: string
): void {
  const ws = wsPool.get(token);
  if (!ws || ws.readyState !== 1) return;
  const delegationContext = messageDelegationContext(messageId);
  try {
    ws.send(
      JSON.stringify({
        type: "message",
        id: messageId,
        from_peer_id: DECK_PEER_ID,
        from_summary: "",
        from_host: "",
        from_cwd: "",
        text,
        sent_at: sentAt,
        ...(delegationContext ? { delegation_context: delegationContext } : {}),
      })
    );
  } catch (e) {
    warnWsPushFailed(token, e);
  }
}

// POST /announce: the Deck broadcasts an outbound, fire-and-forget system message
// to every ACTIVE peer in a group, from the reserved non-routable 'deck' sender.
// Peers can never reply (the sender is dormant). An optional exclude_peer_id keeps
// a just-joined peer from receiving its own join announcement.
function handleAnnounce(body: AnnounceRequest): AnnounceResponse | { error: string; status: number } {
  const groupId = body.group_id;
  const text = typeof body.text === "string" ? body.text : "";
  if (!text.trim()) return { sent: 0 };

  // Group auth (card 37a2b8c7 volet 4: shared checkGroupSecret, was its own
  // copy of the TOFU check). A group no peer has registered yet has no
  // members -> sent:0 below.
  const announceSecretError = checkGroupSecret(groupId, body.group_secret_hash ?? null);
  if (announceSecretError) return announceSecretError;

  // Targeted announce (PLAN C10): deliver to ONE active peer (the team-lead
  // notification path). Same sender/no-reply semantics; 404 surfaces a
  // missing/dormant target so the Deck can tell the operator.
  // A Deck announcement never crosses a federation boundary: a mirrored or
  // relayed row (via set) is not one of this Deck's tiles, so it is neither a
  // broadcast recipient nor a valid target.
  if (body.to_peer_id) {
    const target = db.query(
      "SELECT instance_token FROM peers WHERE group_id = ? AND peer_id = ? AND status = 'active' AND via IS NULL"
    ).get(groupId, body.to_peer_id) as { instance_token: InstanceToken } | null;
    if (!target) return { error: `no active peer '${body.to_peer_id}' in group`, status: 404 };
    const at = new Date().toISOString();
    const res = insertMessage.run(DECK_INSTANCE_TOKEN, target.instance_token, groupId, text, at);
    updateLastActivity.run(at, target.instance_token);
    pushDeckMessage(target.instance_token, Number(res.lastInsertRowid), text, at);
    return { sent: 1 };
  }

  const exclude = body.exclude_peer_id ?? null;
  const targets = db.query(
    `SELECT instance_token FROM peers
     WHERE group_id = ? AND status = 'active'
       AND instance_token <> ?
       AND via IS NULL
       AND (? IS NULL OR peer_id <> ?)`
  ).all(groupId, DECK_INSTANCE_TOKEN, exclude, exclude) as { instance_token: InstanceToken }[];

  const sentAt = new Date().toISOString();
  let sent = 0;
  for (const target of targets) {
    const result = insertMessage.run(DECK_INSTANCE_TOKEN, target.instance_token, groupId, text, sentAt);
    const messageId = Number(result.lastInsertRowid);
    sent += 1;
    updateLastActivity.run(sentAt, target.instance_token);
    pushDeckMessage(target.instance_token, messageId, text, sentAt);
  }
  return { sent };
}

function handleRoadmapDispatchAtomic(
  body: Record<string, unknown>
): AtomicDispatchHttp | { status: number; body: { error: string } } {
  const author = resolveRoadmapAuthor(body, "/roadmap/dispatch-atomic");
  if ("error" in author) return { status: author.status, body: { error: author.error } };
  if (author.operator_id === undefined) {
    return { status: 403, body: { error: "an atomic dispatch must be signed with the operator credential" } };
  }
  const rawIntent = body.intent;
  const rawGroup =
    typeof rawIntent === "object" && rawIntent !== null ? (rawIntent as { group_id?: unknown }).group_id : undefined;
  if (typeof rawGroup === "string") {
    const secretError = checkGroupSecret(
      rawGroup,
      typeof body.group_secret_hash === "string" ? body.group_secret_hash : null
    );
    if (secretError) return { status: secretError.status, body: { error: secretError.error } };
  }
  return runAtomicDispatch(atomicDispatchDeps(author, body.run_ref), author.operator_id, body);
}

/** The proven session behind an active local peer of a group, or null. */
function attestedSession(groupId: string, peerId: string, token: string): LotInstanceSubject | null {
  const subject = lotExecutionSubject({ by: peerId, proven: true, instance_token: token, group_id: groupId });
  return subject.kind === "instance" ? subject : null;
}

/**
 * Writes the running execution `controller` holds, under the lot's next epoch, with its ref and start fact
 * where this broker produces facts. The caller holds the transaction.
 */
function openNextLotExecution(
  projectKey: string,
  lotId: string,
  controller: LotInstanceSubject,
  peerId: string
): number {
  const { next } = db
    .query("SELECT COALESCE(MAX(epoch), 0) + 1 AS next FROM roadmap_lot_executions WHERE project_key = ? AND lot_id = ?")
    .get(projectKey, lotId) as { next: number };
  const executionRef = LOT_OFFLINE_UPSTREAM || LOT_OFFLINE_REPLICA ? randomUUID() : null;
  db.run(
    `INSERT INTO roadmap_lot_executions
       (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id,
        started_at, execution_ref)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`,
    [
      projectKey,
      lotId,
      next,
      controller.operator_id,
      controller.group_id,
      controller.run_ref,
      controller.instance_ref,
      peerId,
      new Date().toISOString(),
      executionRef,
    ]
  );
  if (executionRef !== null) recordLotStart(projectKey, lotId, executionRef, next);
  log.info(`lot execution held by '${peerId}'`, { lot_id: lotId, epoch: next });
  return next;
}

/**
 * Judges the operator's send of a named lot, the receiving session read from the
 * binding of its own token, and writes the execution a start opens. The caller
 * holds the transaction.
 */
function admitNamedLotSend(
  author: RoadmapAuthor,
  runRef: unknown,
  intent: AtomicDispatchIntent,
  targetToken: string
): { epoch: number } | { refusal: AtomicDispatchRefusal } {
  const send = intent.lot!;
  const lotId = send.lot_id;
  const lot = db
    .query("SELECT closed_at FROM roadmap_lots WHERE project_key = ? AND id = ?")
    .get(intent.project_key, lotId) as { closed_at: string | null } | null;
  if (!lot || lot.closed_at !== null) return { refusal: "ineligible" };
  const target = attestedSession(intent.group_id, intent.to_peer_id, targetToken);
  const judged = judgeNamedLot(
    intent.project_key,
    lotId,
    lotExecutionSubject(author, { run_ref: runRef, group_id: intent.group_id }),
    send.epoch === null
      ? {
          kind: "start",
          controller: target,
          after: send.closed_epoch,
          lastClosed: lastClosedEpoch(intent.project_key, lotId),
        }
      : { kind: "dispatch", target, epoch: send.epoch },
    "/roadmap/dispatch-atomic",
    `a send to '${intent.to_peer_id}'`
  );
  if ("error" in judged) return { refusal: judged.code };
  if (judged.execution) return { epoch: judged.execution.epoch };
  try {
    return { epoch: openNextLotExecution(intent.project_key, lotId, target!, intent.to_peer_id) };
  } catch (error) {
    if (!(error instanceof LotFrontierTooWide)) throw error;
    log.warn(`lot ${lotId} send refused: its start would cite ${error.count} facts, ${LOT_FRONTIER_MAX} at most`);
    return { refusal: "lot_frontier_too_wide" };
  }
}

function atomicDispatchDeps(author: RoadmapAuthor, runRef: unknown): AtomicDispatchDeps {
  return {
    db,
    now: () => Date.now(),
    brokerId: BROKER_ID,
    isPeerId: (value) => PEER_ID_REGEX.test(value) && !RESERVED_PEER_IDS.includes(value),
    findTarget: (groupId, peerId) => {
      const row = db
        .query(
          "SELECT instance_token FROM peers WHERE group_id = ? AND peer_id = ? AND status = 'active' AND via IS NULL"
        )
        .get(groupId, peerId) as { instance_token: InstanceToken } | null;
      return row ? { token: row.instance_token } : null;
    },
    loadMember: (id) => {
      const row = getRoadmapRow(id);
      if (!row) return null;
      return {
        id: row.id,
        project_key: row.project_key,
        kind: row.kind,
        status: row.status,
        inactive: row.inactive === 1,
        deleted_at: row.deleted_at,
        queue: row.queue,
        lot_id: row.lot_id,
        content_rev: row.content_rev,
        state_tag: dispatchStateTag(row, BROKER_ID),
        locked: row.locked === 1,
        locked_by: row.locked_by,
        locked_group: row.locked_group,
        lock_scope: row.lock_scope,
      };
    },
    headWaveIds: (projectKey, lotId) => {
      // ORDER BY queue, id is the queue order the Deck derives (BINARY collation).
      const rows = db
        .query(
          `SELECT id, queue FROM roadmap_items
            WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL AND status NOT IN ('done', 'archived')
            ORDER BY queue, id`
        )
        .all(projectKey, lotId) as { id: string; queue: number }[];
      const head = rows[0]?.queue;
      return rows.filter((r) => r.queue === head).map((r) => r.id);
    },
    settleLot: (projectKey, lotId) => void openLotExecution(projectKey, lotId),
    admitLotSend: (intent, targetToken) => admitNamedLotSend(author, runRef, intent, targetToken),
    recordSends: (sends) => {
      for (const send of sends) {
        // A card sent again is waited on through its new send alone.
        db.run(
          `UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'resent'
            WHERE project_key = ? AND card_id = ? AND settled_at IS NULL`,
          [send.sent_at, send.project_key, send.card_id]
        );
        db.run(
          `INSERT INTO roadmap_lot_dispatched
             (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            send.project_key,
            send.lot_id,
            send.epoch,
            send.card_id,
            send.operator_id,
            send.operation_id,
            send.mode,
            send.target_peer_id,
            send.sent_at,
          ]
        );
        recordLotSend(send);
      }
    },
    writeMember: (member, patch, expectedContentRev, intent) => {
      // The run and group the operator signed: the lot door takes a claim from the holding window alone.
      const upsert = () =>
        handleRoadmapUpsert(
          {
            id: member.id,
            by: author.by,
            status: patch.status,
            queue: patch.queue,
            expected_content_rev: expectedContentRev,
            run_ref: runRef,
            group_id: intent.group_id,
          } as RoadmapUpsertRequest,
          author,
          true
        );
      let result!: ReturnType<typeof upsert>;
      // The rank a sent card leaves is a gesture of its lot, journaled with the send.
      if (LOT_OFFLINE_REPLICA && member.lot_id !== null && isNamedRoadmapLot(member.lot_id)) {
        journaledLotWrite(member.project_key, [member.lot_id], [], () => {
          result = upsert();
        });
      } else {
        result = upsert();
      }
      if ("error" in result) {
        return {
          ok: false,
          reason: result.status === 409 && isRoadmapStaleSaveError(result.error) ? "card-changed" : "ineligible",
        };
      }
      return { ok: true, card: result.item };
    },
    insertMessage: (token, groupId, text, sentAt) => {
      const res = insertMessage.run(DECK_INSTANCE_TOKEN, token as InstanceToken, groupId, text, sentAt);
      updateLastActivity.run(sentAt, token as InstanceToken);
      return Number(res.lastInsertRowid);
    },
    push: ({ token, messageId, text, sentAt }) => pushDeckMessage(token as InstanceToken, messageId, text, sentAt),
    warn: (message, detail) => log.warn(message, detail),
  };
}

// Card 1d9f25e5: group_id comes from the CALLER, not from a lookup here.
// The single caller (ws-auth handshake, ~line 4715) already reads it off the
// same peers row it just used to confirm `status = 'active'`, one query
// earlier -- passing it through makes "this token's group is known" a
// STRUCTURAL guarantee (one read, no second query that could diverge or need
// its own early-return branch), not a comment asserting an execution-order
// fact about a second, separate lookup.
function flushPendingForToken(token: InstanceToken, group_id: string): void {
  const ws = wsPool.get(token);
  if (!ws || ws.readyState !== 1) return;
  type MessageRow = Omit<Message, "delivered"> & { delivered: number; task_id: string | null };
  // Capped replay: only the last FLUSH_MAX_COUNT messages within FLUSH_MAX_AGE_HOURS.
  // Beyond that, the LLM can still pull the full backlog via check_messages.
  const cutoff = `-${FLUSH_MAX_AGE_HOURS} hours`;
  const rows = selectUndeliveredCapped.all(
    token,
    group_id,
    cutoff,
    FLUSH_MAX_COUNT
  ) as MessageRow[];
  for (const row of rows) {
    const sender = db.query(
      "SELECT peer_id, summary, host, cwd FROM peers WHERE instance_token = ?"
    ).get(row.from_token) as
      | { peer_id: string; summary: string; host: string; cwd: string }
      | null;
    if (!sender) continue;
    const delegationContext = delegationContextFor(row);
    try {
      ws.send(
        JSON.stringify({
          type: "message",
          id: row.id,
          from_peer_id: sender.peer_id,
          from_summary: sender.summary,
          from_host: sender.host,
          from_cwd: sender.cwd,
          text: row.text,
          sent_at: row.sent_at,
          ...(delegationContext ? { delegation_context: delegationContext } : {}),
          ...persistedContextFields(row),
        })
      );
      // Do NOT markDelivered: same rationale as handleSendMessage.
    } catch {
      break;
    }
  }
}

// NF-A: map an internal message row to the public DeliveredMessage — sender
// resolved to peer_id + meta server-side, routing tokens dropped.
function toDeliveredMessage(
  r: Omit<Message, "delivered"> & { delivered: number; task_id: string | null }
): DeliveredMessage {
  const delegationContext = delegationContextFor(r);
  return {
    id: r.id,
    ...resolveSenderMeta(r.from_token),
    group_id: r.group_id,
    text: r.text,
    sent_at: r.sent_at,
    delivered: Boolean(r.delivered),
    ...(delegationContext ? { delegation_context: delegationContext } : {}),
    ...persistedContextFields(r),
  };
}

function handlePollMessages(body: PollMessagesRequest): PollMessagesResponse {
  // Card 37a2b8c7 volet 2 (Chain A, worst path): selectUndelivered has no
  // group_id filter, so a client declaring a sentinel instance_token would
  // drain (and mark delivered, i.e. destroy) every group's messages addressed
  // to that sentinel -- e.g. every operator inbox on the broker at once.
  // Refuse by shape before the lookup, mirroring resolveRoadmapAuthor.
  if (isSentinelInstanceToken(body.instance_token)) {
    log.warn(`poll-messages: refused sentinel-shaped instance_token`, { instance_token: body.instance_token.slice(0, 64) });
    return { messages: [] };
  }
  type MessageRow = Omit<Message, "delivered"> & { delivered: number; task_id: string | null };
  const rows = selectUndelivered.all(body.instance_token) as MessageRow[];
  const messages = rows.map(toDeliveredMessage);
  for (const row of rows) {
    markDelivered.run(row.id);
  }
  return { messages };
}

// Like handlePollMessages but does NOT mark delivered.
// Used by the server-side fallback poll (WS down) to push mcp.notification()
// without consuming messages -- only check_messages marks delivered.
function handlePeekMessages(body: PollMessagesRequest): PollMessagesResponse {
  // Same refusal as handlePollMessages: peek does not mark delivered, but it
  // still leaks the content of every group's sentinel-addressed messages.
  if (isSentinelInstanceToken(body.instance_token)) {
    log.warn(`peek-messages: refused sentinel-shaped instance_token`, { instance_token: body.instance_token.slice(0, 64) });
    return { messages: [] };
  }
  type MessageRow = Omit<Message, "delivered"> & { delivered: number; task_id: string | null };
  const rows = selectUndelivered.all(body.instance_token) as MessageRow[];
  return { messages: rows.map(toDeliveredMessage) };
}

const ROADMAP_KINDS: readonly RoadmapKind[] = ["feature", "bug", "debt", "idea", "chore", "directive"];
const DIRECTIVE_COMMANDS: readonly RoadmapDirective[] = ["clear", "compact", "magic_compact"];
const MAX_DIRECTIVE_TARGETS = 16;
// card aaf4537d: this batch cap is deliberately separate from the
// directive-target cap -- lock-park/lock-release batch over every live tile in
// a Deck, a different population from a directive's hand-picked target list.
const LOCK_BATCH_MAX_TARGETS = 64;
const ROADMAP_PRIORITIES: readonly RoadmapPriority[] = ["must", "should", "could", "wont"];
const ROADMAP_LEVELS: readonly RoadmapLevel[] = ["low", "medium", "high"];
const ROADMAP_STATUSES: readonly RoadmapStatus[] = [
  "idea",
  "planned",
  "in_progress",
  "done",
  "archived",
];

type RoadmapRow = Omit<
  RoadmapItem,
  | "tags"
  | "depends_on"
  | "locked"
  | "target_peer_ids"
  | "operator_id"
  | "inactive"
  | "sync_state"
  | "lock_scope"
  | "lock_contested_by"
  | "triage"
  | "lot_id"
> & {
  lot_id: string | null;
  triage: string | null;
  tags: string;
  depends_on: string;
  locked: number;
  target_peer_ids: string;
  // NULLable column (no DEFAULT), unlike RoadmapItem.operator_id?: string --
  // bun:sqlite hands back NULL as null, not undefined.
  operator_id: string | null;
  /**
   * The lock holder's raw instance_token, a credential: it exists on the row
   * only, never on RoadmapItem, so no response can carry it. NULL on every
   * pre-existing row and for a claim that could not be proven by a real
   * instance_token (the display peer_id is never a fallback). Stamped only
   * when a write actually claims the lock, never by an ordinary third-party
   * write.
   */
  locked_by_token: string | null;
  inactive: number;
  // Free-text columns as SQLite returns them; the enums are narrowed on read,
  // never trusted, so a hand-edited database cannot inject a scope value the
  // rest of the code switches on.
  sync_state: string;
  lock_scope: string | null;
  lock_contested_by: string;
  rev: number;
  content_rev: number;
  sync_base_rev: number | null;
  sync_base: string | null;
  sync_dirty: number;
  sync_remote: string | null;
  lock_relay: string | null;
  lock_relay_seen: string | null;
  lock_release_owner: string | null;
};

const ROADMAP_LOCK_SCOPES: readonly RoadmapLockScope[] = [
  "local",
  "global",
  "contested",
  "remote",
  "release_pending",
];

/** Unknown stored value degrades to the safest reading: no conflict, no scope. */
function readSyncState(raw: string | null): RoadmapSyncState {
  return raw === "conflict" ? "conflict" : "clean";
}

/** Same discipline: a hand-edited column reads as untriaged, never as a role. */
function readTriage(raw: string | null): RoadmapTriage | null {
  return ROADMAP_TRIAGE_ROLES.includes(raw as RoadmapTriage) ? (raw as RoadmapTriage) : null;
}

function readLockScope(raw: string | null): RoadmapLockScope | null {
  return ROADMAP_LOCK_SCOPES.includes(raw as RoadmapLockScope) ? (raw as RoadmapLockScope) : null;
}

/**
 * Explicit pick-list, not a rest-spread: a table column added later stays
 * invisible here until a line is added for it (fails closed -- silent until
 * noticed) rather than becoming public to every group the moment the migration
 * runs (fails open).
 */
function rowToRoadmapItem(row: RoadmapRow): RoadmapItem {
  const parseList = (s: string): string[] => {
    try {
      const v = JSON.parse(s);
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  return {
    id: row.id,
    project_key: row.project_key,
    kind: row.kind,
    title: row.title,
    description: row.description,
    rationale: row.rationale,
    context: row.context,
    priority: row.priority,
    value: row.value,
    effort: row.effort,
    status: row.status,
    triage: readTriage(row.triage),
    tags: parseList(row.tags),
    depends_on: parseList(row.depends_on),
    created_by: row.created_by,
    updated_by: row.updated_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    content_updated_at: row.content_updated_at,
    content_rev: row.content_rev,
    dispatch_state_tag: dispatchStateTag(row, BROKER_ID),
    deleted_at: row.deleted_at,
    queue: row.queue,
    lot_id: row.lot_id,
    directive: row.directive ?? null,
    // Legacy rows created before the migration have NULL here; default to [].
    target_peer_ids: row.target_peer_ids ? parseList(row.target_peer_ids) : [],
    locked: row.locked === 1,
    locked_by: row.locked_by ?? null,
    locked_at: row.locked_at ?? null,
    locked_group: row.locked_group ?? null,
    // string|null (SQLite) -> string|undefined (RoadmapItem's optional field).
    operator_id: row.operator_id ?? undefined,
    inactive: row.inactive === 1,
    lock_parked_at: row.lock_parked_at,
    lock_parked_by: row.lock_parked_by,
    sync_state: readSyncState(row.sync_state),
    lock_scope: readLockScope(row.lock_scope),
    // Legacy rows created before the migration have NULL here; default to [].
    lock_contested_by: row.lock_contested_by ? parseList(row.lock_contested_by) : [],
  };
}

/** Sanitize an optional string[] payload into a JSON-storable list. */
function cleanList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
}

const DEPENDS_ON_PREFIX = /^[0-9a-f]{8}[0-9a-f-]*$/;

type DependencyMatch = { id: string } | { unknown: true } | { ambiguous: number };

/** The exact id, else the only id `entry` prefixes (8+ hex characters), `entry` case-folded. */
function matchDependency(entry: string, ids: readonly string[]): DependencyMatch {
  if (ids.includes(entry)) return { id: entry };
  const prefix = entry.toLowerCase();
  const exact = ids.filter((id) => id.toLowerCase() === prefix);
  if (exact.length === 1) return { id: exact[0]! };
  if (!DEPENDS_ON_PREFIX.test(prefix)) return { unknown: true };
  const matches = ids.filter((id) => id.startsWith(prefix));
  if (matches.length === 1) return { id: matches[0]! };
  return matches.length === 0 ? { unknown: true } : { ambiguous: matches.length };
}

/** Every card id of the project, archived included. */
function projectRoadmapIds(projectKey: string): string[] {
  const rows = db.query("SELECT id FROM roadmap_items WHERE project_key = ?").all(projectKey) as { id: string }[];
  return rows.map((row) => row.id);
}

/**
 * depends_on as add/upsert store it: each entry becomes the full id it names.
 * An unresolvable entry already in `kept` (the stored list) stays as stored,
 * so a card carrying one can still be edited; a new one is refused.
 */
function resolveDependsOn(
  entries: string[],
  projectKey: string,
  selfId: string | null,
  kept: readonly string[]
): { ids: string[] } | { error: string; status: number } {
  const ids = projectRoadmapIds(projectKey);
  const resolved: string[] = [];
  const push = (id: string): void => {
    if (!resolved.includes(id)) resolved.push(id);
  };
  for (const entry of entries) {
    const match = matchDependency(entry, ids);
    const stored = kept.find((k) => k.toLowerCase() === entry.toLowerCase());
    if (stored !== undefined) {
      push("id" in match ? match.id : stored);
    } else if (!("id" in match)) {
      return {
        error:
          "ambiguous" in match
            ? `depends_on: ambiguous id prefix '${entry}' (${match.ambiguous} matches) -- use more characters`
            : `depends_on: no roadmap item matches '${entry}' in this project`,
        status: 400,
      };
    } else if (match.id === selfId) {
      return { error: "depends_on: an item cannot depend on itself", status: 400 };
    } else {
      push(match.id);
    }
  }
  return { ids: resolved };
}

/**
 * undefined means the file never mentioned the column, so the existing row's
 * value wins (or '' for a new card); anything else means the file did mention
 * it -- a string is taken as-is, and an explicit null (or any non-string)
 * clears the column, since a self-export must be able to blank a field.
 */
function importedText(value: unknown, existing: string | undefined): string {
  if (value === undefined) return existing ?? "";
  return typeof value === "string" ? value : "";
}

// `maxLen` defaults to MAX_DIRECTIVE_TARGETS for directive callers; lock-park/
// lock-release pass LOCK_BATCH_MAX_TARGETS instead (round-3 review, card
// aaf4537d) precisely so a truncation here can never again read as "nothing
// to do" for the tail -- both call sites now reject loudly BEFORE this
// function runs when the raw array exceeds their own cap, so this break is
// a defense-in-depth backstop, not the enforcement point.
function cleanPeerIds(v: unknown, maxLen: number = MAX_DIRECTIVE_TARGETS): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const id = x.trim();
    if (!PEER_ID_REGEX.test(id) || RESERVED_PEER_IDS.includes(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= maxLen) break;
  }
  return out;
}

function badEnum<T extends string>(value: unknown, allowed: readonly T[]): boolean {
  return value !== undefined && !allowed.includes(value as T);
}

/**
 * Every client reads one queue, so the responses it reads serve a named lot's
 * rank as null. Not the backup export, and not a write path: both need the
 * stored rank.
 */
function maskNamedLotRank<T extends { lot_id?: string | null; queue: number | null }>(card: T): T {
  return isNamedRoadmapLot(card.lot_id) ? { ...card, queue: null } : card;
}

function publicRoadmapItem(row: RoadmapRow): RoadmapItem {
  return maskNamedLotRank(rowToRoadmapItem(row));
}

function getRoadmapItem(id: string): RoadmapItem | null {
  const row = getRoadmapRow(id);
  return row ? publicRoadmapItem(row) : null;
}

/**
 * The raw row, replication columns included -- `id` is the table's primary
 * key, so this `.get()` can only ever name one card. Callers that only need
 * the public item use getRoadmapItem; this one exists for the paths that must
 * read or carry over `rev`/`sync_*`/`lock_relay*`, which the public projection
 * deliberately drops.
 */
function getRoadmapRow(id: string): RoadmapRow | null {
  return db.query("SELECT * FROM roadmap_items WHERE id = ?").get(id) as RoadmapRow | null;
}

/** held_by_you is the only trace of the lock holder's token a caller ever receives, and only its own. */
function upsertResponse(id: string, author: RoadmapAuthor): RoadmapUpsertResponse {
  const row = getRoadmapRow(id)!;
  return {
    item: publicRoadmapItem(row),
    held_by_you: author.instance_token !== undefined && row.locked_by_token === author.instance_token,
  };
}

type RoadmapContextDocumentRow = {
  id: string;
  roadmap_item_id: string;
  project_key: string;
  created_by: string;
  created_at: string;
};

type RoadmapContextDocumentUnitRow = {
  id: string;
  source_target: string;
  raw: string;
  deported_at: string;
  position: number;
};

type RoadmapContextDocumentReadSummary = RoadmapContextDocumentRow & {
  raw_bytes: number;
};

type RoadmapContextDocumentReadUnitRow = RoadmapContextDocumentUnitRow & {
  document_id: string;
};

type RoadmapContextDocumentSyncStorageRow = RoadmapContextDocumentRow & {
  sync_rev: number;
};

function getRoadmapContextDocumentUnits(documentId: string): RoadmapContextDocumentUnitRow[] {
  return db
    .query(
      `SELECT id, source_target, raw, deported_at, position
         FROM roadmap_context_document_units
        WHERE document_id = ?
        ORDER BY position`,
    )
    .all(documentId) as RoadmapContextDocumentUnitRow[];
}

function getRoadmapContextDocument(
  roadmapItemId: string,
  projectKey: string,
  documentId: string,
): RoadmapContextDocument | null {
  const row = db
    .query(
      `SELECT id, roadmap_item_id, project_key, created_by, created_at
         FROM roadmap_context_documents
        WHERE id = ? AND roadmap_item_id = ? AND project_key = ?`,
    )
    .get(documentId, roadmapItemId, projectKey) as RoadmapContextDocumentRow | null;
  if (!row) return null;
  return { ...row, units: getRoadmapContextDocumentUnits(documentId) };
}

function countRoadmapContextDocuments(roadmapItemId: string, projectKey: string): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS count
         FROM roadmap_context_documents
        WHERE roadmap_item_id = ? AND project_key = ?`,
    )
    .get(roadmapItemId, projectKey) as { count: number };
  return row.count;
}

function getRoadmapContextDocumentReadSummaries(
  roadmapItemId: string,
  projectKey: string,
): RoadmapContextDocumentReadSummary[] {
  return db
    .query(
      `SELECT d.id, d.roadmap_item_id, d.project_key, d.created_by, d.created_at,
              COALESCE(s.raw_bytes, 0) AS raw_bytes
         FROM roadmap_context_documents d
         LEFT JOIN (
           SELECT u.document_id, SUM(octet_length(u.raw)) AS raw_bytes
             FROM roadmap_context_document_units u
             JOIN roadmap_context_documents p ON p.id = u.document_id
            WHERE p.roadmap_item_id = ? AND p.project_key = ?
            GROUP BY u.document_id
         ) s ON s.document_id = d.id
        WHERE d.roadmap_item_id = ? AND d.project_key = ?
        ORDER BY d.created_at ASC, d.id ASC`,
    )
    .all(roadmapItemId, projectKey, roadmapItemId, projectKey)
    .map((row) => {
      const summary = row as RoadmapContextDocumentReadSummary;
      return { ...summary, raw_bytes: Number(summary.raw_bytes) };
    });
}

function materializeRoadmapContextDocuments(
  summaries: readonly RoadmapContextDocumentReadSummary[],
): RoadmapContextDocument[] {
  if (summaries.length === 0) return [];
  const documentIds = summaries.map((summary) => summary.id);
  const unitsByDocumentId = new Map<string, RoadmapContextDocumentUnitRow[]>(
    documentIds.map((id) => [id, []]),
  );
  const units = db
    .query(
      `SELECT document_id, id, source_target, raw, deported_at, position
         FROM roadmap_context_document_units
        WHERE document_id IN (${documentIds.map(() => "?").join(", ")})
        ORDER BY document_id ASC, position ASC`,
    )
    .all(...documentIds) as RoadmapContextDocumentReadUnitRow[];
  for (const { document_id, ...unit } of units) {
    unitsByDocumentId.get(document_id)!.push(unit);
  }
  return summaries.map(({ raw_bytes: _rawBytes, ...document }) => ({
    ...document,
    units: unitsByDocumentId.get(document.id)!,
  }));
}

function getRoadmapContextDocumentsWithinOutputBudget(
  roadmapItemId: string,
  projectKey: string,
): RoadmapContextDocumentListResponse {
  const summaries = getRoadmapContextDocumentReadSummaries(roadmapItemId, projectKey);
  const document_count = summaries.length;
  const selected: RoadmapContextDocumentReadSummary[] = [];
  let sectionChars = 0;

  for (const [index, summary] of summaries.entries()) {
    const omittedCountAfter = document_count - index - 1;
    const omission =
      omittedCountAfter > 0
        ? {
            document_count: omittedCountAfter,
            document_ids: summaries
              .slice(index + 1, index + 1 + ROADMAP_CONTEXT_DOCUMENT_OMITTED_ID_MAX)
              .map((document) => document.id),
          }
        : undefined;
    const documentChars = formatRoadmapContextDocumentHeader(summary).length + 1 + summary.raw_bytes;
    const separatorChars = selected.length > 0 ? 2 : 0;
    const omissionChars = omission ? 2 + formatRoadmapContextDocumentOmission(omission).length : 0;
    if (sectionChars + separatorChars + documentChars + omissionChars > ROADMAP_CONTEXT_DOCUMENT_OUTPUT_MAX_CHARS) {
      break;
    }
    sectionChars += separatorChars + documentChars;
    selected.push(summary);
  }

  const omitted_document_count = document_count - selected.length;
  if (omitted_document_count === 0) {
    return {
      document_count,
      documents: materializeRoadmapContextDocuments(selected),
    };
  }

  const omitted_document_ids = summaries
    .slice(selected.length, selected.length + ROADMAP_CONTEXT_DOCUMENT_OMITTED_ID_MAX)
    .map((summary) => summary.id);
  return {
    document_count,
    documents: materializeRoadmapContextDocuments(selected),
    omitted_document_count,
    omitted_document_ids,
  };
}

function getRoadmapContextDocumentSyncRow(documentId: string): RoadmapContextDocumentSyncRow | null {
  const row = db
    .query(
      `SELECT id, roadmap_item_id, project_key, created_by, created_at, sync_rev
         FROM roadmap_context_documents
        WHERE id = ?`,
    )
    .get(documentId) as RoadmapContextDocumentSyncStorageRow | null;
  if (!row) return null;
  const units = db
    .query(
      `SELECT id, source_target, raw, deported_at, position
         FROM roadmap_context_document_units
        WHERE document_id = ?
        ORDER BY position`,
    )
    .all(documentId) as RoadmapContextDocumentUnitRow[];
  return { ...row, units };
}

function getRoadmapItemForProject(id: string, projectKey: string): RoadmapItem | null {
  const row = getRoadmapRow(id);
  return row?.project_key === projectKey ? publicRoadmapItem(row) : null;
}

/**
 * Resolves WHO is writing before deciding whether the caller may act as it: a
 * presented instance_token wins over `by`, a sentinel token is refused
 * outright, and with no token the write may only claim a name belonging to no
 * real peer.
 * `proven` is what a caller-sensitive rule (currently `force`) keys on.
 */
interface RoadmapAuthor {
  by: string;
  proven: boolean;
  /**
   * Card edefff05: the operator credential's digest (auth.operator_id), set
   * ONLY in the reserved-peer-name branch below (a signed 'deck'/'operator'/
   * 'system' write) -- an ordinary agent's `by` is already its peer_id, so
   * there is no operator to name. Callers persist this onto
   * RoadmapItem.operator_id; see that field's doc for the ownership-vs-
   * attribution distinction.
   */
  operator_id?: string;
  /**
   * Card e344fa79: the resolved author's OWN group_id -- set ONLY on the
   * instance_token branch below, the one branch that reads a real `peers`
   * row (peer_id alone is not enough to know a peer's group; the row is).
   * `undefined` on the reserved-name/operator branch (a signature proves a
   * human, not a peer row -- there is no group to name) and on the unproven
   * fallback (no token means no row to read). Callers compare and persist
   * this value RAW against `locked_group` (see RoadmapItem.locked_group's
   * doc comment for why storing it raw is safe here).
   */
  group_id?: string;
  /**
   * Card 4441e883, mecanisme B: the caller's own, PROVEN `instance_token` --
   * set ONLY on the instance_token branch below (same one branch that sets
   * `group_id`, the one that reads a real `peers` row: the token itself is
   * that row's primary key, so a value here is unambiguous by construction).
   * `undefined` on the reserved-name/operator branch (a signature proves a
   * human, not a peer session -- there is no token to name) and on the
   * unproven fallback (no token was presented at all). Callers stamp this
   * onto `RoadmapRow.locked_by_token` ONLY on an actual lock claim (see
   * that field's doc comment) -- NEVER derived from `by`/`group_id`, and
   * never guessed when this is `undefined`.
   */
  instance_token?: string;
}

/**
 * Shared normalization for any author-identity field, also used for locked_by
 * on import -- the one other caller-supplied string that becomes an author
 * column outside this resolver.
 * Returns the offending character on failure, never the value: the error can
 * reach an LLM-facing tool-error context, where echoing a hostile string back
 * gains nothing.
 * Refuses the empty string explicitly: the regex this replaced already did via
 * `+`, but a plain disallowed-character search over '' would silently return
 * ok:true.
 */
function normalizeAuthorIdentity(
  raw: string
): { ok: true; value: string } | { ok: false; code: "empty" } | { ok: false; code: "bad_char"; badChar: string } {
  if (raw.length === 0) return { ok: false, code: "empty" };
  const value = raw.toLowerCase();
  const badCharMatch = value.match(/[^a-z0-9:_-]/);
  if (badCharMatch) return { ok: false, code: "bad_char", badChar: badCharMatch[0]! };
  return { ok: true, value };
}

function resolveRoadmapAuthor(
  body: { by?: unknown; instance_token?: unknown },
  route: string
): RoadmapAuthor | { error: string; status: number } {
  const rawBy = typeof body.by === "string" ? body.by.trim() : "";
  if (!rawBy) return { error: "by (author peer_id) is required", status: 400 };

  // Normalized before any comparison, not just at the reserved-name check --
  // `by` is free text, so it never passes through the same format gate a real
  // peer_id does.
  // Rejects on shape (lowercase, then anything outside the allowed charset)
  // rather than only folding case: a homoglyph or invisible character could
  // still display as a reserved name to the operator while bypassing a
  // case-only check.
  const normalizedBy = normalizeAuthorIdentity(rawBy);
  if (!normalizedBy.ok) {
    log.warn(`${route}: refused an author claim with a character outside [a-z0-9:_-]`, {
      claimed_by: rawBy,
    });
    return {
      // Names the offending CHARACTER, not the value (reviewer NIT, card
      // ad6aa6ed): this text can reach an LLM via roadmapToolError, and the
      // caller already knows what it sent. `code === "empty"` is
      // unreachable here (rawBy already refused empty above) but handled
      // for exhaustiveness, not assumed away.
      error:
        normalizedBy.code === "empty"
          ? "author is empty"
          : `author contains a disallowed character '${normalizedBy.badChar}' -- only [a-z0-9:_-] allowed`,
      status: 400,
    };
  }
  const by = normalizedBy.value;

  // 'deck' names the operator, and `proven` is what walks the work-lock guard,
  // so this reserved-name check must run BEFORE the instance_token branch below
  // -- reversed, a peer registered with a reserved hostname could resolve to a
  // proven claim via its own real token and skip the signature entirely.
  // Routed through the approval-auth layer so it inherits the signature check,
  // nonce replay guard, and operation table in one move.
  // Keyed on the whole reserved set, not one literal, so a future reserved name
  // inherits the protection automatically.
  if (RESERVED_PEER_IDS.includes(by)) {
    // Card 1def56da: identity, not scope. This is a ROADMAP write; it does not
    // touch `pending_approvals` at all, and it needs only the signature check,
    // the nonce replay guard and the operation table -- which is exactly why it
    // was routed through the approval authenticator in the first place.
    const auth = approvalAuth.authenticateOperator(
      body as { auth?: ApprovalAuthProof } & Record<string, unknown>,
      "roadmap-write"
    );
    if (isAuthError(auth)) {
      log.warn(`${route}: refused an unsigned write claiming the reserved '${by}' author`, {
        reason: auth.error,
        status: auth.status,
      });
      const deckUpgradeHint = auth.status === 401 ? " A Deck older than this broker does not sign yet -- update it." : "";
      return {
        error: `author '${by}' is a reserved identity naming the operator: sign the write with the operator credential (${auth.error}).${deckUpgradeHint}`,
        status: auth.status,
      };
    }
    return { by, proven: true, operator_id: auth.operator_id };
  }

  const token = typeof body.instance_token === "string" ? body.instance_token.trim() : "";
  if (token) {
    if (isSentinelInstanceToken(token)) {
      log.warn(
        `${route}: refused a reserved sentinel instance_token (public constant, not a credential)`,
        { claimed_by: by }
      );
      return { error: "instance_token is a reserved sentinel", status: 403 };
    }
    // instance_token is the peers PRIMARY KEY, so this row is unambiguous.
    // group_id read alongside peer_id (card e344fa79): this is the one
    // lookup that can name the caller's OWN group unambiguously.
    const owner = db
      .query("SELECT peer_id, group_id FROM peers WHERE instance_token = ?")
      .get(token) as { peer_id: string; group_id: string } | null;
    if (!owner) {
      log.warn(`${route}: refused an unknown instance_token`, { claimed_by: by });
      return { error: "unknown instance_token", status: 401 };
    }
    // The resolved peer_id is checked too, not just the claimed one: a row
    // named after a reserved identity minted before that was blocked can still
    // exist in live databases, and this branch would otherwise hand it proven
    // authorship on the strength of its own token.
    if (RESERVED_PEER_IDS.includes(owner.peer_id)) {
      log.warn(`${route}: refused a token whose peer_id is a reserved identity`, {
        peer_id: owner.peer_id,
      });
      return {
        // Names the REMEDY, not just the refusal: this peer is legitimate (it
        // holds a real token) and is refused for its NAME alone, so a message
        // stopping at "reserved" reads as a breakage.
        //
        // The remedy is set_id, NOT re-registration, and the difference was
        // measured rather than assumed. Reconnecting cannot rename this peer:
        // resume is keyed on session_key and the dormant branch returns the
        // peer_id READ FROM THE ROW, so a legacy row named 'deck' comes back
        // named 'deck' with the same token. set_id refuses reserved names as a
        // TARGET, never as a source, so renaming AWAY from one is allowed.
        error: `peer_id '${owner.peer_id}' is a reserved identity and cannot author a roadmap write. This peer was registered before reserved names were refused: call set_id with a normal name (reconnecting will NOT rename it, the id is restored from the session row), then retry.`,
        status: 403,
      };
    }
    return { by: owner.peer_id, proven: true, group_id: owner.group_id, instance_token: token };
  }

  // Card 39c40571 LAYER 2: the one author layer 1 still took on faith.
  //
  // 'deck' names the operator, and its row carries a sentinel token, so the
  // check below reads it as "belongs to no real peer" and lets it through.
  // Any holder of the shared BROKER_TOKEN could therefore write as the human
  // and, through `proven`, walk the work-lock guard with force. The Deck now
  // SIGNS with the operator credential (Ed25519, operator_id = digest of the
  // public key, so it is self-certifying) and an unsigned claim is refused.
  //
  // No proof. Ask whether the claimed NAME belongs to a real peer -- deliberately
  // over every row rather than a `.get()`: one peer_id can exist in two groups
  // (two identities), and picking one of the two rows would answer at random.
  const rows = db
    .query("SELECT instance_token FROM peers WHERE peer_id = ?")
    .all(by) as { instance_token: string }[];
  if (rows.some((r) => !isSentinelInstanceToken(r.instance_token))) {
    log.warn(`${route}: refused an unproven write claiming a registered peer`, {
      claimed_by: by,
    });
    return {
      error: `author '${by}' is a registered peer -- prove it with its instance_token`,
      status: 401,
    };
  }
  return { by, proven: false };
}

/**
 * Card 15952e09: union a legacy singular filter with its plural counterpart,
 * deduped. `singular` may be `undefined` (no plural counterpart exists yet
 * for `effort`/`value`, so callers pass `undefined` there).
 */
function mergeEnumFilter<T extends string>(singular: T | undefined, plural: T[] | undefined): T[] {
  const out = new Set<T>();
  if (singular !== undefined) out.add(singular);
  if (plural) for (const v of plural) out.add(v);
  return [...out];
}

/** Array form of `badEnum`: true if any value in `values` is outside `allowed`. */
function invalidValues<T extends string>(values: readonly T[], allowed: readonly T[]): boolean {
  return values.some((v) => !allowed.includes(v));
}

/**
 * Card 15952e09, guard #3a: the caller's free-text `q` must never reach the
 * FTS5 MATCH expression by string concatenation. Split on whitespace, drop
 * tokens that are pure FTS5 punctuation once stripped of quotes, then wrap
 * each surviving token as its own quoted phrase (doubling internal `"`,
 * FTS5's own escaping rule) so it carries no operator meaning of its own
 * (`:`, `*`, `(`, `)`, `-`, bare AND/OR/NOT). Returns `[]` when nothing
 * survives, so the caller never emits `MATCH ''`.
 */
function tokenizeFtsQuery(raw: string): string[] {
  return raw
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.replace(/"/g, "").length > 0)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
}

/**
 * `q_deep` toggles the COLUMN FILTER of the query, not the table (decision
 * 3 on card 15952e09): title+description+tags by default, +rationale+context
 * when the caller opts in. Returns null when `q` has no searchable token.
 */
function buildFtsMatchExpr(q: string, deep: boolean): string | null {
  const tokens = tokenizeFtsQuery(q);
  if (tokens.length === 0) return null;
  const cols = deep ? "title description tags rationale context" : "title description tags";
  return `{${cols}} : (${tokens.join(" ")})`;
}

/**
 * Unconditionally includes archived cards' tags, unlike the facet counts
 * elsewhere which respect the caller's include_archived -- this list only backs
 * the 'unknown tag' error, and a tag surviving only on archived cards must not
 * read as unknown just because a request happened to exclude them.
 */
function projectExistingTags(projectKey: string): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT je.value AS value FROM roadmap_items t, json_each(t.tags) je
        WHERE t.project_key = ? ORDER BY value`
    )
    .all(projectKey) as { value: string }[];
  return rows.map((r) => r.value);
}

/**
 * Card 15952e09, decision 5: facets are counted over the REFERENCE set --
 * this project's items after `include_archived` alone, no other filter --
 * never over the caller's filtered result (a counter calculated on the
 * filtered result would fall to zero or to itself the moment a filter is
 * active). Fixed-enum dimensions always emit every enum value, zero-count
 * buckets included; `tags` is dynamic and lists only tags that occur.
 * `project_key` is repeated in every query below (guard #3b): none of these
 * queries touch the FTS table, but they must each re-assert project_key on
 * their own, the same discipline the FTS-joined query in handleRoadmapList
 * needs for the same reason.
 */
function computeRoadmapFacets(projectKey: string, includeArchived: boolean): RoadmapFacets {
  const archived = (prefix: string) => (includeArchived ? "" : ` AND ${prefix}status != 'archived'`);

  const referenceTotal = (
    db.query(`SELECT COUNT(*) AS n FROM roadmap_items WHERE project_key = ?${archived("")}`).get(projectKey) as {
      n: number;
    }
  ).n;

  function fixedFacet<T extends string>(column: string, allowed: readonly T[]): RoadmapFacetBucket[] {
    const rows = db
      .query(
        `SELECT ${column} AS value, COUNT(*) AS count FROM roadmap_items
          WHERE project_key = ?${archived("")} GROUP BY ${column}`
      )
      .all(projectKey) as { value: string; count: number }[];
    const counts = new Map(rows.map((r) => [r.value, r.count]));
    return allowed.map((value) => ({ value, count: counts.get(value) ?? 0 }));
  }

  const tags = (
    db
      .query(
        `SELECT je.value AS value, COUNT(DISTINCT t.id) AS count
           FROM roadmap_items t, json_each(t.tags) je
          WHERE t.project_key = ?${archived("t.")}
          GROUP BY je.value
         HAVING COUNT(DISTINCT t.id) >= 1
          ORDER BY value`
      )
      .all(projectKey) as { value: string; count: number }[]
  ).map((r) => ({ value: r.value, count: r.count }));

  return {
    kind: fixedFacet("kind", ROADMAP_KINDS),
    priority: fixedFacet("priority", ROADMAP_PRIORITIES),
    effort: fixedFacet("effort", ROADMAP_LEVELS),
    value: fixedFacet("value", ROADMAP_LEVELS),
    status: fixedFacet("status", ROADMAP_STATUSES),
    // GROUP BY triage also produces a NULL group; `fixedFacet`'s lookup keeps
    // only the five enum values, so never-triaged cards are counted in
    // `reference_total` and in no bucket. The UI reads the difference.
    triage: fixedFacet("triage", ROADMAP_TRIAGE_ROLES),
    tags,
    reference_total: referenceTotal,
  };
}

function handleRoadmapList(
  body: RoadmapListRequest
): RoadmapListResponse | { error: string; status: number } {
  if (!body.project_key || typeof body.project_key !== "string") {
    return { error: "project_key is required", status: 400 };
  }

  const kindsEff = mergeEnumFilter(body.kind, body.kinds);
  const statusesEff = mergeEnumFilter(body.status, body.statuses);
  const prioritiesEff = mergeEnumFilter(body.priority, body.priorities);
  const effortsEff = mergeEnumFilter<RoadmapLevel>(undefined, body.efforts);
  const valuesEff = mergeEnumFilter<RoadmapLevel>(undefined, body.values);
  const triagesEff = mergeEnumFilter<RoadmapTriage>(undefined, body.triages);
  const tagsEff = mergeEnumFilter(body.tag, body.tags);

  if (
    invalidValues(kindsEff, ROADMAP_KINDS) ||
    invalidValues(statusesEff, ROADMAP_STATUSES) ||
    invalidValues(prioritiesEff, ROADMAP_PRIORITIES) ||
    invalidValues(effortsEff, ROADMAP_LEVELS) ||
    invalidValues(valuesEff, ROADMAP_LEVELS) ||
    invalidValues(triagesEff, ROADMAP_TRIAGE_ROLES)
  ) {
    return { error: "invalid kind/status/priority/effort/value/triage filter", status: 400 };
  }

  let dateWindow: RoadmapDateWindow | null = null;
  if (body.date !== undefined) {
    const resolved = resolveRoadmapDateFilter(body.date, new Date());
    if (!resolved.ok) return { error: resolved.error, status: 400 };
    dateWindow = resolved.window;
  }

  const includeArchived = !!body.include_archived;

  // Unknown tag value is a 400, not a silent empty result -- a typo must not
  // read back as 'no such card'.
  // The reference set validated against is always the full project, archived
  // cards included, independent of this request's own include_archived.
  // Legacy singular `tag` gets the same 400 as plural `tags`: one engine, one
  // semantics.
  if (tagsEff.length > 0) {
    const existing = projectExistingTags(body.project_key);
    const unknown = tagsEff.filter((t) => !existing.includes(t));
    if (unknown.length > 0) {
      const known = existing.length > 0 ? existing.join(", ") : "(this project has no tags yet)";
      return {
        error: `unknown tag(s) ${unknown.map((t) => `'${t}'`).join(", ")} -- this project's tags are: ${known}`,
        status: 400,
      };
    }
  }

  const matchExpr = body.q ? buildFtsMatchExpr(body.q, !!body.q_deep) : null;

  // A card's short id lives in no FTS column, so a plain search for it only
  // matches cards that happen to mention it in text, not the card it actually
  // is.
  // An `id LIKE 'prefix%'` predicate is ORed alongside the FTS branch instead,
  // at a threshold of 4+ hex characters -- short enough to catch the short id,
  // long enough that an ordinary word rarely qualifies by accident.
  const qTrimmed = body.q?.trim();
  const idPrefix = qTrimmed && /^[0-9a-f]{4,}$/i.test(qTrimmed) ? qTrimmed : null;

  // The FTS table holds one row per card across all projects with no project
  // scoping of its own, so every FTS-joined query must re-assert project_key
  // itself or it leaks cards from other projects.
  let sql: string;
  const params: (string | number)[] = [];
  if (matchExpr && idPrefix) {
    // Both branches present: a text query that also happens to look like a
    // hex id prefix. bm25() ranking is dropped here (it requires the FTS
    // table joined directly, not via subquery) -- see the ORDER BY below.
    sql =
      "SELECT t.* FROM roadmap_items t WHERE t.project_key = ? AND (t.id LIKE ? OR t.rowid IN (SELECT rowid FROM roadmap_fts WHERE roadmap_fts MATCH ?))";
    params.push(body.project_key, `${idPrefix}%`, matchExpr);
  } else if (matchExpr) {
    sql =
      "SELECT t.* FROM roadmap_items t, roadmap_fts WHERE t.rowid = roadmap_fts.rowid AND roadmap_fts MATCH ? AND t.project_key = ?";
    params.push(matchExpr, body.project_key);
  } else if (idPrefix) {
    sql = "SELECT t.* FROM roadmap_items t WHERE t.project_key = ? AND t.id LIKE ?";
    params.push(body.project_key, `${idPrefix}%`);
  } else {
    sql = "SELECT t.* FROM roadmap_items t WHERE t.project_key = ?";
    params.push(body.project_key);
  }

  if (statusesEff.length > 0) {
    sql += ` AND t.status IN (${statusesEff.map(() => "?").join(", ")})`;
    params.push(...statusesEff);
  } else if (!includeArchived) {
    sql += " AND t.status != 'archived'";
  }
  if (kindsEff.length > 0) {
    sql += ` AND t.kind IN (${kindsEff.map(() => "?").join(", ")})`;
    params.push(...kindsEff);
  }
  if (prioritiesEff.length > 0) {
    sql += ` AND t.priority IN (${prioritiesEff.map(() => "?").join(", ")})`;
    params.push(...prioritiesEff);
  }
  if (effortsEff.length > 0) {
    sql += ` AND t.effort IN (${effortsEff.map(() => "?").join(", ")})`;
    params.push(...effortsEff);
  }
  if (valuesEff.length > 0) {
    sql += ` AND t.value IN (${valuesEff.map(() => "?").join(", ")})`;
    params.push(...valuesEff);
  }
  if (triagesEff.length > 0) {
    sql += ` AND t.triage IN (${triagesEff.map(() => "?").join(", ")})`;
    params.push(...triagesEff);
  }
  if (tagsEff.length > 0) {
    // Decision 4: tag lives in SQL (json_each), not a JS post-fetch filter --
    // one predicate engine, so bm25 ordering and every other filter compose
    // with it instead of a second engine silently dropping rows after the
    // fact.
    sql += ` AND EXISTS (SELECT 1 FROM json_each(t.tags) je WHERE je.value IN (${tagsEff
      .map(() => "?")
      .join(", ")}))`;
    params.push(...tagsEff);
  }
  // julianday, not a string compare: created_at is SQLite's `YYYY-MM-DD HH:MM:SS`
  // on create but may carry ISO from an import. An unknown date (NULL) yields
  // NULL here and matches no range.
  if (dateWindow?.sinceIso) {
    sql += ` AND julianday(t.${dateWindow.column}) >= julianday(?)`;
    params.push(dateWindow.sinceIso);
  }
  if (dateWindow?.beforeIso) {
    sql += ` AND julianday(t.${dateWindow.column}) < julianday(?)`;
    params.push(dateWindow.beforeIso);
  }

  // Only order by relevance when a text query was actually present -- never
  // change the existing order as a side effect of an unrelated filter.
  // bm25() ranking only holds when roadmap_fts is joined directly in FROM
  // (the matchExpr-only branch above); the combined branch queries it via a
  // subquery, so it falls back to the same stable order as the no-query case.
  sql += matchExpr && !idPrefix ? " ORDER BY bm25(roadmap_fts)" : " ORDER BY t.created_at, t.id";

  const items = (db.query(sql).all(...params) as RoadmapRow[]).map(publicRoadmapItem);

  const response: RoadmapListResponse = { items };
  if (body.with_facets) {
    response.facets = computeRoadmapFacets(body.project_key, includeArchived);
  }
  return response;
}

/**
 * Only a write that actually moves `queue` to a new value is refused, never a
 * client round-tripping its already-queued position on every save -- an
 * absolute check would 403 every later edit of an unrelated field once an
 * inactive card is queued.
 * Un-queuing is never refused: it is the safe direction, same as clearing a
 * lock is not a claim.
 */
function refusesInactiveQueue(
  storedInactive: boolean,
  storedQueue: number | null,
  nextQueue: number | null | undefined
): boolean {
  return storedInactive && nextQueue != null && nextQueue !== storedQueue;
}

function isTerminalStatus(status: RoadmapStatus): boolean {
  return status === "done" || status === "archived";
}

function queueForStatus(status: RoadmapStatus, queue: number | null): number | null {
  return isTerminalStatus(status) ? null : queue;
}

/**
 * The one place where the triage vocabulary and the MoSCoW one describe the
 * same fact: a card nobody will action. They are kept consistent by REFUSING
 * the contradiction, never by deriving one from the other -- a silent
 * derivation would move a field the caller did not name, and put in the
 * replication diff a change no one wrote.
 * Judged on the RESULTING card, so a patch carrying only one of the two is
 * still checked against the stored value of the other.
 * The implication runs ONE way: 'wontfix' demands `wont`, while a `wont` card
 * that nobody has triaged stays legal -- untriaged is a real state, and the
 * reverse implication would refuse every pre-existing wont card at its next
 * edit.
 */
function refusesTriageContradiction(
  nextTriage: RoadmapTriage | null,
  nextPriority: RoadmapPriority
): boolean {
  return nextTriage === "wontfix" && nextPriority !== "wont";
}

/**
 * `provenAuthor`: a caller that already verified the operator proof of this
 * very request (the atomic dispatch writes N cards under one proof) passes it.
 */
function handleRoadmapUpsert(
  body: RoadmapUpsertRequest,
  provenAuthor?: RoadmapAuthor,
  dispatching = false
): RoadmapUpsertResponse | { error: string; status: number; code?: LotRouteRefusal["code"] } {
  const author = provenAuthor ?? resolveRoadmapAuthor(body, "/roadmap/upsert");
  if ("error" in author) return author;
  const by = author.by;
  if (
    badEnum(body.kind, ROADMAP_KINDS) ||
    badEnum(body.priority, ROADMAP_PRIORITIES) ||
    badEnum(body.value, ROADMAP_LEVELS) ||
    badEnum(body.effort, ROADMAP_LEVELS) ||
    badEnum(body.status, ROADMAP_STATUSES)
  ) {
    return { error: "invalid kind/priority/value/effort/status", status: 400 };
  }
  // null is the legal "clear it" value, so it is normalised to undefined before
  // the enum check the way `directive` is; anything else must be a role.
  if (badEnum(body.triage ?? undefined, ROADMAP_TRIAGE_ROLES)) {
    return {
      error: `invalid triage (${ROADMAP_TRIAGE_ROLES.join("|")})`,
      status: 400,
    };
  }
  // Directive card fields (CT1). `directive` may be explicitly cleared (null);
  // any other non-enum value is rejected. target_peer_ids, when present, must be
  // an array (individual entries are sanitized by cleanPeerIds).
  if (badEnum(body.directive ?? undefined, DIRECTIVE_COMMANDS)) {
    return { error: "invalid directive (clear|compact|magic_compact)", status: 400 };
  }
  if (body.target_peer_ids !== undefined) {
    if (!Array.isArray(body.target_peer_ids)) {
      return { error: "target_peer_ids must be an array", status: 400 };
    }
    // Reject over the cap loudly rather than truncating silently (no-silent-
    // errors): the caller learns instead of some targets vanishing unnoticed.
    if (body.target_peer_ids.length > MAX_DIRECTIVE_TARGETS) {
      return {
        error: `too many target_peer_ids (max ${MAX_DIRECTIVE_TARGETS})`,
        status: 400,
      };
    }
  }
  // Queue position (PLAN C15): positive integer or null (= unqueued).
  if (body.queue !== undefined && body.queue !== null && !isValidQueueRank(body.queue)) {
    return { error: "queue must be a positive integer or null", status: 400 };
  }
  if (body.locked !== undefined && typeof body.locked !== "boolean") {
    return { error: "locked must be a boolean", status: 400 };
  }
  if (body.inactive !== undefined && typeof body.inactive !== "boolean") {
    return { error: "inactive must be a boolean", status: 400 };
  }
  if (
    body.expected_content_rev !== undefined &&
    (!Number.isSafeInteger(body.expected_content_rev) || body.expected_content_rev < 0)
  ) {
    return { error: "expected_content_rev must be a non-negative integer", status: 400 };
  }
  if (body.release !== undefined && typeof body.release !== "boolean") {
    return { error: "release must be a boolean", status: 400 };
  }
  const changeOriginError = changeOriginRefusal(
    body as unknown as Record<string, unknown>,
    author.operator_id !== undefined
  );
  if (changeOriginError) return { error: changeOriginError, status: 400 };

  if (body.id) {
    // Partial patch: omitted fields keep their value; project_key never moves.
    const existingRow = getRoadmapRow(body.id);
    if (!existingRow) return { error: "unknown roadmap item", status: 404 };
    const existing = rowToRoadmapItem(existingRow);
    const markedRelease = body.change_origin !== undefined;
    if (markedRelease && !(existing.locked && existing.status === "in_progress")) {
      return { error: "change_origin only releases a locked in_progress card", status: 400 };
    }
    const compareContentRevision = body.expected_content_rev !== undefined;

    // Card e344fa79: the caller's OWN group -- `undefined` (author.group_id
    // unresolved: an operator/deck-signed write, or an unproven claim with
    // no instance_token) compares as `null`, never as a wildcard match. See
    // matchesLockOwner's doc comment in shared/roadmap-lock.ts.
    const authorLockedGroup = author.group_id ?? null;

    // Work-lock resolution (PLAN K2), resolved ONCE, before the guard, so the
    // guard and the DB write below read the same answer instead of two
    // independent computations that can drift (card e7b364dc's original bug
    // shape). Pure function: shared/roadmap-lock.ts, no I/O, no Date.now().
    // release:true alone on a locked card (no explicit status, and not paired
    // with an explicit locked:true reclaim) means "let go" -- without this,
    // resolveRoadmapLock sees no status/locked delta at all and the release is
    // a silent no-op instead of an honoured one. Gated on existing.locked so
    // an unlocked, already-settled card (done, archived...) is never dragged
    // back to planned by a bystander's release:true.
    const releaseAlone =
      body.release === true && existing.locked && body.status === undefined && body.locked === undefined;
    const nextStatus: RoadmapStatus = releaseAlone ? "planned" : body.status ?? existing.status;
    const resolvedLock = resolveRoadmapLock(existing, nextStatus, body, by);

    // Inactive guards (card c33a5968), resolved right after the lock so both
    // read the same `resolvedLock`/`nextStatus` the write below will use.
    // `existing.inactive`/`existing.status`/`existing.locked` (the STORED,
    // pre-write values) are deliberately used for the arbitration guard
    // below, never the `next*` counterparts -- a single request that both
    // clears `inactive` and claims the card in the same call must still be
    // refused (see refusesInactiveClaim's doc comment, delta form).
    const nextInactive = body.inactive !== undefined ? body.inactive : existing.inactive;
    // Checked via the resolved operator_id, not a name comparison against
    // 'deck' -- equivalent today, but operator_id stays correct if a future
    // signed path is ever added without populating it, where a name-based check
    // would silently start accepting an unsigned toggle.
    if (refusesInactiveToggle(existing.inactive, nextInactive, author.operator_id !== undefined)) {
      return { error: "toggling inactive requires an operator-signed write", status: 403 };
    }
    if (
      refusesInactiveClaim(existing.inactive, existing.status, existing.locked, nextStatus, resolvedLock.locked)
    ) {
      return {
        error: "item is inactive -- clear inactive before moving it to in_progress",
        status: 403,
      };
    }
    // Uses the stored pre-write value, not the incoming one -- a single request
    // that both clears `inactive` and sets `queue` still reads the stored
    // inactive=true and is refused.
    if (refusesInactiveQueue(existing.inactive, existing.queue, body.queue)) {
      return {
        error: "item is inactive -- clear inactive before queuing it",
        status: 403,
      };
    }

    // The values this write would store, resolved once for the guard below and the write.
    const nextKind = body.kind ?? existing.kind;
    const nextDirective: RoadmapDirective | null =
      nextKind === "directive" ? ((body.directive ?? existing.directive) ?? null) : null;
    const nextTargets =
      nextKind !== "directive"
        ? []
        : body.target_peer_ids !== undefined
          ? cleanPeerIds(body.target_peer_ids)
          : existing.target_peer_ids;
    const patchDependsOn = cleanList(body.depends_on);
    const nextDependsOn =
      patchDependsOn === null
        ? null
        : resolveDependsOn(patchDependsOn, existing.project_key, existing.id, existing.depends_on);

    // Lot execution guard, ahead of the work-lock guard so that neither force
    // nor the operator name walks past it. An agent restating in_progress is a
    // claim; the operator's editor resends the stored status with a text edit.
    // Directive, targets and dependencies are guarded like the status; priority, value, effort, triage, tags and texts steer no running execution.
    const takesClaim =
      body.locked === true ||
      (nextStatus === "in_progress" && existing.status !== "in_progress") ||
      (resolvedLock.locked && !existing.locked) ||
      (author.operator_id === undefined && body.status === "in_progress");
    const changesWork =
      nextStatus !== existing.status ||
      resolvedLock.locked !== existing.locked ||
      resolvedLock.lockedBy !== existing.locked_by ||
      nextInactive !== existing.inactive ||
      (body.kind !== undefined && body.kind !== existing.kind) ||
      nextDirective !== existing.directive ||
      JSON.stringify(nextTargets) !== JSON.stringify(existing.target_peer_ids) ||
      (nextDependsOn !== null &&
        "ids" in nextDependsOn &&
        JSON.stringify(nextDependsOn.ids) !== JSON.stringify(existing.depends_on)) ||
      body.release === true;
    if (takesClaim || changesWork) {
      const lotRefusal = beginOrContinueExecution(
        existing,
        lotExecutionSubject(author, body),
        takesClaim ? "claim" : "change",
        "/roadmap/upsert"
      );
      if (lotRefusal) return lotRefusal;
    }

    // Lock guard (PLAN K2): while an agent holds the work-lock, only the owner
    // or the operator ('deck') may write the item's status or claim the lock
    // (a same-status in_progress write IS a claim attempt). Other writes
    // (context enrichment, tags...) stay open to everyone, and keep the lock.
    // Card e344fa79: the OWNER check is a (peer_id, group) pair, not a bare
    // peer_id -- `by !== existing.locked_by` alone let a legitimately-
    // registered homonym peer in a DIFFERENT group satisfy this guard,
    // since peer_id is unique only per group. See matchesLockOwner.
    const ownerMatches = matchesLockOwner(existing.locked_by, existing.locked_group, by, authorLockedGroup);
    if (
      existing.locked &&
      // Checks whether the resolved lock outcome actually differs from the
      // existing row, rather than enumerating body field names that might move
      // the lock -- an enumerated list needs manual upkeep for every new field
      // and silently misses one.
      // The status field must survive on its own: a same-status write from an
      // intruder resolves to zero delta yet is still an attempted claim.
      // A same-string peer_id homonym sending a bare `locked: true` resolves
      // lockedBy to the SAME string as the existing row (identical peer_id,
      // different group), so the two string comparisons above see zero delta
      // -- `claimed` combined with the group-aware owner check catches the
      // identity change they miss.
      (body.status !== undefined ||
        resolvedLock.locked !== existing.locked ||
        resolvedLock.lockedBy !== existing.locked_by ||
        (resolvedLock.claimed && !ownerMatches)) &&
      !ownerMatches &&
      by !== "deck"
    ) {
      // release always needs a same-group scope. Force does too for an ordinary
      // peer, while a signed operator has no group identity and bypasses it below.
      const sameGroupScope = matchesLockScope(existing.locked_group, authorLockedGroup);
      const defaultLockedMessage = `item is locked by '${existing.locked_by}' (actively working on it) -- pick another item, or pass force:true if you are certain`;
      // A row with no locked_group recorded is not known to be in a
      // "different" group -- matchesLockScope only fails closed on it, it
      // never confirms a mismatch, so the message must not claim one.
      const groupBoundaryMessage =
        existing.locked_group === null
          ? `item is locked by '${existing.locked_by}' with no group recorded -- force and release cannot verify a match and are refused`
          : `item is locked by '${existing.locked_by}' in a different group -- force and release do not cross groups`;
      const operatorReleaseBoundaryMessage =
        existing.locked_group === null
          ? `item is locked by '${existing.locked_by}' with no group recorded -- release cannot verify a group match and is refused; a signed operator may use force:true`
          : `item is locked by '${existing.locked_by}' in a different group -- release does not cross groups; a signed operator may use force:true`;
      if (body.release === true) {
        if (!sameGroupScope) {
          return {
            error: author.operator_id !== undefined ? operatorReleaseBoundaryMessage : groupBoundaryMessage,
            status: 409,
          };
        }
        // A release changes custody, never a card's fate -- it may hand the
        // card back (planned) or on (in_progress), never close or archive it
        // out from under its owner.
        if (nextStatus !== "planned" && nextStatus !== "in_progress") {
          return {
            error: `release only accepts a target status of planned or in_progress, not '${nextStatus}' -- a release changes custody, it never closes or archives the card`,
            status: 409,
          };
        }
      } else if (body.force === true) {
        // An operator credential carries no group to compare, so force is not scope-restricted for it.
        if (author.operator_id !== undefined) {
          // bypassed
        } else if (!author.proven) {
          return { error: defaultLockedMessage, status: 409 };
        } else if (!sameGroupScope) {
          return { error: groupBoundaryMessage, status: 409 };
        }
      } else {
        return { error: defaultLockedMessage, status: 409 };
      }
    }

    // Card bc0ccb17: same parked-archive guard as handleRoadmapArchive. Upsert
    // can also drive a card to status='archived' directly (RoadmapStatus
    // enum includes it, and the write below stamps deleted_at exactly like
    // /roadmap/archive does) -- without this check that second path bypassed
    // the guard entirely, a disguised fail-open of the same protection
    // archive() already enforces. Checked on `nextStatus`, not on a
    // from-not-archived transition, so a parked card re-saved with
    // status='archived' stays refused on every call, not only the first.
    if (
      nextStatus === "archived" &&
      refusesParkedArchive(
        existing.lock_parked_by,
        existing.lock_parked_at,
        new Date().toISOString(),
        LOCK_PARK_TTL_SEC,
        author.operator_id
      )
    ) {
      return {
        error: `item is parked by '${existing.lock_parked_by}' -- cannot archive`,
        status: 409,
      };
    }

    // Directive coherence (CT1): a 'directive' item must carry a valid command;
    // any other kind must not. Fields resolve against the existing row on patch.
    if (nextKind === "directive") {
      if (!nextDirective || !DIRECTIVE_COMMANDS.includes(nextDirective)) {
        return {
          error: "kind 'directive' requires a directive (clear|compact|magic_compact)",
          status: 400,
        };
      }
    } else if (body.directive != null) {
      return { error: "directive is only valid for kind 'directive'", status: 400 };
    }

    const updateTitleRefusal = body.title !== undefined ? roadmapTitleRefusal(body.title.trim()) : null;
    if (updateTitleRefusal) return { error: updateTitleRefusal, status: 400 };
    if (nextDependsOn && "error" in nextDependsOn) return nextDependsOn;

    // A client that predates lots reads a named lot's rank as null and may send it back with its write.
    // A dispatch means it: the sent card leaves its lot's queue.
    const ignoresNullRank =
      !dispatching &&
      isNamedRoadmapLot(existing.lot_id) &&
      body.queue === null &&
      existing.queue !== null &&
      !isTerminalStatus(nextStatus);

    const next: RoadmapItem = {
      ...existing,
      kind: nextKind,
      title: body.title !== undefined ? body.title.trim() : existing.title,
      description: body.description ?? existing.description,
      rationale: body.rationale ?? existing.rationale,
      context: body.context ?? existing.context,
      priority: body.priority ?? existing.priority,
      value: body.value ?? existing.value,
      effort: body.effort ?? existing.effort,
      status: nextStatus,
      // `triage` in the body always decides, including an explicit null that
      // sends the card back to untriaged; only its absence keeps the stored
      // role.
      triage: body.triage !== undefined ? body.triage : existing.triage,
      tags: cleanList(body.tags) ?? existing.tags,
      depends_on: nextDependsOn?.ids ?? existing.depends_on,
      directive: nextDirective,
      target_peer_ids: nextTargets,
      queue: queueForStatus(nextStatus, body.queue !== undefined && !ignoresNullRank ? body.queue : existing.queue),
      updated_by: by,
      inactive: nextInactive,
    };
    if (!next.title) return { error: "title cannot be empty", status: 400 };
    if (isNamedRoadmapLot(existing.lot_id) && next.queue !== null && next.queue !== existing.queue) {
      return { error: namedLotRankRefusal(body.id), status: 400 };
    }
    if (isNamedRoadmapLot(existing.lot_id) && next.kind === "directive" && existing.kind !== "directive") {
      return {
        error: `item '${body.id}' belongs to a named lot -- it cannot become a directive`,
        status: 400,
        code: "lot_directive",
      };
    }
    const nextLotId = lotForRank(existing.lot_id, next.queue);
    if (refusesTriageContradiction(next.triage, next.priority)) {
      return {
        error: "triage 'wontfix' contradicts priority -- set priority to 'wont' or pick another triage",
        status: 400,
      };
    }

    // Reuses the same lock resolution computed earlier rather than resolving a
    // second time -- two separate reads of the body drifting apart is what
    // produced the original bug this closes.
    // Keys on whether the write actually claimed the lock, not a
    // same-owner-name comparison: a name match reads true on an ordinary
    // third-party write too, which stamped that writer's own group onto
    // locked_group even though nobody reclaimed the lock.
    const keptLockedAt = resolveKeptLockedAt(resolvedLock, existing.locked_at);
    const nextLockedGroup = resolveLockedGroup(resolvedLock, existing.locked_group, authorLockedGroup);
    // Card 4441e883, mecanisme B: same claimed-only discipline, one column
    // over -- see resolveLockedByToken's doc comment in shared/roadmap-lock.ts.
    const nextLockedByToken = resolveLockedByToken(resolvedLock, existingRow.locked_by_token, author.instance_token);
    // The park is scoped to the operator who parked it -- a separate question
    // from the peer-lock reclaim above.
    // It survives every write except the same operator reversing their own
    // park, or the park having already expired.
    const parkOwnerIsAuthor =
      existing.lock_parked_by !== null && author.operator_id === existing.lock_parked_by;
    const parkStillLive = isParked(existing.lock_parked_at, new Date().toISOString(), LOCK_PARK_TTL_SEC);
    const keptParkedAt = parkOwnerIsAuthor || !parkStillLive ? null : existing.lock_parked_at;
    const keptParkedBy = parkOwnerIsAuthor || !parkStillLive ? null : existing.lock_parked_by;

    // `next.deleted_at` is still the stored value here: the SQL below stamps or
    // clears it from the status, so the comparison mirrors that rule.
    const contentDate =
      body.change_origin !== undefined
        ? existing.content_updated_at
        : contentDateAfterWrite(
            pickSyncContent(existing),
            pickSyncContent({ ...next, deleted_at: nextStatus === "archived" ? (existing.deleted_at ?? "archived") : null }),
            existing.content_updated_at,
            new Date().toISOString()
          );

    // A status change away from 'archived' restores the item (clears the soft
    // delete); archiving through upsert stamps it like /roadmap/archive does.
    //
    // operator_id (card edefff05): COALESCE(?, operator_id) so a write NOT
    // signed by the operator (author.operator_id undefined -> bound NULL)
    // preserves whatever the last SIGNED write recorded, instead of erasing
    // it -- the column means "last operator to sign a write", and an
    // ordinary agent's write does not un-happen that fact.
    const runUpdate = () => db.run(
      `UPDATE roadmap_items SET
         kind = ?, title = ?, description = ?, rationale = ?, context = ?, priority = ?,
         value = ?, effort = ?, status = ?, triage = ?, tags = ?, depends_on = ?, queue = ?, lot_id = ?,
         directive = ?, target_peer_ids = ?,
         locked = ?, locked_by = ?, locked_group = ?, locked_by_token = ?,
         locked_at = CASE WHEN ? = 0 THEN NULL ELSE COALESCE(?, datetime('now')) END,
         operator_id = COALESCE(?, operator_id),
         inactive = ?,
         lock_parked_at = ?, lock_parked_by = ?,
         content_updated_at = ?,
         updated_by = ?, updated_at = datetime('now'),
         deleted_at = CASE
           WHEN ? = 'archived' THEN COALESCE(deleted_at, datetime('now'))
           ELSE NULL
         END
       WHERE id = ?${compareContentRevision ? " AND content_rev = ?" : ""}`,
      [
        next.kind,
        next.title,
        next.description,
        next.rationale,
        next.context,
        next.priority,
        next.value,
        next.effort,
        next.status,
        next.triage,
        JSON.stringify(next.tags),
        JSON.stringify(next.depends_on),
        next.queue,
        nextLotId,
        next.directive,
        JSON.stringify(next.target_peer_ids),
        resolvedLock.locked ? 1 : 0,
        resolvedLock.lockedBy,
        nextLockedGroup,
        nextLockedByToken,
        resolvedLock.locked ? 1 : 0,
        keptLockedAt,
        author.operator_id ?? null,
        next.inactive ? 1 : 0,
        keptParkedAt,
        keptParkedBy,
        contentDate,
        next.updated_by,
        next.status,
        body.id!,
        ...(compareContentRevision ? [body.expected_content_rev!] : []),
      ]
    );
    // A terminal status leaves the queue by the content push, which the upstream
    // clears on its own: a `remove` for it would be refused as not queued.
    const movesRank =
      BROKER_MODE === "replica" && next.queue !== existing.queue && !isTerminalStatus(next.status);
    // Journaled, this card would make the upstream refuse the whole queue entry, healthy moves included.
    if (movesRank && next.queue !== null && terminalForQueue({ ...existingRow, status: next.status })) {
      return {
        error: `item '${body.id}' is in conflict and the upstream closed it -- resolve the conflict before queuing it`,
        status: 409,
      };
    }
    const entersWave =
      next.queue !== existing.queue || (next.kind === "directive" && existing.kind !== "directive");
    const waveRefusal = entersWave
      ? directiveWaveRefusal(existing.project_key, body.id!, next.kind, next.queue)
      : null;
    if (waveRefusal !== null) return { error: waveRefusal, status: 400 };
    const write = db.transaction(() => {
      const queueBefore = movesRank ? queueRowsOf(existing.project_key) : [];
      const written = runUpdate();
      if (movesRank && written.changes > 0) journalRankMove(existing.project_key, queueBefore, body.id!, next.queue);
      if (BROKER_MODE === "replica" && isTerminalStatus(next.status) && written.changes > 0) {
        unnameTerminalCard(existing.project_key, body.id!);
      }
      drainLotPendingFacts();
      return written;
    })();
    if (compareContentRevision && write.changes === 0) {
      return {
        error: formatRoadmapStaleSaveError("the card changed since it was opened; reload it before saving again"),
        status: 409,
      };
    }
    if (ignoresNullRank) log.warn(`/roadmap/upsert: ${namedLotRankRefusal(body.id)}, queue:null ignored`);
    // The lock this write leaves behind is a LOCAL one: this route never sets a
    // relay, so a card that was dropped or handed to another holder keeps
    // neither the relay pointer nor the contest raised against the holder that
    // is gone -- contestation is defined against a HOLDER, so the annotation
    // outliving one is a hold nobody disputes any more, mirrored by every
    // replica on every pull. The two are cleared together, whichever of them
    // the card carried: a natively-held card is contestable and never relayed.
    // Written only when there IS something to clear, so an ordinary edit does
    // not version the row -- and `rev` is the pull cursor, so a needless bump
    // republishes the card to every replica.
    // Read from the ROW: the public item this handler works with does not carry
    // the replication columns, and must not start to.
    // Never on a replica: there both columns are UPSTREAM state that the
    // replication pass owns. `lock_relay` is never written on a replica at all,
    // and `lock_contested_by` is a mirror of what the upstream holds -- a local
    // write clearing it would flap until the next page put it back, and would
    // version the row for nothing in between.
    const afterWrite = getRoadmapRow(body.id);
    const carriesLockRelayState =
      (afterWrite?.lock_relay ?? null) !== null ||
      parseStringList(afterWrite?.lock_contested_by ?? null).length > 0;
    if (
      BROKER_MODE !== "replica" &&
      carriesLockRelayState &&
      !(resolvedLock.locked && resolvedLock.lockedBy === existing.locked_by)
    ) {
      db.run(`UPDATE roadmap_items SET ${CLEAR_LOCK_RELAY_SET} WHERE id = ?`, [body.id]);
    }
    return upsertResponse(body.id, author);
  }

  // Create.
  const rawCreateProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawCreateProjectKey) return { error: "project_key is required", status: 400 };
  // A refusal, not a silent trim: trimming a caller-declared project_key would
  // store a different key than the one the caller believes it used.
  const createProjectKeyCheck = validateProjectKey(rawCreateProjectKey);
  if (!createProjectKeyCheck.ok) {
    return { error: `project_key is invalid (${createProjectKeyCheck.reason})`, status: 400 };
  }
  const createCaseRefusal = projectKeyCaseRefusal(rawCreateProjectKey);
  if (createCaseRefusal) return { error: createCaseRefusal, status: 400 };
  const projectKey = rawCreateProjectKey;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) return { error: "title is required", status: 400 };
  const createTitleRefusal = roadmapTitleRefusal(title);
  if (createTitleRefusal) return { error: createTitleRefusal, status: 400 };
  if (body.status === "archived") {
    return { error: "cannot create an item directly archived", status: 400 };
  }

  // An item born in_progress from an agent is locked from the start (PLAN K2).
  const createStatus = body.status ?? "idea";
  const createLocked =
    createStatus === "in_progress" && (body.locked === true || (body.locked !== false && by !== "deck"));

  // Inactive guards (card c33a5968): a row can be BORN locked=1 (above), so it
  // can equally be born inactive -- reuse the same predicates as the patch
  // path, with `false` standing in for "no prior stored value" (a virgin
  // row). `"idea"`/`false` stand in for `existingStatus`/`existingLocked` in
  // the delta form: any non-in_progress status works as the sentinel, since
  // a virgin row never had a prior in_progress/locked claim to delta against
  // -- so the delta collapses to the same absolute check the create path
  // always needed.
  const createInactive = body.inactive === true;
  if (refusesInactiveToggle(false, createInactive, author.operator_id !== undefined)) {
    return { error: "toggling inactive requires an operator-signed write", status: 403 };
  }
  if (refusesInactiveClaim(createInactive, "idea", false, createStatus, createLocked)) {
    return {
      error: "item is inactive -- clear inactive before creating it in_progress",
      status: 403,
    };
  }

  // Directive coherence (CT1), create path.
  const createKind = body.kind ?? "feature";
  let createDirective: RoadmapDirective | null = null;
  let createTargets: string[] = [];
  if (createKind === "directive") {
    createDirective = body.directive ?? null;
    if (!createDirective || !DIRECTIVE_COMMANDS.includes(createDirective)) {
      return {
        error: "kind 'directive' requires a directive (clear|compact|magic_compact)",
        status: 400,
      };
    }
    createTargets = cleanPeerIds(body.target_peer_ids);
  } else if (body.directive != null) {
    return { error: "directive is only valid for kind 'directive'", status: 400 };
  }

  // Card e344fa79: a card born locked stamps the creating author's own
  // group alongside locked_by, the same value every claim site stores.
  const createLockedGroup = createLocked ? (author.group_id ?? null) : null;
  // Card 4441e883, mecanisme B: same discipline, one column over -- NULL
  // unless the creating author's OWN instance_token was proven (see
  // RoadmapRow.locked_by_token's doc comment; never derived from `by`).
  const createLockedByToken = createLocked ? (author.instance_token ?? null) : null;

  const createTriage = body.triage ?? null;
  const createPriority = body.priority ?? "could";
  if (refusesTriageContradiction(createTriage, createPriority)) {
    return {
      error: "triage 'wontfix' contradicts priority -- set priority to 'wont' or pick another triage",
      status: 400,
    };
  }
  const createDependsOn = resolveDependsOn(cleanList(body.depends_on) ?? [], projectKey, null, []);
  if ("error" in createDependsOn) return createDependsOn;

  const id = randomUUID();
  const runInsert = () => db.run(
    `INSERT INTO roadmap_items
       (id, project_key, kind, title, description, rationale, context, priority, value,
        effort, status, triage, tags, depends_on, created_by, updated_by,
        created_at, updated_at, deleted_at, queue, lot_id, directive, target_peer_ids, locked, locked_by, locked_group,
        locked_by_token, locked_at, operator_id, inactive, lock_parked_at, lock_parked_by, content_updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), NULL, ?, ?, ?, ?, ?, ?, ?, ?,
             CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END, ?, ?, NULL, NULL, ?)`,
    [
      id,
      projectKey,
      createKind,
      title,
      body.description ?? "",
      body.rationale ?? "",
      body.context ?? "",
      createPriority,
      body.value ?? "medium",
      body.effort ?? "medium",
      createStatus,
      createTriage,
      JSON.stringify(cleanList(body.tags) ?? []),
      JSON.stringify(createDependsOn.ids),
      by,
      by,
      queueForStatus(createStatus, body.queue ?? null),
      lotForRank(null, queueForStatus(createStatus, body.queue ?? null)),
      createDirective,
      JSON.stringify(createTargets),
      createLocked ? 1 : 0,
      createLocked ? by : null,
      createLockedGroup,
      createLockedByToken,
      createLocked ? 1 : 0,
      author.operator_id ?? null,
      createInactive ? 1 : 0,
      new Date().toISOString(),
    ]
  );
  const createdRank = queueForStatus(createStatus, body.queue ?? null);
  const createWaveRefusal = directiveWaveRefusal(projectKey, id, createKind, createdRank);
  if (createWaveRefusal !== null) return { error: createWaveRefusal, status: 400 };
  db.transaction(() => {
    const queueBefore = BROKER_MODE === "replica" && createdRank !== null ? queueRowsOf(projectKey) : [];
    runInsert();
    if (BROKER_MODE === "replica" && createdRank !== null) journalRankMove(projectKey, queueBefore, id, createdRank);
  })();
  return upsertResponse(id, author);
}

// Card c33a5968: no inactive guard here, deliberately -- this handler forces
// status='archived' and clears `locked`, so it structurally never moves a
// card toward in_progress/locked; archiving an inactive card is a legitimate
// operation, not a claim.
function handleRoadmapArchive(
  body: RoadmapArchiveRequest
): RoadmapArchiveResponse | { error: string; status: number } {
  const author = resolveRoadmapAuthor(body, "/roadmap/archive");
  if ("error" in author) return author;
  const by = author.by;
  if (!body.id) return { error: "id is required", status: 400 };
  const existing = getRoadmapItem(body.id);
  if (!existing) return { error: "unknown roadmap item", status: 404 };

  const lotRefusal = beginOrContinueExecution(existing, lotExecutionSubject(author), "change", "/roadmap/archive");
  if (lotRefusal) return lotRefusal;

  // Card e344fa79: same discipline as handleRoadmapUpsert's guard.
  const authorLockedGroup = author.group_id ?? null;

  // Same lock guard as upsert (PLAN K2): archiving is a status change.
  if (
    existing.locked &&
    !matchesLockOwner(existing.locked_by, existing.locked_group, by, authorLockedGroup) &&
    by !== "deck"
  ) {
    return {
      error: `item is locked by '${existing.locked_by}' (actively working on it) -- cannot archive`,
      status: 409,
    };
  }

  // Card aaf4537d: a parked card is the pause-stop operator's own decision --
  // refuse an archive coming from anyone else (or from an unproven write)
  // while the park is still live. See refusesParkedArchive's doc comment in
  // shared/roadmap-lock.ts for why this compares author.operator_id, never
  // `by`.
  if (
    refusesParkedArchive(
      existing.lock_parked_by,
      existing.lock_parked_at,
      new Date().toISOString(),
      LOCK_PARK_TTL_SEC,
      author.operator_id
    )
  ) {
    return {
      error: `item is parked by '${existing.lock_parked_by}' -- cannot archive`,
      status: 409,
    };
  }

  db.transaction(() => {
    db.run(
      `UPDATE roadmap_items SET
         status = 'archived',
         queue = NULL,
         deleted_at = COALESCE(deleted_at, datetime('now')),
         ${CLEAR_LOCK_SET},
         operator_id = COALESCE(?, operator_id),
         lock_parked_at = NULL, lock_parked_by = NULL, ${CLEAR_LOCK_RELAY_SET},
         content_updated_at = CASE WHEN status = 'archived' AND deleted_at IS NOT NULL THEN content_updated_at ELSE ? END,
         updated_by = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [author.operator_id ?? null, new Date().toISOString(), by, body.id]
    );
    drainLotPendingFacts();
  })();
  if (BROKER_MODE === "replica") unnameTerminalCard(existing.project_key, body.id);
  return { item: getRoadmapItem(body.id)! };
}

/** A park or release moves every card a peer holds, so one refused card refuses that peer. */
function lotRefusesLockedCards(
  projectKey: string,
  peerId: string,
  subject: LotExecutionSubject,
  route: string
): boolean {
  const cards = db
    .query("SELECT id, project_key, lot_id FROM roadmap_items WHERE locked = 1 AND project_key = ? AND locked_by = ?")
    .all(projectKey, peerId) as { id: string; project_key: string; lot_id: string | null }[];
  return cards.some((card) => beginOrContinueExecution(card, subject, "change", route) !== null);
}

/**
 * Operator-gated unconditionally, not just when the author is a reserved name
 * -- this route acts on other agents' locks by construction, since a peer never
 * parks its own.
 * lock_parked_by is always the operator's own id, never the claimed author or
 * the target peer_id.
 * A peer_id holding no lock is a silent no-op, not a failure -- most pause
 * targets simply hold none.
 * No inactive guard (card c33a5968): this handler only ever writes the park
 * fields, never status or locked, so it cannot claim a card.
 */
function handleRoadmapLockPark(
  body: RoadmapLockParkRequest
): RoadmapLockParkResponse | { error: string; status: number } {
  const author = resolveRoadmapAuthor(body, "/roadmap/lock-park");
  if ("error" in author) return author;
  if (author.operator_id === undefined) {
    return { error: "lock-park requires an operator-signed write", status: 403 };
  }
  const rawLockParkProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawLockParkProjectKey) return { error: "project_key is required", status: 400 };
  // Refused, not trimmed: this scopes an UPDATE, not a read filter, so a
  // silently trimmed key here would drift from what is actually stored.
  const lockParkProjectKeyCheck = validateProjectKey(rawLockParkProjectKey);
  if (!lockParkProjectKeyCheck.ok) {
    return { error: `project_key is invalid (${lockParkProjectKeyCheck.reason})`, status: 400 };
  }
  const projectKey = rawLockParkProjectKey;
  if (!Array.isArray(body.peer_ids) || body.peer_ids.length === 0) {
    return { error: "peer_ids must be a non-empty array", status: 400 };
  }
  if (body.peer_ids.length > LOCK_BATCH_MAX_TARGETS) {
    return { error: `too many peer_ids (max ${LOCK_BATCH_MAX_TARGETS})`, status: 400 };
  }

  const parked: string[] = [];
  const failed: string[] = [];
  for (const peerId of cleanPeerIds(body.peer_ids, LOCK_BATCH_MAX_TARGETS)) {
    try {
      // Reads the row before the UPDATE: an unconditional WHERE would let a
      // second operator silently re-park (and later archive) a card another
      // operator already parked, since a zero-rows-changed result alone can't
      // distinguish 'nothing to park' from 'refused, foreign park'.
      const row = db
        .query(
          `SELECT lock_parked_by FROM roadmap_items WHERE locked = 1 AND project_key = ? AND locked_by = ?`
        )
        .get(projectKey, peerId) as { lock_parked_by: string | null } | null;
      if (!row) continue;
      if (row.lock_parked_by !== null && row.lock_parked_by !== author.operator_id) {
        failed.push(peerId);
        continue;
      }
      if (lotRefusesLockedCards(projectKey, peerId, lotExecutionSubject(author), "/roadmap/lock-park")) {
        failed.push(peerId);
        continue;
      }
      // Card aaf4537d, round-3 review: write an ISO timestamp (with 'Z'),
      // not SQLite's bare datetime('now') -- a naive "YYYY-MM-DD HH:MM:SS"
      // string has no timezone marker, and isParked's Date.parse() then
      // reads it as LOCAL time (V8 behaviour), silently shrinking the park
      // by the host's UTC offset. releaseStaleLocks's SQL sweep (clause 3)
      // bites on this ISO form exactly as it did on the bare form -- SQLite
      // datetime() comparisons parse both.
      const parkedAtIso = new Date().toISOString();
      // The UPDATE's WHERE repeats the same park-owner condition as the
      // SELECT above, for the same reason lock-release's own repeated
      // predicate does (see that route's comment): this function is
      // synchronous end to end (no `await` in its body, bun:sqlite bindings
      // are sync), so the repeat is not a live defense against a race that
      // exists today, only a guard against a future regression that adds one.
      const res = db.run(
        `UPDATE roadmap_items SET
           lock_parked_at = ?, lock_parked_by = ?,
           updated_by = ?, updated_at = datetime('now')
         WHERE locked = 1 AND project_key = ? AND locked_by = ?
           AND (lock_parked_by IS NULL OR lock_parked_by = ?)`,
        [parkedAtIso, author.operator_id, author.by, projectKey, peerId, author.operator_id]
      );
      if (res.changes > 0) parked.push(peerId);
    } catch (e) {
      failed.push(peerId);
      log.error(`/roadmap/lock-park: park failed for peer '${peerId}'`, e);
    }
  }
  return { parked, failed };
}

/**
 * Releases outright -- lock, park, and in-progress status all cleared -- the
 * same end state as the stale-lock sweep, so an agent this action just stopped
 * doesn't keep the card claimed.
 * A row parked by a DIFFERENT operator is refused rather than released:
 * releasing it would silently clear the park owner and let that operator
 * archive around the parked-archive guard.
 * A row merely locked, never parked, stays releasable by any operator-proven
 * write.
 * No inactive guard (card c33a5968): this handler only ever decreases a
 * claim, so releasing a lock on an inactive card is legitimate.
 */
function handleRoadmapLockRelease(
  body: RoadmapLockReleaseRequest
): RoadmapLockReleaseResponse | { error: string; status: number } {
  const author = resolveRoadmapAuthor(body, "/roadmap/lock-release");
  if ("error" in author) return author;
  if (author.operator_id === undefined) {
    return { error: "lock-release requires an operator-signed write", status: 403 };
  }
  const rawLockReleaseProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawLockReleaseProjectKey) return { error: "project_key is required", status: 400 };
  // Refused, not trimmed: this handler scopes an UPDATE by project_key, and a
  // silently trimmed value here would let the same caller-declared string be
  // accepted where another route would refuse it.
  const lockReleaseProjectKeyCheck = validateProjectKey(rawLockReleaseProjectKey);
  if (!lockReleaseProjectKeyCheck.ok) {
    return { error: `project_key is invalid (${lockReleaseProjectKeyCheck.reason})`, status: 400 };
  }
  const projectKey = rawLockReleaseProjectKey;
  if (!Array.isArray(body.peer_ids) || body.peer_ids.length === 0) {
    return { error: "peer_ids must be a non-empty array", status: 400 };
  }
  if (body.peer_ids.length > LOCK_BATCH_MAX_TARGETS) {
    return { error: `too many peer_ids (max ${LOCK_BATCH_MAX_TARGETS})`, status: 400 };
  }

  const released: string[] = [];
  const failed: string[] = [];
  for (const peerId of cleanPeerIds(body.peer_ids, LOCK_BATCH_MAX_TARGETS)) {
    try {
      // Read the current park owner FIRST: a row with no lock at all under
      // this project/peer is a silent no-op (unchanged from lot 1), but a
      // row parked by a DIFFERENT operator must land in `failed`, not just
      // be skipped by the UPDATE's own WHERE below -- the two are
      // indistinguishable from `changes === 0` alone, and this route's
      // response contract requires telling them apart (arbitration above).
      const row = db
        .query(
          `SELECT lock_parked_at, lock_parked_by FROM roadmap_items WHERE locked = 1 AND project_key = ? AND locked_by = ?`
        )
        .get(projectKey, peerId) as { lock_parked_at: string | null; lock_parked_by: string | null } | null;
      if (!row) continue;
      // Round-4 mutation review (card aaf4537d): an EXPIRED park must be
      // treated as absent, the same threshold every other consumer of this
      // column already agrees on (refusesParkedArchive via isParked, the
      // upsert-path keptParkedAt/parkStillLive pair, releaseStaleLocks's own
      // SQL sweep clause). Checking only `lock_parked_by !== null` here
      // would let a park that died days ago still block a Hard Stop from a
      // DIFFERENT operator until the next sweep tick -- self-healing within
      // LOCK_SWEEP_SEC, but a live contradiction of shared/roadmap-lock.ts's
      // own doc comment that isParked is the threshold every other guard
      // must agree with.
      const parkStillLive = isParked(row.lock_parked_at, new Date().toISOString(), LOCK_PARK_TTL_SEC);
      if (row.lock_parked_by !== null && row.lock_parked_by !== author.operator_id && parkStillLive) {
        failed.push(peerId);
        continue;
      }
      if (lotRefusesLockedCards(projectKey, peerId, lotExecutionSubject(author), "/roadmap/lock-release")) {
        failed.push(peerId);
        continue;
      }
      // Redundant with the SELECT above today -- this function is fully
      // synchronous, so nothing can interleave between them -- but kept as a
      // guard against a future regression, such as an await introduced into
      // this loop, that would reopen the race.
      const res = db.run(
        `UPDATE roadmap_items SET
           ${CLEAR_LOCK_SET}, operator_id = NULL,
           lock_parked_at = NULL, lock_parked_by = NULL, ${CLEAR_LOCK_RELAY_SET},
           status = CASE WHEN status = 'in_progress' THEN 'planned' ELSE status END,
           content_updated_at = CASE WHEN status = 'in_progress' THEN ? ELSE content_updated_at END,
           updated_by = ?, updated_at = datetime('now')
         WHERE locked = 1 AND project_key = ? AND locked_by = ?
           AND (
             lock_parked_by IS NULL OR lock_parked_by = ?
             OR datetime(lock_parked_at) < datetime('now', ?)
           )`,
        [new Date().toISOString(), author.by, projectKey, peerId, author.operator_id, `-${LOCK_PARK_TTL_SEC} seconds`]
      );
      if (res.changes > 0) released.push(peerId);
    } catch (e) {
      failed.push(peerId);
      log.error(`/roadmap/lock-release: release failed for peer '${peerId}'`, e);
    }
  }
  return { released, failed };
}

// Card c33a5968: append-context changes no work state, so an inactive card remains eligible.
function handleRoadmapContextAppend(
  body: RoadmapContextAppendRequest
): RoadmapContextAppendResponse | { error: string; status: number } {
  const author = resolveRoadmapAuthor(body, "/roadmap/append-context");
  if ("error" in author) return author;
  const by = author.by;

  if (typeof body.id !== "string" || !body.id) {
    return { error: "id is required", status: 400 };
  }
  if (typeof body.text !== "string") {
    return { error: "text is required", status: 400 };
  }

  const supersedes = body.supersedes;
  if (supersedes !== undefined && (!Array.isArray(supersedes) || supersedes.some((target) => typeof target !== "string"))) {
    return { error: "supersedes must be an array of target strings", status: 400 };
  }

  // The CAS store leaves updated_at untouched because lock TTL arbitration reads it.
  const result = runRoadmapContextAppendCas({
    id: body.id,
    author: by,
    text: body.text,
    supersedes,
    operatorId: author.operator_id ?? null,
    liveMaxChars: ROADMAP_CONTEXT_MAX_CHARS,
    now: () => new Date().toISOString(),
    store: createSqliteRoadmapContextAppendCasStore(db),
  });
  if (result.ok) return { item: getRoadmapItem(body.id)! };
  return mapRoadmapContextAppendFailure(result, getRoadmapItem(body.id) !== null);
}

function resolveRoadmapContextDocumentParent(body: {
  id?: unknown;
  project_key?: unknown;
}): RoadmapItem | { error: string; status: number } {
  if (typeof body.id !== "string" || !body.id) return { error: "id is required", status: 400 };
  const projectKey = typeof body.project_key === "string" ? body.project_key : "";
  const projectKeyCheck = validateProjectKey(projectKey);
  if (!projectKeyCheck.ok) return { error: `project_key is invalid (${projectKeyCheck.reason})`, status: 400 };
  const item = getRoadmapItemForProject(body.id, projectKey);
  if (!item) return { error: "unknown roadmap item in this project", status: 404 };
  return item;
}

function handleRoadmapContextDocumentGet(
  body: RoadmapContextDocumentGetRequest,
): RoadmapContextDocumentGetResponse | { error: string; status: number } {
  const parent = resolveRoadmapContextDocumentParent(body);
  if ("error" in parent) return parent;
  if (typeof body.document_id !== "string" || !ROADMAP_ID_REGEX.test(body.document_id)) {
    return { error: "document_id is missing or malformed", status: 400 };
  }
  try {
    const document = getRoadmapContextDocument(parent.id, parent.project_key, body.document_id);
    if (!document) return { error: "unknown context document", status: 404 };
    return { document };
  } catch (error) {
    log.error("/roadmap/context-document/get: document read failed", error);
    return { error: "context document read failed", status: 500 };
  }
}

function handleRoadmapContextDocumentList(
  body: RoadmapContextDocumentListRequest,
): RoadmapContextDocumentListResponse | { error: string; status: number } {
  const parent = resolveRoadmapContextDocumentParent(body);
  if ("error" in parent) return parent;
  if (body.include_documents !== undefined && typeof body.include_documents !== "boolean") {
    return { error: "include_documents must be a boolean", status: 400 };
  }
  try {
    if (body.include_documents === true) {
      return getRoadmapContextDocumentsWithinOutputBudget(parent.id, parent.project_key);
    }
    return { document_count: countRoadmapContextDocuments(parent.id, parent.project_key) };
  } catch (error) {
    log.error("/roadmap/context-document/list: document read failed", error);
    return { error: "context document read failed", status: 500 };
  }
}

// Card c33a5968: context-only write cannot claim an inactive card.
function handleRoadmapContextDocumentDeport(
  body: RoadmapContextDocumentDeportRequest,
): RoadmapContextDocumentDeportResponse | { error: string; status: number } {
  const parent = resolveRoadmapContextDocumentParent(body);
  if ("error" in parent) return parent;
  const author = resolveRoadmapAuthor(body, "/roadmap/context-document/deport");
  if ("error" in author) return author;
  if (!Array.isArray(body.targets) || body.targets.some((target) => typeof target !== "string")) {
    return { error: "targets must be an array of context target strings", status: 400 };
  }

  try {
    const result = runRoadmapContextDocumentDeportCas({
      id: parent.id,
      projectKey: parent.project_key,
      targets: body.targets,
      author: author.by,
      operatorId: author.operator_id ?? null,
      liveMaxChars: ROADMAP_CONTEXT_MAX_CHARS,
      now: () => new Date().toISOString(),
      nextId: randomUUID,
      store: createSqliteRoadmapContextDocumentCasStore(db),
    });
    if (result.ok) {
      const item = getRoadmapItemForProject(parent.id, parent.project_key);
      if (!item) return { error: "unknown roadmap item in this project", status: 404 };
      return { item, document: result.document };
    }
    if (result.code === "unknown_roadmap_item") return { error: result.message, status: 404 };
    if (result.code === "concurrent_change") return { error: result.message, status: 409 };
    return { error: result.message, status: 400 };
  } catch (error) {
    log.error("/roadmap/context-document/deport: document deportation failed", error);
    return { error: "context document deportation failed", status: 500 };
  }
}

// Workflow lane reorder: hard cap on the queue size a single rewrite may
// submit (same spirit as the flush caps -- an unbounded ids array is NF-E).
const ROADMAP_REORDER_MAX = 500;

function readQueueWaves(raw: unknown): string[][] | { error: string; status: number } {
  if (raw === undefined) {
    return { error: "waves is required", status: 400 };
  }
  if (!Array.isArray(raw) || !raw.every((w) => Array.isArray(w))) {
    return { error: "waves must be an array of arrays of ids", status: 400 };
  }
  if (raw.some((w) => w.length === 0)) {
    return { error: "waves cannot contain an empty wave", status: 400 };
  }
  // Trimmed as `ids` are, so a client padding both is not refused over spaces.
  // A malformed entry is refused: dropping it would change membership unnoticed.
  const trimmedWaves: string[][] = [];
  for (const wave of raw) {
    const trimmed: string[] = [];
    for (const item of wave as unknown[]) {
      if (typeof item !== "string" || item.trim() === "") {
        return { error: "waves must contain only non-empty string ids", status: 400 };
      }
      trimmed.push(item.trim());
    }
    trimmedWaves.push(trimmed);
  }
  return trimmedWaves;
}

/**
 * The submitted list replaces the whole dispatch queue in order; every other
 * queued item of the project is unqueued in the same transaction, so an
 * operator's insert-in-the-middle never interleaves with an agent's
 * half-applied writes.
 * Refuses the whole batch if any id is inactive (card c33a5968), in the
 * id-validation loop, the same mechanism as the done/archived check.
 */
function handleRoadmapReorder(
  body: RoadmapReorderRequest
): RoadmapReorderResponse | { error: string; status: number } {
  const author = resolveRoadmapAuthor(body, "/roadmap/reorder");
  if ("error" in author) return author;
  const by = author.by;
  // V-A (card f12e34f1 lot 1): the caller's own resolved group, same source
  // handleRoadmapUpsert's lock guard reads -- undefined (operator/deck-signed
  // or an unproven claim) compares as null, never a wildcard match.
  const authorLockedGroup = author.group_id ?? null;
  const rawReorderProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawReorderProjectKey) return { error: "project_key is required", status: 400 };
  // Refused, not trimmed: this handler selects items by project_key and writes
  // their queue, not a read-only filter, so a caller-declared value must not be
  // silently reshaped.
  const reorderProjectKeyCheck = validateProjectKey(rawReorderProjectKey);
  if (!reorderProjectKeyCheck.ok) {
    return { error: `project_key is invalid (${reorderProjectKeyCheck.reason})`, status: 400 };
  }
  const projectKey = rawReorderProjectKey;
  const ids = cleanList(body.ids);
  if (ids === null) return { error: "ids must be an array of item ids", status: 400 };
  if (ids.length > ROADMAP_REORDER_MAX) {
    return { error: `ids exceeds the ${ROADMAP_REORDER_MAX}-item cap`, status: 400 };
  }
  if (new Set(ids).size !== ids.length) return { error: "ids contains duplicates", status: 400 };

  const itemById = new Map<string, RoadmapItem>();
  for (const id of ids) {
    const item = getRoadmapItem(id);
    if (!item || item.project_key !== projectKey) {
      return { error: `unknown roadmap item '${id}' in this project`, status: 404 };
    }
    if (item.status === "done" || item.status === "archived") {
      return { error: `item '${id}' is ${item.status} and cannot be queued`, status: 400 };
    }
    if (isNamedRoadmapLot(item.lot_id)) return { error: namedLotRankRefusal(id), status: 400 };
    // 403, not the 400 used for done/archived above: this is a 'clear the flag
    // first' permission gate, not a terminal-state validation.
    // Whole-batch refusal, not a partial skip -- the response has no field to
    // report a per-item skip.
    if (item.inactive) {
      return { error: `item '${id}' is inactive -- clear inactive before queuing it`, status: 403 };
    }
    // V-A (card f12e34f1 lot 1): a reorder rewrites N rows in one write, so a
    // card locked by a DIFFERENT group is off-limits to it -- 'deck' keeps the
    // same cross-group authority the lock guard already grants it elsewhere.
    // Whole-batch refusal, same discipline as the inactive check above.
    if (by !== "deck" && refusesForeignGroupReorder(item.locked, item.locked_group, authorLockedGroup)) {
      return {
        error: `item '${id}' is locked by group '${item.locked_group}' -- pick another item, or reorder as the operator`,
        status: 409,
      };
    }
    itemById.set(id, item);
  }

  // D2 (card f12e34f1 lot 1): the transaction below unqueues the WHOLE
  // default lot before restamping `ids`, so an incomplete `ids` desenfiles the
  // difference without a trace. `ids` must cover every row that lot
  // currently has queued -- except when it is empty: the Deck's own
  // Clear-queue gesture sends ids: [] on purpose (RoadmapReorderRequest.ids:
  // "Empty clears the queue"), and that shape is indistinguishable from a
  // caller whose view of the queue is accidentally empty. Every non-empty
  // partial list is refused below.
  const currentlyQueued = db
    .query(
      "SELECT id, locked, locked_group FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL AND status NOT IN ('done', 'archived')"
    )
    .all(projectKey, DEFAULT_ROADMAP_LOT_ID) as { id: string; locked: number; locked_group: string | null }[];
  if (ids.length > 0) {
    const provided = new Set(ids);
    const missing = currentlyQueued.map((r) => r.id).filter((qid) => !provided.has(qid));
    if (missing.length > 0) {
      return {
        error: `ids is missing ${missing.length} currently queued item(s): ${missing.join(", ")}`,
        status: 400,
      };
    }
  } else if (by !== "deck") {
    // V-A composes with D2's empty-ids exemption: an empty `ids` skips the
    // per-id loop above entirely (nothing to iterate), yet the transaction
    // below still unqueues every one of these rows -- the same rank-moving
    // act V-A refuses above, on rows the loop never saw.
    const foreign = currentlyQueued.find((r) =>
      refusesForeignGroupReorder(r.locked === 1, r.locked_group, authorLockedGroup)
    );
    if (foreign) {
      return {
        error: `item '${foreign.id}' is locked by group '${foreign.locked_group}' -- pick another item, or reorder as the operator`,
        status: 409,
      };
    }
  }

  // Waves (roadmap card 42edc88b phase 1): grouping of `ids` into
  // queue-position ties. `ids` stays the authoritative flat order -- waves
  // must flatten back to it exactly, so a mismatched or stale `waves`
  // payload can never desync the queue it groups. Required: it is the only
  // way to express a tie, and a flat order cannot express one.
  const trimmedWaves = readQueueWaves(body.waves);
  if (!Array.isArray(trimmedWaves)) return trimmedWaves;
  const flat = trimmedWaves.flat();
  if (flat.length !== ids.length || flat.some((id, i) => id !== ids[i])) {
    return { error: "waves must flatten to exactly ids, in the same order", status: 400 };
  }
  for (const wave of trimmedWaves) {
    if (wave.length <= 1) continue;
    const directiveId = wave.find((id) => itemById.get(id)?.kind === "directive");
    if (directiveId) {
      return {
        error: `directive item '${directiveId}' must be in a singleton wave`,
        status: 400,
      };
    }
  }
  const waves: string[][] = trimmedWaves;

  // Card edefff05: none of the two UPDATEs below touch operator_id, and
  // that is deliberate, not an oversight. A reorder is a signed write, but
  // it is a write on the QUEUE, not an authorship event on a card -- each
  // UPDATE here moves N rows at once (unqueue, then waves), and stamping
  // operator_id on all of them would mark dozens of cards the operator
  // never opened with "last operator who signed a write", which stops
  // meaning anything once everyone carries it. The field tracks the write
  // that moves a card FORWARD, not its position in a list.
  const reorderTx = db.transaction(() => {
    const ranksBefore = new Map<string, number>();
    const queueBefore: { id: string; queue: number }[] = [];
    if (BROKER_MODE === "replica") {
      for (const row of queueRowsOf(projectKey)) {
        ranksBefore.set(row.id, row.queue);
        if (!terminalForQueue(row)) queueBefore.push({ id: row.id, queue: row.queue });
      }
    }
    // Unqueue everything first: the per-id UPDATE below re-stamps the kept ones.
    db.run(
      `UPDATE roadmap_items SET queue = NULL, updated_by = ?, updated_at = datetime('now')
       WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL`,
      [by, projectKey, DEFAULT_ROADMAP_LOT_ID]
    );
    // Every id in wave i shares queue = i+1 (a tie): the lane column
    // becomes the wave, depends_on stays a VALIDATION concern, not a
    // derivation of order (see the roadmap card's design note).
    waves.forEach((wave, i) => {
      for (const id of wave) {
        db.run(
          `UPDATE roadmap_items SET queue = ?, lot_id = ?, updated_by = ?, updated_at = datetime('now')
           WHERE id = ?`,
          [i + 1, DEFAULT_ROADMAP_LOT_ID, by, id]
        );
      }
    });
    if (BROKER_MODE === "replica") {
      const wavesForUpstream = waves
        .map((wave) => wave.filter((id) => !terminalForQueue(getRoadmapRow(id))))
        .filter((wave) => wave.length > 0);
      journalQueueMutation(projectKey, diffToDeltaOps(queueToWaves(queueBefore), wavesForUpstream), ranksBefore);
      clearRankOnlyDirty(projectKey);
    }
  });
  reorderTx();

  const rows = db
    .query(
      "SELECT * FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL ORDER BY queue, id"
    )
    .all(projectKey, DEFAULT_ROADMAP_LOT_ID) as RoadmapRow[];
  return { items: rows.map(rowToRoadmapItem) };
}

/** The default lot's write paths take no named lot's rank: a named lot is ordered by its own route. */
function namedLotRankRefusal(id: string): string {
  return `item '${id}' belongs to a named lot -- a rank cannot be written there`;
}

/** Why a mutation across lots cannot travel: past a bound of an envelope, or outside its grammar. */
type LotBoundRefusal = Extract<RoadmapLotMutationRefusalCode, "lot_delta_too_large" | "lot_delta_invalid">;

/** A lot route's refusal: the whole object but `status` is the answer's body. */
interface LotRouteRefusal {
  error: string;
  status: number;
  code: RoadmapLotRefusalCode | LotExecutionRefusal | LotBoundRefusal;
  open_card_ids?: string[];
  queue_rev?: number;
  count?: number;
  limit?: number;
}

const invalidLotRequest = (error: string): LotRouteRefusal => ({ error, status: 400, code: "lot_invalid_request" });

const refusedLotAuthor = (refusal: { error: string; status: number }): LotRouteRefusal => ({
  ...refusal,
  code: refusal.status === 400 ? "lot_invalid_request" : "lot_unauthorized",
});

const refusedOnReplica = (route: string): LotRouteRefusal => ({
  error: `${route} is refused on a replica broker`,
  status: 403,
  code: "lot_replica_read_only",
});

function readLotProjectKey(raw: unknown): string | LotRouteRefusal {
  const projectKey = typeof raw === "string" ? raw : "";
  if (!projectKey) return invalidLotRequest("project_key is required");
  const check = validateProjectKey(projectKey);
  if (!check.ok) return invalidLotRequest(`project_key is invalid (${check.reason})`);
  const caseRefusal = projectKeyCaseRefusal(projectKey);
  if (caseRefusal) return invalidLotRequest(caseRefusal);
  return projectKey;
}

function readLotName(raw: unknown): { name: string } | LotRouteRefusal {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > ROADMAP_LOT_NAME_MAX) {
    return invalidLotRequest(`name must be 1 to ${ROADMAP_LOT_NAME_MAX} characters`);
  }
  return { name };
}

function listRoadmapLots(projectKey: string): RoadmapLot[] {
  return db
    .query("SELECT * FROM roadmap_lots WHERE project_key = ? ORDER BY created_at, id")
    .all(projectKey) as RoadmapLot[];
}

/** The creator a lot shows outside this database: the relayed one when a replica made the lot. */
const SHOWN_LOT_CREATOR = `COALESCE((SELECT s.relayed_created_by FROM roadmap_lot_sync_state s
   WHERE s.project_key = roadmap_lots.project_key AND s.lot_id = roadmap_lots.id), roadmap_lots.created_by)`;

const shownCreator = (lot: RoadmapLot): string =>
  (
    db
      .query(`SELECT ${SHOWN_LOT_CREATOR} AS created_by FROM roadmap_lots WHERE project_key = ? AND id = ?`)
      .get(lot.project_key, lot.id) as { created_by: string }
  ).created_by;

/** The lots of one project, or of all of them, as a replica or the operator reads them. */
function shownRoadmapLots(projectKey?: string): RoadmapLot[] {
  // Columns named one by one, for the reason rowToSyncRow picks its own.
  return db
    .query(
      `SELECT project_key, id, name, ${SHOWN_LOT_CREATOR} AS created_by, created_at, closed_at, color FROM roadmap_lots
        ${projectKey === undefined ? "" : "WHERE project_key = ?"} ORDER BY project_key, created_at, id`
    )
    .all(...(projectKey === undefined ? [] : [projectKey])) as RoadmapLot[];
}

/** Whether this replica refuses a lot write: it takes one only with offline lots, which journal it. */
const replicaRefusesLotWrite = (): boolean => BROKER_MODE === "replica" && !LOT_OFFLINE_REPLICA;

function resolveLotWrite(
  body: { by?: unknown; instance_token?: unknown; project_key?: unknown },
  route: string
): { by: string; groupId: string | null; projectKey: string; author: RoadmapAuthor } | LotRouteRefusal {
  const author = resolveRoadmapAuthor(body, route);
  if ("error" in author) return refusedLotAuthor(author);
  // A lot written on a replica and not journaled would exist on this broker only.
  if (replicaRefusesLotWrite()) return refusedOnReplica(route);
  const projectKey = readLotProjectKey(body.project_key);
  if (typeof projectKey !== "string") return projectKey;
  return { by: author.by, groupId: author.group_id ?? null, projectKey, author };
}

function handleRoadmapLotCreate(
  body: RoadmapLotCreateRequest
): RoadmapLotCreateResponse | LotRouteRefusal {
  const write = resolveLotWrite(body, "/roadmap/lot/create");
  if ("error" in write) return write;
  const named = readLotName(body.name);
  if ("error" in named) return named;
  const { name } = named;
  // The colour is picked from every open lot, read in the transaction that
  // inserts: a list from the caller or a stale one gives two lots one colour.
  const create = db.transaction((): RoadmapLot => {
    const open = db
      .query("SELECT color FROM roadmap_lots WHERE project_key = ? AND closed_at IS NULL")
      .all(write.projectKey) as { color: number | null }[];
    const lot: RoadmapLot = {
      id: randomUUID(),
      project_key: write.projectKey,
      name,
      created_by: write.by,
      created_at: new Date().toISOString(),
      closed_at: null,
      color: allocateLotColor(open),
    };
    journaledLotWrite(write.projectKey, [lot.id], [], () => {
      db.run(
        "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, ?, ?, ?, NULL, ?)",
        [lot.project_key, lot.id, lot.name, lot.created_by, lot.created_at, lot.color]
      );
    });
    return lot;
  });
  return { lot: create() };
}

function handleRoadmapLotList(
  body: RoadmapLotListRequest
): RoadmapLotListResponse | LotRouteRefusal {
  const projectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!projectKey) return invalidLotRequest("project_key is required");
  return { lots: shownRoadmapLots(projectKey), writable: BROKER_MODE !== "replica" };
}

/**
 * Writes the participant table, never a card. The caller is judged as the
 * controller from the binding of its own token; the named peer is read from the
 * holding group and proven the same way.
 */
function handleRoadmapLotGrant(
  body: RoadmapLotGrantRequest
): RoadmapLotGrantResponse | LotRouteRefusal {
  const route = "/roadmap/lot/execution/grant";
  const author = resolveRoadmapAuthor(body, "/roadmap/lot/execution/grant");
  if ("error" in author) return refusedLotAuthor(author);
  // A caller that does not know its project key is read from its own registration.
  const registered =
    body.project_key === undefined && author.instance_token
      ? (db.query("SELECT project_key FROM peers WHERE instance_token = ?").get(author.instance_token) as {
          project_key: string | null;
        } | null)
      : null;
  const projectKey = readLotProjectKey(body.project_key ?? registered?.project_key);
  if (typeof projectKey !== "string") return projectKey;
  const { lot_id: lotId, to_peer_id: toPeerId } = body;
  if (typeof lotId !== "string" || !isNamedRoadmapLot(lotId) || !lotId) {
    return invalidLotRequest("lot_id must name a lot other than the default one");
  }
  if (typeof toPeerId !== "string" || !toPeerId) return invalidLotRequest("to_peer_id is required");
  const grant = db.transaction((): RoadmapLotGrantResponse | LotRouteRefusal => {
    const holding = db
      .query(
        "SELECT group_id FROM roadmap_lot_executions WHERE project_key = ? AND lot_id = ? AND state <> 'closed'"
      )
      .get(projectKey, lotId) as { group_id: string } | null;
    const peer = holding
      ? (db
          .query(
            "SELECT instance_token, group_id FROM peers WHERE group_id = ? AND peer_id = ? AND status = 'active' AND via IS NULL"
          )
          .get(holding.group_id, toPeerId) as { instance_token: string; group_id: string } | null)
      : null;
    const subject = peer ? lotExecutionSubject({ by: toPeerId, proven: true, ...peer }) : null;
    const grantee = subject?.kind === "instance" ? subject : null;
    const judged = judgeNamedLot(
      projectKey,
      lotId,
      lotExecutionSubject(author),
      { kind: "grant", grantee },
      route,
      `a grant to '${toPeerId}'`
    );
    if ("error" in judged) return judged;
    const execution = judged.execution!;
    db.run(
      "INSERT OR IGNORE INTO roadmap_lot_participants (project_key, lot_id, epoch, instance_ref, granted_at) VALUES (?, ?, ?, ?, ?)",
      [projectKey, lotId, execution.epoch, grantee!.instance_ref, new Date().toISOString()]
    );
    log.info(`${route}: '${author.by}' granted '${toPeerId}'`, { lot_id: lotId, epoch: execution.epoch });
    return { lot_id: lotId, epoch: execution.epoch, peer_id: toPeerId };
  });
  return grant();
}

/** The operator-signed head every execution route shares; the lot must exist unless it is the default queue. */
function resolveExecutionRequest(
  body: { by?: unknown; instance_token?: unknown; project_key?: unknown; lot_id?: unknown },
  route: string
): { operatorId: string; author: RoadmapAuthor; projectKey: string; lotId: string } | LotRouteRefusal {
  const author = resolveRoadmapAuthor(body, route);
  if ("error" in author) return refusedLotAuthor(author);
  if (author.operator_id === undefined) {
    return { error: `${route} must be signed with the operator credential`, status: 403, code: "lot_unauthorized" };
  }
  const projectKey = readLotProjectKey(body.project_key);
  if (typeof projectKey !== "string") return projectKey;
  const lotId = typeof body.lot_id === "string" ? body.lot_id : "";
  if (!lotId) return invalidLotRequest("lot_id is required");
  if (
    isNamedRoadmapLot(lotId) &&
    !db.query("SELECT 1 FROM roadmap_lots WHERE project_key = ? AND id = ?").get(projectKey, lotId)
  ) {
    return unknownLot(lotId);
  }
  return { operatorId: author.operator_id, author, projectKey, lotId };
}

/**
 * A signed proof carries no audience, so the gestures on an execution name the broker they are for and
 * every other broker refuses them, before anything of the execution changes.
 */
function refuseUnlessThisBroker(route: string, named: unknown): LotRouteRefusal | null {
  if (typeof named !== "string" || named === "") return invalidLotRequest("broker_id is required");
  return refuseOtherBroker(route, named);
}

/** The head of an operator write on a named lot itself. */
function resolveNamedLotWrite(
  body: { by?: unknown; instance_token?: unknown; project_key?: unknown; lot_id?: unknown },
  route: string
): ReturnType<typeof resolveExecutionRequest> {
  const request = resolveExecutionRequest(body, route);
  if ("error" in request) return request;
  if (replicaRefusesLotWrite()) return refusedOnReplica(route);
  if (!isNamedRoadmapLot(request.lotId)) return invalidLotRequest("lot_id must name a lot other than the default one");
  return request;
}

const unknownLot = (lotId: string): LotRouteRefusal => ({
  error: `unknown lot '${lotId}' in this project`,
  status: 404,
  code: "lot_unknown",
});

/** The lot while it is open. Read in the caller's transaction: a closed lot takes no further write. */
function openRoadmapLot(projectKey: string, lotId: string): RoadmapLot | LotRouteRefusal {
  const lot = db
    .query("SELECT * FROM roadmap_lots WHERE project_key = ? AND id = ?")
    .get(projectKey, lotId) as RoadmapLot | null;
  if (!lot) return unknownLot(lotId);
  return lot.closed_at === null ? lot : { error: `lot '${lotId}' is closed`, status: 409, code: "lot_closed" };
}

function handleRoadmapLotRename(body: RoadmapLotRenameRequest): RoadmapLotRenameResponse | LotRouteRefusal {
  const request = resolveNamedLotWrite(body, "/roadmap/lot/rename");
  if ("error" in request) return request;
  const { projectKey, lotId } = request;
  const named = readLotName(body.name);
  if ("error" in named) return named;
  const rename = db.transaction((): RoadmapLotRenameResponse | LotRouteRefusal => {
    const lot = openRoadmapLot(projectKey, lotId);
    if ("error" in lot) return lot;
    journaledLotWrite(projectKey, [lotId], [], () => {
      db.run("UPDATE roadmap_lots SET name = ? WHERE project_key = ? AND id = ?", [named.name, projectKey, lotId]);
    });
    return { lot: { ...lot, name: named.name, created_by: shownCreator(lot) } };
  });
  return rename();
}

/**
 * Closes the lot itself. A lot being processed, or still waiting on a send,
 * refuses: leaving the lot is what the execution guard protects.
 */
function handleRoadmapLotClose(body: RoadmapLotShutRequest): RoadmapLotShutResponse | LotRouteRefusal {
  const route = "/roadmap/lot/close";
  const request = resolveNamedLotWrite(body, route);
  if ("error" in request) return request;
  const { author, projectKey, lotId } = request;
  const close = db.transaction((): RoadmapLotShutResponse | LotRouteRefusal => {
    const lot = openRoadmapLot(projectKey, lotId);
    if ("error" in lot) return lot;
    const judged = judgeNamedLot(projectKey, lotId, lotExecutionSubject(author), { kind: "restructure" }, route, "the lot");
    if ("error" in judged) return judged;
    const open = openLotSends(projectKey, lotId);
    if (open.length > 0) {
      return {
        error: `lot_open_send: ${open.length} send(s) of this lot are still open: close the cards or remove the sends first`,
        status: 409,
        code: "lot_open_send",
        open_card_ids: open.map((send) => send.card_id),
      };
    }
    const released = db
      .query(
        `SELECT id FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND status NOT IN ('done', 'archived')
          ORDER BY created_at, id`
      )
      .all(projectKey, lotId) as { id: string }[];
    const closedAt = new Date().toISOString();
    journaledLotWrite(projectKey, [lotId], released.map((card) => card.id), () => {
      db.run(
        `UPDATE roadmap_items SET lot_id = NULL, queue = NULL, updated_by = ?, updated_at = datetime('now')
          WHERE project_key = ? AND lot_id = ? AND status NOT IN ('done', 'archived')`,
        [author.by, projectKey, lotId]
      );
      db.run("UPDATE roadmap_lots SET closed_at = ?, color = NULL WHERE project_key = ? AND id = ?", [
        closedAt,
        projectKey,
        lotId,
      ]);
    });
    return {
      lot: { ...lot, created_by: shownCreator(lot), closed_at: closedAt, color: null },
      released: released.map((card) => card.id),
    };
  });
  return close();
}

/**
 * Rewrites a named lot's whole queue under the revision the operator read. The
 * answer carries the ranks: every other card projection serves them as null.
 */
function handleRoadmapLotOrder(body: RoadmapLotOrderRequest): RoadmapLotOrderResponse | LotRouteRefusal {
  const route = "/roadmap/lot/order";
  const request = resolveNamedLotWrite(body, route);
  if ("error" in request) return request;
  const { author, projectKey, lotId } = request;
  const expected = body.expected_queue_rev;
  if (!isExpectedEpoch(expected, 0)) return invalidLotRequest("expected_queue_rev must be a non-negative safe integer");
  const waves = readQueueWaves(body.waves);
  if (!Array.isArray(waves)) return invalidLotRequest(waves.error);
  const ids = waves.flat();
  if (ids.length > ROADMAP_REORDER_MAX) return invalidLotRequest(`waves exceed the ${ROADMAP_REORDER_MAX}-item cap`);
  if (new Set(ids).size !== ids.length) return invalidLotRequest("waves contain duplicates");
  const order = db.transaction((): RoadmapLotOrderResponse | LotRouteRefusal => {
    const lot = openRoadmapLot(projectKey, lotId);
    if ("error" in lot) return lot;
    const judged = judgeNamedLot(projectKey, lotId, lotExecutionSubject(author), { kind: "restructure" }, route, "the queue");
    if ("error" in judged) return judged;
    const current = lotQueueRev(projectKey, lotId);
    if (current !== expected) {
      return {
        error: `the lot's queue moved: revision ${current}, not ${expected}`,
        status: 409,
        code: "lot_queue_stale",
        queue_rev: current,
      };
    }
    for (const id of ids) {
      const row = getRoadmapRow(id);
      if (!row || row.project_key !== projectKey) {
        return { error: `unknown roadmap item '${id}' in this project`, status: 404, code: "lot_unknown_card" };
      }
      if (row.lot_id !== lotId) return { error: `item '${id}' is not in this lot`, status: 409, code: "lot_mismatch" };
      if (row.status === "done" || row.status === "archived") {
        return { error: `item '${id}' is ${row.status} and cannot be queued`, status: 400, code: "lot_card_terminal" };
      }
      if (row.inactive === 1) {
        return {
          error: `item '${id}' is inactive -- clear inactive before queuing it`,
          status: 403,
          code: "lot_card_inactive",
        };
      }
    }
    const live = db
      .query(
        `SELECT id, kind, queue FROM roadmap_items
          WHERE project_key = ? AND lot_id = ? AND status NOT IN ('done', 'archived')`
      )
      .all(projectKey, lotId) as { id: string; kind: string; queue: number | null }[];
    const directive = live.find((card) => card.kind === "directive");
    if (directive) {
      return {
        error: `directive item '${directive.id}' cannot be ordered in a named lot: move it out of the lot`,
        status: 400,
        code: "lot_directive",
      };
    }
    // A non-empty order names every ranked card, so that none leaves the queue unsaid; an empty one clears it.
    const provided = new Set(ids);
    const missing = live.filter((card) => card.queue !== null && !provided.has(card.id)).map((card) => card.id);
    if (ids.length > 0 && missing.length > 0) {
      return {
        error: `waves are missing ${missing.length} currently queued item(s): ${missing.join(", ")}`,
        status: 400,
        code: "lot_queue_incomplete",
      };
    }
    journaledLotWrite(projectKey, [lotId], [], () => {
      db.run(
        `UPDATE roadmap_items SET queue = NULL, updated_by = ?, updated_at = datetime('now')
          WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL`,
        [author.by, projectKey, lotId]
      );
      waves.forEach((wave, i) => {
        for (const id of wave) {
          db.run(
            "UPDATE roadmap_items SET queue = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ? AND lot_id = ?",
            [i + 1, author.by, id, lotId]
          );
        }
      });
    });
    const rows = db
      .query(
        "SELECT * FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL ORDER BY queue, id"
      )
      .all(projectKey, lotId) as RoadmapRow[];
    return { lot_id: lotId, queue_rev: lotQueueRev(projectKey, lotId), items: rows.map(rowToRoadmapItem) };
  });
  return order();
}

const isExpectedEpoch = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;

function handleRoadmapLotExecutionState(
  body: RoadmapLotExecutionStateRequest
): RoadmapLotExecutionStateResponse | LotRouteRefusal {
  const request = resolveExecutionRequest(body, "/roadmap/lot/execution/state");
  if ("error" in request) return request;
  const { operatorId, lotId } = request;
  let window: ProvenRunWindow | null = null;
  if (body.window_auth !== undefined) {
    // The run signs the project and the lot it asks about, nothing the operator's proof covers.
    const proven = proveRunWindow(
      { project_key: request.projectKey, lot_id: lotId, auth: body.window_auth },
      INBOX_GATES.lotExecutionState
    );
    if ("error" in proven) return proven;
    window = proven;
  }
  const projectKey = window?.project_key ?? request.projectKey;
  const read = db.transaction((): RoadmapLotExecutionStateResponse => {
    const execution = isNamedRoadmapLot(lotId) ? openLotExecution(projectKey, lotId) : null;
    const ranked = db
      .query(
        `SELECT * FROM roadmap_items
          WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL AND status NOT IN ('done', 'archived')
          ORDER BY queue, id`
      )
      .all(projectKey, lotId) as RoadmapRow[];
    return {
      lot_id: lotId,
      closed_epoch: lastClosedEpoch(projectKey, lotId),
      // Field by field: the run and the controller digest never leave the broker.
      execution: execution
        ? {
            epoch: execution.epoch,
            state: execution.state as "running" | "interrupted",
            group_id: execution.group_id,
            controller_peer_id: execution.controller_peer_id,
            started_at: execution.started_at,
            interrupted_at: execution.interrupted_at,
            interrupted_reason: execution.interrupted_reason,
            own: execution.operator_id === operatorId,
            held_by_window: isHeldByWindow(operatorId, window, execution),
          }
        : null,
      open_sends: openLotSends(projectKey, lotId).map((send) => ({
        card_id: send.card_id,
        epoch: send.epoch,
        mode: send.mode,
        target_peer_id: send.target_peer_id,
        sent_at: send.sent_at,
        claimed_at: send.claimed_at,
        own: send.operator_id === operatorId,
      })),
      queue: ranked.map((row) => ({
        card_id: row.id,
        queue: row.queue!,
        content_rev: row.content_rev,
        dispatch_state_tag: dispatchStateTag(row, BROKER_ID),
      })),
      queue_rev: lotQueueRev(projectKey, lotId),
    };
  });
  return read();
}

/** Hands an interrupted execution to a session of the signing run, under the next epoch. It sends nothing. */
function handleRoadmapLotExecutionResume(
  body: RoadmapLotResumeRequest
): RoadmapLotResumeResponse | LotRouteRefusal {
  const route = "/roadmap/lot/execution/resume";
  const request = resolveExecutionRequest(body, route);
  if ("error" in request) return request;
  const elsewhere = refuseUnlessThisBroker(route, body.broker_id);
  if (elsewhere !== null) return elsewhere;
  const { author, projectKey, lotId } = request;
  if (!isNamedRoadmapLot(lotId)) return invalidLotRequest("lot_id must name a lot other than the default one");
  const { expected_epoch: epoch, to_peer_id: toPeerId, group_id: groupId } = body;
  if (!isExpectedEpoch(epoch, 1)) return invalidLotRequest("expected_epoch must be a positive safe integer");
  if (typeof toPeerId !== "string" || !toPeerId) return invalidLotRequest("to_peer_id is required");
  if (typeof groupId !== "string" || !groupId) return invalidLotRequest("group_id is required");
  const secretError = checkGroupSecret(
    groupId,
    typeof body.group_secret_hash === "string" ? body.group_secret_hash : null
  );
  if (secretError) return refusedLotAuthor(secretError);
  const resume = db.transaction((): RoadmapLotResumeResponse | LotRouteRefusal => {
    const peer = db
      .query("SELECT instance_token FROM peers WHERE group_id = ? AND peer_id = ? AND status = 'active' AND via IS NULL")
      .get(groupId, toPeerId) as { instance_token: string } | null;
    const controller = peer ? attestedSession(groupId, toPeerId, peer.instance_token) : null;
    const judged = judgeNamedLot(
      projectKey,
      lotId,
      lotExecutionSubject(author, { run_ref: body.run_ref, group_id: groupId }),
      { kind: "resume", controller, epoch },
      route,
      `a resume to '${toPeerId}'`
    );
    if ("error" in judged) return judged;
    closeLotExecution(projectKey, lotId, epoch);
    return { lot_id: lotId, epoch: openNextLotExecution(projectKey, lotId, controller!, toPeerId) };
  });
  try {
    return resume();
  } catch (error) {
    if (!(error instanceof LotFrontierTooWide)) throw error;
    log.warn(`${route}: refused, the new start would cite ${error.count} facts, ${LOT_FRONTIER_MAX} at most`);
    return {
      error: `lot ${lotId} holds more facts than one start may cite`,
      status: 409,
      code: "lot_frontier_too_wide",
      count: error.count,
      limit: LOT_FRONTIER_MAX,
    };
  }
}

/**
 * Ends an execution on the operator's gesture. Open sends refuse it unless the
 * request names exactly them, and are then settled.
 */
function handleRoadmapLotExecutionClose(
  body: RoadmapLotCloseRequest
): RoadmapLotCloseResponse | LotRouteRefusal {
  const route = "/roadmap/lot/execution/close";
  const request = resolveExecutionRequest(body, route);
  if ("error" in request) return request;
  const elsewhere = refuseUnlessThisBroker(route, body.broker_id);
  if (elsewhere !== null) return elsewhere;
  const { author, projectKey, lotId } = request;
  if (!isNamedRoadmapLot(lotId)) return invalidLotRequest("lot_id must name a lot other than the default one");
  const { expected_epoch: epoch, confirm_card_ids: confirmed } = body;
  if (!isExpectedEpoch(epoch, 1)) return invalidLotRequest("expected_epoch must be a positive safe integer");
  if (
    confirmed !== undefined &&
    (!Array.isArray(confirmed) || !confirmed.every((id) => typeof id === "string" && id !== ""))
  ) {
    return invalidLotRequest("confirm_card_ids must be an array of card ids");
  }
  const seen = confirmed === undefined ? null : new Set(confirmed);
  const close = db.transaction((): RoadmapLotCloseResponse | LotRouteRefusal => {
    const judged = judgeNamedLot(
      projectKey,
      lotId,
      lotExecutionSubject(author),
      { kind: "close", epoch },
      route,
      `epoch ${epoch}`
    );
    if ("error" in judged) return judged;
    const open = openLotSends(projectKey, lotId).map((send) => send.card_id);
    const confirmsOpen =
      seen === null ? open.length === 0 : seen.size === open.length && open.every((id) => seen.has(id));
    if (!confirmsOpen) {
      return {
        error: `lot_execution_open_sends: ${open.length} send(s) of this lot are open: confirm exactly those cards to close it`,
        status: 409,
        code: "lot_execution_open_sends",
        open_card_ids: open,
      };
    }
    const at = new Date().toISOString();
    db.run(
      `UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'closed'
        WHERE project_key = ? AND lot_id = ? AND settled_at IS NULL`,
      [at, projectKey, lotId]
    );
    closeLotExecution(projectKey, lotId, epoch);
    log.info(`${route}: closed epoch ${epoch} with ${open.length} open send(s)`, { lot_id: lotId });
    return { lot_id: lotId, epoch, settled: open };
  });
  return close();
}

/**
 * Sets one card's open send aside: a named lot's through its execution's holder,
 * a default queue's by the operator who sent it.
 */
function handleRoadmapLotExecutionRemoveSend(
  body: RoadmapLotRemoveSendRequest
): RoadmapLotRemoveSendResponse | LotRouteRefusal {
  const route = "/roadmap/lot/execution/remove-send";
  const request = resolveExecutionRequest(body, route);
  if ("error" in request) return request;
  const elsewhere = refuseUnlessThisBroker(route, body.broker_id);
  if (elsewhere !== null) return elsewhere;
  const { operatorId, author, projectKey, lotId } = request;
  const named = isNamedRoadmapLot(lotId);
  const { expected_epoch: epoch, card_id: cardId } = body;
  if (!isExpectedEpoch(epoch, named ? 1 : 0) || (!named && epoch !== 0)) {
    return invalidLotRequest("expected_epoch must name the lot's open epoch, 0 on the default queue");
  }
  if (typeof cardId !== "string" || !cardId) return invalidLotRequest("card_id is required");
  const remove = db.transaction((): RoadmapLotRemoveSendResponse | LotRouteRefusal => {
    if (named) {
      const judged = judgeNamedLot(
        projectKey,
        lotId,
        lotExecutionSubject(author),
        { kind: "settle", epoch },
        route,
        `card ${cardId}`
      );
      if ("error" in judged) return judged;
    }
    const waited = openLotSends(projectKey, lotId).filter(
      (send) => send.card_id === cardId && (named || send.operator_id === operatorId)
    );
    if (waited.length === 0) {
      return { error: `no open send of card '${cardId}' in this lot`, status: 404, code: "lot_unknown_send" };
    }
    const at = new Date().toISOString();
    for (const send of waited) {
      db.run(
        `UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed'
          WHERE operator_id = ? AND operation_id = ? AND card_id = ?`,
        [at, send.operator_id, send.operation_id, send.card_id]
      );
    }
    drainLotPendingFacts();
    return { lot_id: lotId, card_id: cardId, settled: waited.length };
  });
  return remove();
}

function handleRoadmapLotMove(
  body: RoadmapLotMoveRequest
): RoadmapLotMoveResponse | LotRouteRefusal {
  const write = resolveLotWrite(body, "/roadmap/lot/move");
  if ("error" in write) return write;
  const ids = cleanList(body.ids);
  if (ids === null || ids.length === 0) return invalidLotRequest("ids must be a non-empty array of item ids");
  if (ids.length > ROADMAP_REORDER_MAX) {
    return invalidLotRequest(`ids exceeds the ${ROADMAP_REORDER_MAX}-item cap`);
  }
  const { from, to } = body;
  for (const [field, value] of [["from", from], ["to", to]] as const) {
    if (value !== null && (typeof value !== "string" || !value)) {
      return invalidLotRequest(`${field} must be a lot id or null`);
    }
  }
  const move = db.transaction((): RoadmapLotMoveResponse | LotRouteRefusal => {
    if (to !== null && to !== DEFAULT_ROADMAP_LOT_ID) {
      const lot = db
        .query("SELECT closed_at FROM roadmap_lots WHERE project_key = ? AND id = ?")
        .get(write.projectKey, to) as { closed_at: string | null } | null;
      if (!lot) return { error: `unknown lot '${to}' in this project`, status: 404, code: "lot_unknown" };
      if (lot.closed_at !== null) return { error: `lot '${to}' is closed`, status: 409, code: "lot_closed" };
    }
    const rows: RoadmapRow[] = [];
    for (const id of ids) {
      const row = getRoadmapRow(id);
      if (!row || row.project_key !== write.projectKey) {
        return { error: `unknown roadmap item '${id}' in this project`, status: 404, code: "lot_unknown_card" };
      }
      // A move drops the card's rank, so it meets the reorder's guard on a card another group holds.
      if (write.by !== "deck" && refusesForeignGroupReorder(row.locked === 1, row.locked_group, write.groupId)) {
        return { error: `item '${id}' is locked by group '${row.locked_group}'`, status: 409, code: "lot_card_locked" };
      }
      rows.push(row);
    }
    const moved = moveLotMembers(rows, { ids, from, to });
    if (!moved.ok) {
      if (moved.code === "same_lot") return invalidLotRequest("from and to name the same lot");
      return { error: `item '${moved.card_id}' is not in the source lot`, status: 409, code: "lot_mismatch" };
    }
    // A directive is dispatched alone from the default queue: no move brings one into a named lot.
    const directive = isNamedRoadmapLot(to) ? rows.find((row) => row.kind === "directive") : undefined;
    if (directive) {
      return { error: `directive item '${directive.id}' cannot join a named lot`, status: 400, code: "lot_directive" };
    }
    for (const row of rows) {
      const lotRefusal =
        beginOrContinueExecution(row, UNPROVEN_WRITER, "restructure", "/roadmap/lot/move") ??
        beginOrContinueExecution({ ...row, lot_id: to }, UNPROVEN_WRITER, "restructure", "/roadmap/lot/move");
      if (lotRefusal) return lotRefusal;
    }
    const sent = rows.find((row) => strandsOpenSend(row, to));
    if (sent) {
      return {
        error: `lot_open_send: item '${sent.id}' has a send still open: close the card or remove the send first`,
        status: 409,
        code: "lot_open_send",
      };
    }
    journaledLotWrite(write.projectKey, [from, to].filter((lot) => isNamedRoadmapLot(lot)) as string[], ids, () => {
      for (const card of moved.cards) {
        db.run(
          "UPDATE roadmap_items SET lot_id = ?, queue = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
          [card.lot_id, card.queue, write.by, card.id]
        );
      }
    });
    return { items: ids.map((id) => getRoadmapItem(id)!) };
  });
  return move();
}

/** Full export of a project's roadmap (archived included) for backup/migration. */
function handleRoadmapExport(projectKey: string): RoadmapExportResponse {
  const read = db.transaction((): RoadmapExportResponse => {
    const rows = db
      .query("SELECT * FROM roadmap_items WHERE project_key = ? ORDER BY created_at, id")
      .all(projectKey) as RoadmapRow[];
    const members = db.query(
      `SELECT id AS card, queue AS rank FROM roadmap_items WHERE project_key = ? AND lot_id = ?
        ORDER BY queue IS NULL, queue, id`
    );
    return {
      format: ROADMAP_FILE_FORMAT,
      project_key: projectKey,
      exported_at: new Date().toISOString(),
      // A backup carries the stored rank, a named lot's included.
      items: rows.map(rowToRoadmapItem),
      lots: listRoadmapLots(projectKey).map(({ project_key: _, ...lot }) => ({
        ...lot,
        members: members.all(projectKey, lot.id) as RoadmapLotFileEntry["members"],
      })),
    };
  });
  return read();
}

type ImportSkipCode = LotExecutionRefusal | "lot_card_locked" | "lot_card_inactive";

interface ImportPlacement {
  /** Resolved once by that route: an operator proof is good for a single resolution. */
  author: RoadmapAuthor;
  /** The lots the file carries: a stored member of one of them may change project. */
  brought: ReadonlySet<string>;
  place: (skipped: ReadonlyMap<string, ImportSkipCode>) => LotRouteRefusal | null;
}

/** Thrown inside the import's transaction, so that a refusal undoes the rows already written. */
class ImportRefused {
  constructor(readonly refusal: LotRouteRefusal) {}
}

/**
 * What no import writes over a member of a named lot: a directive command, or a
 * project that holds no such lot.
 */
function importLotBreach(
  stored: RoadmapRow,
  item: Partial<RoadmapItem>,
  projectKey: string,
  brought: ReadonlySet<string>
): LotRouteRefusal | null {
  if (!isNamedRoadmapLot(stored.lot_id)) return null;
  if (item.kind === "directive" && stored.kind !== "directive") {
    return { error: `directive item '${stored.id}' cannot join a named lot`, status: 400, code: "lot_directive" };
  }
  if (stored.project_key !== projectKey && !brought.has(stored.lot_id!)) {
    return {
      error: `item '${stored.id}' is in lot '${stored.lot_id}' of another project: import its lot with it, or move it out first`,
      status: 409,
      code: "lot_mismatch",
    };
  }
  return null;
}

/**
 * Bulk import (INSERT OR REPLACE) of exported items, preserving ids, statuses,
 * authors and timestamps -- the migration path between a local broker and a
 * central one. Every item is re-keyed to the given project_key.
 */
function handleRoadmapImport(
  body: {
    project_key?: string;
    items?: unknown;
    by?: unknown;
    instance_token?: unknown;
    force?: unknown;
  },
  placement?: ImportPlacement
): { imported: number; skipped: string[] } | LotRouteRefusal | { error: string; status: number } {
  const rawImportProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawImportProjectKey) return { error: "project_key is required", status: 400 };
  // Same refuse-don't-trim and lowercase discipline as the create branch
  // above: one project_key value re-keys the WHOLE batch, so a silently
  // altered value here would move every imported item to a different key
  // than the caller declared.
  const importProjectKeyCheck = validateProjectKey(rawImportProjectKey);
  if (!importProjectKeyCheck.ok) {
    return { error: `project_key is invalid (${importProjectKeyCheck.reason})`, status: 400 };
  }
  const importCaseRefusal = projectKeyCaseRefusal(rawImportProjectKey);
  if (importCaseRefusal) return { error: importCaseRefusal, status: 400 };
  const projectKey = rawImportProjectKey;
  if (!Array.isArray(body.items)) return { error: "items must be an array", status: 400 };

  // Card 40ddf1f5: same identity discipline as upsert/archive/reorder --
  // resolveRoadmapAuthor refuses a `by` that impersonates a real registered
  // peer without proof, and binds created_by/updated_by below to something
  // other than raw, untrusted file content.
  const author = placement?.author ?? resolveRoadmapAuthor(body, "/roadmap/import");
  if ("error" in author) return author;
  const by = author.by;
  // The declared author here is never a proven one -- no instance_token flows
  // through this route's auth -- so it must never be compared against a card's
  // locked_by to decide ownership, or a caller could simply declare ownership
  // and walk through the check.
  // Every locked card is skipped unconditionally instead, with an explicit
  // force escape hatch.
  const force = body.force === true;

  const items = body.items as Partial<RoadmapItem>[];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (
      typeof it.id !== "string" ||
      !it.id.trim() ||
      typeof it.title !== "string" ||
      !it.title.trim() ||
      badEnum(it.kind, ROADMAP_KINDS) ||
      it.kind === undefined ||
      badEnum(it.priority, ROADMAP_PRIORITIES) ||
      badEnum(it.value, ROADMAP_LEVELS) ||
      badEnum(it.effort, ROADMAP_LEVELS) ||
      badEnum(it.status, ROADMAP_STATUSES) ||
      (it.inactive !== undefined && typeof it.inactive !== "boolean")
    ) {
      return { error: `invalid item at index ${i}`, status: 400 };
    }
    const importTitleRefusal = roadmapTitleRefusal(it.title.trim());
    if (importTitleRefusal) return { error: `item at index ${i}: ${importTitleRefusal}`, status: 400 };
    // Uphold the same directive coherence as create/patch: a 'directive' row
    // must carry a valid command (never persist kind='directive' + directive=null).
    if (it.kind === "directive" && (!it.directive || !DIRECTIVE_COMMANDS.includes(it.directive))) {
      return {
        error: `invalid item at index ${i}: kind 'directive' needs a directive (clear|compact|magic_compact)`,
        status: 400,
      };
    }
    // Card ad6aa6ed (review finding): `created_by`/`updated_by` on this route
    // already go through resolveRoadmapAuthor above, but `locked_by` is
    // FILE content, never resolved -- and it is displayed verbatim by
    // roadmap_get ("locked: by X since ..."), the same forgery surface the
    // `by`-claim fix closed on a different field. Same helper, same charset,
    // whole import refused (not just the one row) on a bad character, same
    // discipline as every other check in this pre-pass.
    if (typeof it.locked_by === "string") {
      const normalizedLockedBy = normalizeAuthorIdentity(it.locked_by);
      if (!normalizedLockedBy.ok) {
        // `code === "empty"` IS reachable here (unlike the `by` claim, which
        // is refused earlier): an imported locked_by:"" would otherwise
        // land as the lock owner, and an empty string never equals any real
        // `by`, permanently defeating the `by !== existing.locked_by`
        // comparison for that row (review delta, card ad6aa6ed).
        return {
          error:
            normalizedLockedBy.code === "empty"
              ? `invalid item at index ${i}: locked_by is an empty string -- omit the field instead`
              : `invalid item at index ${i}: locked_by contains a disallowed character '${normalizedLockedBy.badChar}' -- only [a-z0-9:_-] allowed`,
          status: 400,
        };
      }
    }
    // Card ad6aa6ed (review delta, widened in scope: pre-existing gap,
    // but it now sits in this same loop and combines with locked_by above).
    // releaseStaleLocks (below) compares datetime(updated_at)/datetime(
    // locked_at); SQLite's datetime() on an unparsable string returns NULL,
    // and NULL never satisfies a WHERE comparison -- measured:
    // `SELECT datetime('nope') IS NULL, (datetime('nope') < datetime('now','-60 seconds')) IS NULL`
    // -> `1|1`. An import with locked:true + locked_at:'nope' +
    // updated_at:'nope' creates a lock NEITHER sweep branch can ever
    // release: a permanent card freeze, reachable by any bearer-token
    // holder. Absence stays allowed (no presence requirement); only a
    // PRESENT, unparsable value is refused.
    for (const field of ["created_at", "updated_at", "deleted_at", "locked_at"] as const) {
      const v = it[field];
      if (v !== undefined && v !== null && Number.isNaN(Date.parse(String(v)))) {
        return {
          error: `invalid item at index ${i}: ${field} is not a parsable timestamp`,
          status: 400,
        };
      }
    }
  }

  // Column list and placeholders are both generated from the same column
  // constant, so count and order cannot drift apart.
  // A key missing from the values record binds undefined, which the driver
  // treats as NULL -- on a defaulted column that silently stores the default
  // instead of erroring, and nothing in this repo's typecheck/CI catches a
  // missing key; only the import test suite's real-value assertions do.
  const insert = db.prepare(
    `INSERT OR REPLACE INTO roadmap_items
       (${ROADMAP_IMPORT_COLUMNS.join(", ")})
     VALUES (${ROADMAP_IMPORT_COLUMNS.map(() => "?").join(", ")})`
  );
  const importAll = db.transaction((rows: Partial<RoadmapItem>[]) => {
    const dependencyIds = [...new Set([...projectRoadmapIds(projectKey), ...rows.map((it) => it.id!.trim())])];
    const skipped: string[] = [];
    const skipCodes = new Map<string, ImportSkipCode>();
    const skip = (id: string, code: ImportSkipCode): void => {
      skipped.push(id);
      skipCodes.set(id, code);
    };
    let imported = 0;
    for (const it of rows) {
      const id = it.id!.trim();
      // Read fresh on every iteration (not hoisted before the loop): a
      // duplicate id earlier in the same file already wrote through this same
      // transaction, and this lookup must see that write, not the pre-import
      // state, to skip/preserve correctly for the later duplicate too.
      const existingRow = getRoadmapRow(id);
      const existing = existingRow ? rowToRoadmapItem(existingRow) : null;
      // Judged on the stored row, whose project may differ from the one this import re-keys to; force
      // never reaches it.
      const held =
        existingRow && beginOrContinueExecution(existingRow, UNPROVEN_WRITER, "restructure", "/roadmap/import");
      if (held) {
        skip(id, held.code);
        continue;
      }
      // Unconditional skip on a locked card, no author comparison -- comparing
      // the claimed author against locked_by here would be a self-declared
      // bypass, since the author is never proven on this route.
      // This is also this route's entire defense against archiving a parked
      // card in place: a parked card is, by construction, locked, so this same
      // skip already refuses it, with force as the one conscious exemption.
      if (existing?.locked && !force) {
        skip(id, "lot_card_locked");
        continue;
      }
      const breach = existingRow && importLotBreach(existingRow, it, projectKey, placement?.brought ?? new Set());
      if (breach) throw new ImportRefused(breach);
      // Only carry the directive over for a coherent directive card (CT1);
      // ignore a stray directive on any other kind, matching upsert's rule.
      const importDirective =
        it.kind === "directive" && it.directive && DIRECTIVE_COMMANDS.includes(it.directive)
          ? it.directive
          : null;
      // Card 40ddf1f5 (defect 2): locked/locked_by/locked_at are now listed
      // explicitly, and default to the EXISTING row's value (never the table
      // DEFAULT) whenever the imported item omits the field -- REPLACE
      // deletes the row before reinserting, so any column left out of this
      // list used to fall back silently to its DEFAULT (locked=0), erasing
      // another card's lock state even on a wholly legitimate, unrelated
      // import. `!== undefined` (not `??`) so an explicit locked_by: null in
      // the file (a genuine unlock in a self-export) still takes effect,
      // instead of being masked by the existing-row fallback.
      const lockedVal = typeof it.locked === "boolean" ? it.locked : (existing?.locked ?? false);
      // Card ad6aa6ed: normalized the same way as `by` (lowercase). The
      // charset itself was already REFUSED for the whole import, above, if
      // any row's locked_by fell outside [a-z0-9:_-] -- only the case-fold
      // is left to do here.
      const lockedByVal =
        it.locked_by !== undefined
          ? typeof it.locked_by === "string"
            ? it.locked_by.toLowerCase()
            : null
          : (existing?.locked_by ?? null);
      const lockedAtVal =
        it.locked_at !== undefined
          ? typeof it.locked_at === "string"
            ? it.locked_at
            : null
          : (existing?.locked_at ?? null);
      // Same file-wins/existing-wins discipline as locked_by/locked_at, but
      // with no charset check: the value actually compared against this field
      // on every lock-acting route comes only from the resolved peers row,
      // never from request-body content, so a caller-supplied value here is
      // never trusted as an identity claim.
      const lockedGroupVal =
        it.locked_group !== undefined
          ? typeof it.locked_group === "string"
            ? it.locked_group
            : null
          : (existing?.locked_group ?? null);
      // Never read from the file: an export carries no credential, and a
      // file-supplied token would name an arbitrary lock holder.
      const lockedByTokenVal = existingRow?.locked_by_token ?? null;
      // Card aaf4537d: same file-wins/existing-wins discipline as the three
      // lock columns just above (a re-import of a parked card must not
      // silently unpark it, and a file that WAS built from a parked export
      // must faithfully restore the park).
      const lockParkedAtVal =
        it.lock_parked_at !== undefined
          ? typeof it.lock_parked_at === "string"
            ? it.lock_parked_at
            : null
          : (existing?.lock_parked_at ?? null);
      const lockParkedByVal =
        it.lock_parked_by !== undefined
          ? typeof it.lock_parked_by === "string"
            ? it.lock_parked_by.toLowerCase()
            : null
          : (existing?.lock_parked_by ?? null);
      // inactive follows the same file-wins/existing-wins discipline as
      // ordinary content fields, unlike operator_id which never trusts the file
      // -- but a refusal here skips this row only, not the whole batch.
      // The comparison reads the pre-write row, not the about-to-be-written
      // values, so a force-import re-carrying a row's own
      // already-inactive-and-claimed state round-trips without being refused.
      const existingInactive = existing?.inactive ?? false;
      const existingStatusVal = existing?.status ?? "idea";
      const existingLockedVal = existing?.locked ?? false;
      const nextInactiveVal = typeof it.inactive === "boolean" ? it.inactive : existingInactive;
      const nextStatusVal = it.status ?? existing?.status ?? "idea";
      if (refusesInactiveToggle(existingInactive, nextInactiveVal, author.operator_id !== undefined)) {
        skip(id, "lot_card_inactive");
        continue;
      }
      if (
        refusesInactiveClaim(existingInactive, existingStatusVal, existingLockedVal, nextStatusVal, lockedVal)
      ) {
        skip(id, "lot_card_inactive");
        continue;
      }
      // Membership is never read from the file. A rank belongs to its lot, so
      // the file's is ignored when the file or the stored row names a lot: it
      // would otherwise join the default queue, or overwrite a named one.
      // The file is untrusted: a lot_id of any other shape may stand for a named lot.
      const fileNamesLot = it.lot_id !== undefined && it.lot_id !== null && it.lot_id !== DEFAULT_ROADMAP_LOT_ID;
      const namesLot = fileNamesLot || isNamedRoadmapLot(existingRow?.lot_id);
      const importedQueue = queueForStatus(
        nextStatusVal,
        !namesLot && BROKER_MODE !== "replica" && it.queue !== undefined
          ? typeof it.queue === "number" && Number.isInteger(it.queue) && it.queue >= 1
            ? it.queue
            : null
          : (existing?.queue ?? null)
      );
      // A key present in the file wins, including an explicit null (a genuine
      // clear in a self-export); a key truly absent falls back to the existing
      // row; only a brand-new row falls back to the table default.
      // directive and target_peer_ids never fall back to the existing row,
      // since a partial import of a directive card would otherwise blank its
      // command and targets -- safe only because upstream validation already
      // refuses a directive item with no valid directive.
      const values: Record<RoadmapImportColumn, string | number | null> = {
        id,
        project_key: projectKey,
        kind: it.kind!,
        title: it.title!.trim(),
        description: importedText(it.description, existing?.description),
        rationale: importedText(it.rationale, existing?.rationale),
        context: importedText(it.context, existing?.context),
        priority: it.priority ?? existing?.priority ?? "could",
        value: it.value ?? existing?.value ?? "medium",
        effort: it.effort ?? existing?.effort ?? "medium",
        status: nextStatusVal,
        // Normalised on the way in rather than trusted: the file is an
        // untrusted input, and a role it invents must land as untriaged, not
        // as a value the rest of the code switches on.
        triage:
          it.triage !== undefined
            ? readTriage(typeof it.triage === "string" ? it.triage : null)
            : (existing?.triage ?? null),
        tags: JSON.stringify(
          it.tags !== undefined ? (cleanList(it.tags) ?? []) : (existing?.tags ?? [])
        ),
        depends_on: JSON.stringify(
          it.depends_on !== undefined
            ? (cleanList(it.depends_on) ?? []).map((entry) => {
                const match = matchDependency(entry, dependencyIds);
                return "id" in match ? match.id : entry;
              })
            : (existing?.depends_on ?? [])
        ),
        // Card 40ddf1f5 (defect 3): created_by/updated_by come from the
        // resolved, identity-checked author, never straight from the file's
        // own (untrusted) created_by/updated_by fields. created_by is
        // preserved from the existing row when re-importing a known card
        // (immutable attribution, like every other write path), and only
        // falls back to the resolved author for a brand-new row.
        created_by: existing?.created_by ?? by,
        updated_by: by,
        created_at: it.created_at ?? existing?.created_at ?? new Date().toISOString(),
        // updated_at is the one column an import legitimately stamps: the row
        // WAS just written, so a silent file means "now", not "keep the old".
        updated_at: it.updated_at ?? new Date().toISOString(),
        deleted_at:
          it.deleted_at !== undefined
            ? typeof it.deleted_at === "string"
              ? it.deleted_at
              : null
            : (existing?.deleted_at ?? null),
        queue: importedQueue,
        lot_id: lotForRank(existingRow?.lot_id, importedQueue),
        directive: importDirective,
        target_peer_ids: JSON.stringify(
          importDirective
            ? it.target_peer_ids !== undefined
              ? cleanPeerIds(it.target_peer_ids)
              : (existing?.target_peer_ids ?? [])
            : []
        ),
        locked: lockedVal ? 1 : 0,
        locked_by: lockedVal ? lockedByVal : null,
        locked_group: lockedVal ? lockedGroupVal : null,
        locked_by_token: lockedVal ? lockedByTokenVal : null,
        locked_at: lockedVal ? lockedAtVal : null,
        // Card edefff05: same discipline as created_by/updated_by above, not
        // the file-wins discipline the content fields use just above --
        // `it.operator_id` is UNTRUSTED file content, and this column exists
        // to prove which operator signed a write, so honouring a file-
        // declared value would let any import forge that proof for free.
        // COALESCE-equivalent of the SQL used on every other write path: a
        // freshly signed import (author.operator_id set) wins, otherwise the
        // existing row's value survives unchanged.
        operator_id: author.operator_id ?? existing?.operator_id ?? null,
        inactive: nextInactiveVal ? 1 : 0,
        lock_parked_at: lockParkedAtVal,
        lock_parked_by: lockParkedByVal,
        // Replication state is never file-declared, whatever the file says:
        // these columns are protocol bookkeeping, not content, and an import
        // that could set them would let any bearer-token holder rewrite a
        // card's merge base or forge a lock relay. Carried over from the
        // existing row (REPLACE would otherwise reset them to the table
        // default), table defaults for a new row -- `rev`/`content_rev` are
        // re-stamped by the INSERT trigger either way.
        rev: existingRow?.rev ?? 0,
        content_rev: existingRow?.content_rev ?? 0,
        sync_base_rev: existingRow?.sync_base_rev ?? null,
        sync_base: existingRow?.sync_base ?? null,
        sync_dirty: existingRow?.sync_dirty ?? 0,
        sync_state: existingRow?.sync_state ?? "clean",
        sync_remote: existingRow?.sync_remote ?? null,
        lock_scope: existingRow?.lock_scope ?? null,
        lock_relay: existingRow?.lock_relay ?? null,
        lock_relay_seen: existingRow?.lock_relay_seen ?? null,
        lock_contested_by: existingRow?.lock_contested_by ?? "[]",
        lock_release_owner: existingRow?.lock_release_owner ?? null,
        content_updated_at: null,
      };
      // An import is a copy of a snapshot: identical final content keeps the
      // local date, anything else carries the file's own date (null when the
      // file has none or an invalid one), never the import instant.
      values.content_updated_at =
        existing &&
        contentEquals(pickSyncContent(existing), pickSyncContent(rowToRoadmapItem(values as unknown as RoadmapRow)))
          ? existing.content_updated_at
          : readContentDate(it.content_updated_at);
      insert.run(...ROADMAP_IMPORT_COLUMNS.map((column) => values[column]));
      if (BROKER_MODE === "replica" && isTerminalStatus(nextStatusVal)) unnameTerminalCard(projectKey, id);
      // INSERT OR REPLACE fires the INSERT trigger, never the UPDATE one, so
      // the trigger that marks changed content dirty cannot see an import: a
      // replica has to flag the divergence itself, or the imported content
      // would sit here unpushed until the next pull overwrote it. Measured on
      // the content pick-list around the write, so re-importing an identical
      // file owes the upstream nothing. A brand-new row needs no flag: with no
      // `sync_base_rev` it is already pending as a card the upstream has never
      // seen.
      if (BROKER_MODE === "replica" && existing) {
        const before = pickSyncContent(existing);
        const after = pickSyncContent(rowToRoadmapItem(getRoadmapRow(id)!));
        if (!contentEquals(before, after)) {
          db.run("UPDATE roadmap_items SET sync_dirty = 1 WHERE id = ?", [id]);
        }
      }
      imported++;
    }
    // INSERT OR REPLACE deletes-then-reinserts, but the FTS table's own delete
    // trigger only fires on a REPLACE conflict when recursive triggers are
    // enabled -- off by default, and unset here, so the old FTS row survives
    // orphaned.
    // Fixed locally by rebuilding the FTS index inside this same transaction,
    // rather than flipping that setting globally, which would change trigger
    // semantics for every table to fix one route.
    if (imported > 0) {
      db.run(`INSERT INTO roadmap_fts(roadmap_fts) VALUES('rebuild')`);
    }
    const refusal = placement?.place(skipCodes);
    if (refusal) throw new ImportRefused(refusal);
    return { imported, skipped };
  });
  try {
    return importAll(items);
  } catch (e) {
    if (!(e instanceof ImportRefused)) throw e;
    const route = placement ? "/roadmap/import-lots" : "/roadmap/import";
    log.warn(`${route}: refused the whole file (${e.refusal.code}): ${e.refusal.error}`);
    return e.refusal;
  }
}

/**
 * The lot half of an import, in the transaction of its rows: every member is
 * judged against what the rows left stored, and a refusal undoes the whole file.
 * Bearer and `by` suffice, so a ranked lot's queue is never rewritten and a lot
 * under execution takes no change. On a replica with offline lots the same
 * transaction journals one entry, and a file whose entry could not travel is
 * refused whole.
 */
function handleRoadmapImportLots(body: RoadmapImportLotsRequest): RoadmapImportLotsResponse | LotRouteRefusal {
  const route = "/roadmap/import-lots";
  const write = resolveLotWrite(body, route);
  if ("error" in write) return write;
  const { by, projectKey, author } = write;
  if (body.format !== ROADMAP_FILE_FORMAT) return invalidLotRequest(`format must be '${ROADMAP_FILE_FORMAT}'`);
  const file = readRoadmapLotEntries(body.lots);
  if ("error" in file) return invalidLotRequest(file.error);
  const force = body.force === true;
  const lotsCreated: string[] = [];
  const cardsPlaced: string[] = [];
  const carried = new Set<string>(
    (Array.isArray(body.items) ? body.items : []).flatMap((item) => {
      const id = (item as { id?: unknown } | null)?.id;
      return typeof id === "string" ? [id.trim()] : [];
    })
  );
  // Read ahead of the rows, whose write already drops the rank of a card the file closes.
  const earlier = LOT_OFFLINE_REPLICA
    ? {
        lots: storedLotSnapshots(projectKey, file.lots.map((lot) => lot.id)),
        carried: new Map([...carried].flatMap((id) => {
          const row = getRoadmapRow(id);
          return row ? [[id, row] as const] : [];
        })),
      }
    : null;

  const place = (skipped: ReadonlyMap<string, ImportSkipCode>): LotRouteRefusal | null => {
    const ids = projectRoadmapIds(projectKey);
    const named = new Set<string>();
    const lotsWritten: string[] = [];
    const placesBefore = new Map<string, CardPlace>();
    for (const { members, ...lot } of file.lots) {
      const stored = db
        .query("SELECT closed_at FROM roadmap_lots WHERE project_key = ? AND id = ?")
        .get(projectKey, lot.id) as { closed_at: string | null } | null;
      const closed = lot.closed_at !== null;
      if (stored && (stored.closed_at !== null) !== closed) {
        return {
          error: `lot '${lot.id}' is ${closed ? "open" : "closed"} here and ${closed ? "closed" : "open"} in the file`,
          status: 409,
          code: "lot_closed",
        };
      }
      const moves: { row: RoadmapRow; rank: number | null }[] = [];
      const ranks = new Map<string, number>();
      for (const { card, rank } of members) {
        const match = matchDependency(card, ids);
        if ("ambiguous" in match) {
          return invalidLotRequest(`ambiguous card prefix '${card}' (${match.ambiguous} matches)`);
        }
        const row = "id" in match ? getRoadmapRow(match.id) : null;
        if (!row) {
          return { error: `no card of this project matches '${card}'`, status: 404, code: "lot_unknown_card" };
        }
        // A content push never changes a card's project upstream, which would refuse an entry naming this one
        // there, or never learn of it where it kept its lot and rank.
        const was = earlier?.carried.get(row.id);
        if (was && was.sync_base_rev !== null && was.project_key !== projectKey) {
          return { error: `item '${row.id}' is held upstream under another project`, status: 404, code: "lot_unknown_card" };
        }
        if (named.has(row.id)) return invalidLotRequest(`card '${row.id}' is named twice`);
        named.add(row.id);
        const skippedAs = skipped.get(row.id);
        if (skippedAs) {
          return { error: `item '${row.id}' would be left as stored`, status: 409, code: skippedAs };
        }
        if (isNamedRoadmapLot(row.lot_id) && row.lot_id !== lot.id) {
          return { error: `item '${row.id}' is in another lot`, status: 409, code: "lot_mismatch" };
        }
        if (row.kind === "directive") {
          return { error: `directive item '${row.id}' cannot join a named lot`, status: 400, code: "lot_directive" };
        }
        const terminal = isTerminalStatus(row.status);
        if (rank !== null && terminal) {
          return { error: `item '${row.id}' is ${row.status} and cannot be queued`, status: 400, code: "lot_card_terminal" };
        }
        if (closed && !terminal) {
          return { error: `lot '${lot.id}' is closed and takes no open card ('${row.id}')`, status: 409, code: "lot_closed" };
        }
        if (rank !== null && row.inactive === 1) {
          return { error: `item '${row.id}' is inactive and cannot be queued`, status: 403, code: "lot_card_inactive" };
        }
        if (rank !== null) ranks.set(row.id, rank);
        if (row.lot_id !== lot.id || (rank !== null && row.queue !== rank)) moves.push({ row, rank });
      }
      // A written row keeps its stored lot, so one its members leave out would stay in it unjudged.
      const held = db
        .query("SELECT id FROM roadmap_items WHERE project_key = ? AND lot_id = ?")
        .all(projectKey, lot.id) as { id: string }[];
      const unlisted = held.find(({ id }) => carried.has(id) && !skipped.has(id) && !named.has(id));
      if (unlisted) {
        return {
          error: `item '${unlisted.id}' is in lot '${lot.id}' but is not one of its members in the file`,
          status: 409,
          code: "lot_mismatch",
        };
      }

      const ranked = db
        .query("SELECT id, queue FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL")
        .all(projectKey, lot.id) as { id: string; queue: number }[];
      if (ranked.length > 0 && (ranked.length !== ranks.size || ranked.some((c) => ranks.get(c.id) !== c.queue))) {
        return {
          error: `lot '${lot.id}' already holds ranked cards the file does not repeat`,
          status: 409,
          code: "lot_queue_stale",
        };
      }
      if (moves.length > 0) {
        const judged = judgeNamedLot(projectKey, lot.id, UNPROVEN_WRITER, { kind: "restructure" }, route, "the lot");
        if ("error" in judged) return judged;
      }
      for (const { row } of moves) {
        if (strandsOpenSend(row, lot.id)) {
          return { error: `item '${row.id}' has a send still open`, status: 409, code: "lot_open_send" };
        }
        // A row this file carried was judged on its lock when it was written.
        if (row.locked === 1 && !force && !carried.has(row.id)) {
          return { error: `item '${row.id}' is locked`, status: 409, code: "lot_card_locked" };
        }
      }

      if (!stored) {
        const open = db
          .query("SELECT color FROM roadmap_lots WHERE project_key = ? AND closed_at IS NULL")
          .all(projectKey) as { color: number | null }[];
        const color = closed ? null : (lot.color ?? allocateLotColor(open));
        db.run(
          "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [projectKey, lot.id, lot.name, lot.created_by, lot.created_at, lot.closed_at, color]
        );
        lotsCreated.push(lot.id);
      }
      // A lot listed as it stands is no gesture: journaled, it would carry what content writes did to its waves.
      if (!stored || moves.length > 0) lotsWritten.push(lot.id);
      for (const { row, rank } of moves) {
        const before = earlier?.carried.get(row.id) ?? row;
        placesBefore.set(row.id, { lot_id: before.lot_id, queue: before.queue });
        db.run("UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", [lot.id, rank, row.id]);
        // A restored row keeps the author and date its file gave it.
        if (!carried.has(row.id)) {
          db.run("UPDATE roadmap_items SET updated_by = ?, updated_at = datetime('now') WHERE id = ?", [by, row.id]);
        }
        cardsPlaced.push(row.id);
      }
    }
    if (!earlier) return null;
    const unfit = journalLotGesture(projectKey, lotsWritten, earlier.lots, placesBefore, true);
    if (unfit !== null) {
      return {
        error: "the journal entry of this import would pass the bounds or the grammar of a lot mutation",
        status: unfit === "lot_delta_too_large" ? 413 : 400,
        code: unfit,
      };
    }
    clearRankOnlyDirty(projectKey);
    return null;
  };

  const written = handleRoadmapImport(
    { ...body, items: body.items ?? [] },
    { author, brought: new Set(file.lots.map((lot) => lot.id)), place }
  );
  if ("error" in written) return "code" in written ? written : invalidLotRequest(written.error);
  return { ...written, lots_created: lotsCreated, cards_placed: cardsPlaced };
}

// --- Roadmap replication: the routes an upstream broker serves (§7) ---

/**
 * A replica_id is an identifier, not a credential (the Bearer token is the
 * credential): it is validated for SHAPE because it is concatenated into the
 * `"<peer_id>@<replica_id>"` contested-holder tags, where a stray '@' or a
 * quote would corrupt an entry the operator reads.
 */
const REPLICA_ID_REGEX = /^[a-z0-9][a-z0-9_-]{7,63}$/;
/** Upstream round-trip budget. A pass that hangs here delays every later pass. */
const SYNC_HTTP_TIMEOUT_MS = 10_000;

function parseStringList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch (e) {
    log.warn("roadmap sync: a stored JSON list could not be parsed, read as empty", e);
    return [];
  }
}

/**
 * Integers off the wire, refused rather than clamped. `Number.isInteger`
 * rejects NaN and Infinity as well as floats -- every `<`/`>` comparison
 * against NaN is false, so a clamp alone would let it through silently.
 */
function syncInteger(
  value: unknown,
  name: string,
  min: number
): number | { error: string; status: number } {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return { error: `${name} must be an integer`, status: 400 };
  }
  if (value < min) return { error: `${name} must be >= ${min}`, status: 400 };
  return value;
}

function syncReplicaId(value: unknown): string | { error: string; status: number } {
  if (typeof value !== "string" || !REPLICA_ID_REGEX.test(value)) {
    return { error: "replica_id must be 8 to 64 chars of [a-z0-9_-]", status: 400 };
  }
  return value;
}

/**
 * The three upstream-only routes. A replica refuses to serve them so no chain
 * of replicas -- and no cycle -- can form; 403 because the refusal is about
 * WHO may ask (a replica is nobody's upstream), not about the request's shape.
 */
function refuseWhenReplica(route: string): { error: string; status: number } | null {
  if (BROKER_MODE !== "replica") return null;
  log.warn(`${route}: refused, a replica broker never serves the upstream sync routes`);
  return {
    error: `${route} is served by an upstream broker only -- this broker is a replica`,
    status: 403,
  };
}

/**
 * The three upstream-only routes again, on the ROLE side. Serving replicas is
 * an opt-in: it grants any holder of this broker's token the right to write
 * card content under authors this broker cannot verify, and to claim its work
 * locks for them. A broker that was only ever meant to serve its own agents
 * has a token for that reason alone, so the role is asked for separately and
 * refused when absent. 403, like the two neighbours: the request is
 * well-formed, this deployment simply does not play that part.
 */
function requireServeReplicas(route: string): { error: string; status: number } | null {
  if (SERVE_REPLICAS) return null;
  log.warn(`${route}: refused, this broker is not configured to serve replicas`);
  return {
    error: `${route} is not served here: replication routes require serve_replicas to be enabled on this broker`,
    status: 403,
  };
}

/**
 * The three upstream-only routes again, on the credential side. A replica
 * writes content, and claims locks, for identities this broker cannot verify
 * itself: the shared broker_token IS what that relay rests on. A deployment
 * that configures none leaves them open to anyone who can reach the port --
 * including a push, which writes card content under any author and does not
 * apply the work-lock guard -- so they are not served at all rather than
 * served unauthenticated. 403: the request is well-formed, the deployment
 * simply grants nobody the right to make it.
 */
function requireBrokerToken(route: string): { error: string; status: number } | null {
  if (BROKER_TOKEN) return null;
  log.warn(`${route}: refused, replication routes require a configured broker_token`);
  return {
    error: `${route} is not served here: replication routes require a configured broker_token`,
    status: 403,
  };
}

type OtherBrokerRefusal = { error: string; status: 409; code: "lot_broker_mismatch" };

/**
 * Refuses a request whose replica meant another broker, ahead of any read or write for it. Judged
 * whenever the request names one, this broker's offline flag aside: ignoring the name would apply the request.
 */
function refuseOtherBroker(route: string, expected: unknown): OtherBrokerRefusal | null {
  if (expected === undefined || expected === BROKER_ID) return null;
  log.warn(`${route}: refused (409 lot_broker_mismatch), the request is meant for another broker`);
  return { error: `${route}: this request is meant for another broker`, status: 409, code: "lot_broker_mismatch" };
}

/** A request naming the broker it is meant for is answered with this broker's own id, refusals included. */
function namedAnswer(request: unknown, answer: object, status = 200): Response {
  const named = (Object(request) as { expected_broker_id?: unknown }).expected_broker_id !== undefined;
  return Response.json(named ? { ...answer, broker_id: BROKER_ID } : answer, { status });
}

/**
 * The two replica-only routes. 409, not 400: the request is well-formed and
 * the caller is entitled to it, the deployment simply has no replication state
 * to answer with -- and the distinct status keeps this refusal apart from the
 * 403 above in the logs.
 */
function requireReplica(route: string): { error: string; status: number } | null {
  if (BROKER_MODE === "replica") return null;
  return {
    error: `${route} exists on a replica broker only -- this broker runs in '${BROKER_MODE}' mode`,
    status: 409,
  };
}

// --- Peer federation: the routes an upstream broker serves ---

/** A replica names its peer by sha256(instance_token) truncated: 32 hex chars, never the token. */
const RELAY_REF_REGEX = /^[a-f0-9]{32}$/;
/** A replica carries agents, not a fleet: the cap on one pass, both ways. */
const FEDERATION_MAX_PEERS = 200;
const FEDERATION_MAX_MESSAGES = 200;
const FEDERATION_MAX_ACK = 1000;
/** Groups one pass may present: a replica's agents span a handful, never hundreds. */
const FEDERATION_MAX_GROUPS = 50;
/** The shape computeGroupId produces: sha256 truncated to 32 hex chars, or the literal 'default'. */
const GROUP_ID_REGEX = /^[a-f0-9]{32}$/;
/** Every string off the federation wire lands in a TEXT column: bounded, never trusted for length. */
const FEDERATION_MAX_FIELD = 4096;

/** The same three guards as the roadmap sync routes, in the same order. */
function federationGuards(route: string): { error: string; status: number } | null {
  return refuseWhenReplica(route) ?? requireServeReplicas(route) ?? requireBrokerToken(route);
}

function boundedText(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.slice(0, FEDERATION_MAX_FIELD) : fallback;
}

function boundedNullable(value: unknown): string | null {
  return typeof value === "string" ? value.slice(0, FEDERATION_MAX_FIELD) : null;
}

/**
 * The display name of a relayed row. Sticky on the PROPOSAL, not on the
 * shape of the name: while the replica proposes the same name it proposed
 * last time (relay_base), the row keeps whatever it was given, so a name
 * freed later does not rename an agent under its peers' feet. A different
 * proposal (a local set_id) is granted when free or already this row's, else
 * suffixed the way deriveDefaultId does.
 */
function relayedDisplayName(
  proposed: string,
  groupId: GroupId,
  existing: { instance_token: string; peer_id: string; relay_base: string | null } | null
): string {
  if (existing && existing.relay_base === proposed) return existing.peer_id;
  const self = existing?.instance_token ?? "";
  const taken = (name: string): boolean =>
    RESERVED_PEER_IDS.includes(name) ||
    db
      .query("SELECT 1 FROM peers WHERE peer_id = ? AND group_id = ? AND instance_token <> ?")
      .get(name, groupId, self) !== null;
  if (!taken(proposed)) return proposed;
  for (let suffix = 2; suffix <= 1000; suffix++) {
    const candidate = `${proposed}-${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  return `${proposed}-${Date.now().toString(36)}`;
}

type PeerRow = Omit<Peer, "activity_status">;

/** Pick-list: what a replica learns about a remote peer. No token, no PID, no relay key. */
function toFederatedPeer(p: PeerRow): FederatedPeer {
  const telemetry = resolvePeerTelemetry(p);
  return {
    peer_id: p.peer_id,
    group_id: p.group_id,
    host: p.host,
    cwd: p.cwd,
    git_root: p.git_root,
    project_key: p.project_key,
    summary: p.summary,
    role: p.role,
    status: p.status,
    last_seen: p.last_seen,
    last_activity_at: p.last_activity_at,
    via: p.via ?? "upstream",
    ...(telemetry ? { telemetry: telemetryFields(telemetry) } : {}),
  };
}

function handleFederationSync(
  body: FederationSyncRequest
): FederationSyncResponse | { error: string; status: number } {
  const refused = federationGuards("/federation/sync");
  if (refused) return refused;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  if (!Array.isArray(body.peers)) return { error: "peers must be an array", status: 400 };
  if (body.peers.length > FEDERATION_MAX_PEERS) {
    return { error: `peers carries at most ${FEDERATION_MAX_PEERS} entries per pass`, status: 400 };
  }
  if (!Array.isArray(body.groups)) return { error: "groups must be an array", status: 400 };
  if (body.groups.length > FEDERATION_MAX_GROUPS) {
    return { error: `groups carries at most ${FEDERATION_MAX_GROUPS} entries per pass`, status: 400 };
  }
  for (const g of body.groups) {
    if (
      !g ||
      typeof g !== "object" ||
      typeof g.group_id !== "string" ||
      !(isTofuExemptGroup(g.group_id) || GROUP_ID_REGEX.test(g.group_id))
    ) {
      return { error: "group_id must be 32 hex chars or 'default'", status: 400 };
    }
  }
  for (const p of body.peers) {
    if (!p || typeof p !== "object" || typeof p.relay_ref !== "string" || !RELAY_REF_REGEX.test(p.relay_ref)) {
      return { error: "relay_ref must be 32 hex chars", status: 400 };
    }
  }
  const ack = Array.isArray(body.ack)
    ? body.ack.filter((id): id is number => typeof id === "number" && Number.isInteger(id)).slice(0, FEDERATION_MAX_ACK)
    : [];
  const { response, telemetry } = federationSyncTx(replicaId, body.groups, body.peers, ack, new Date().toISOString());
  applyTelemetryImports(telemetry);
  return response;
}

/**
 * One transaction: pin or check every group (the /register TOFU, per group),
 * upsert the caller's relayed rows, mark its absent ones dormant, apply its
 * ack, then answer with the directory and the waiting messages -- computed
 * AFTER the ack so an acked message never rides the same response.
 */
const federationSyncTx = db.transaction(
  (
    replicaId: string,
    groups: FederationSyncRequest["groups"],
    peers: FederationRelayPeer[],
    ack: number[],
    now: string
  ): { response: FederationSyncResponse; telemetry: TelemetryImportAction[] } => {
    const via = replicaId.slice(0, RELAY_ID_CHARS);
    const directory = new Map<string, unknown>();
    const accepted = new Set<GroupId>();
    const refusedGroups: FederationSyncResponse["refused_groups"] = [];
    // A group is PINNED only when a presented peer lives in it: listing a
    // group is not registering in it. One without peers is still checked
    // against its pinned secret when it exists, and never created otherwise.
    const populated = new Set(peers.map((p) => p.group_id).filter((g): g is string => typeof g === "string"));
    for (const g of groups) {
      const hash = typeof g.group_secret_hash === "string" ? g.group_secret_hash : null;
      if (isTofuExemptGroup(g.group_id)) {
        accepted.add(g.group_id);
        continue;
      }
      const existing = db.query("SELECT secret_hash FROM groups WHERE group_id = ?").get(g.group_id) as
        | { secret_hash: string | null }
        | null;
      if (existing) {
        if (!safeEqual(existing.secret_hash, hash)) {
          log.warn(`federation sync: replica ${via} presented a divergent secret for a group, refused`, {
            group_id: g.group_id,
          });
          refusedGroups.push({ group_id: g.group_id, reason: "group_secret_hash mismatch (TOFU rejected)" });
          continue;
        }
      } else if (populated.has(g.group_id)) {
        db.run("INSERT INTO groups (group_id, secret_hash, name, created_at) VALUES (?, ?, NULL, ?)", [
          g.group_id,
          hash,
          now,
        ]);
      } else {
        continue;
      }
      accepted.add(g.group_id);
    }

    const present: InstanceToken[] = [];
    const assigned: FederationSyncResponse["assigned"] = [];
    for (const p of peers) {
      if (typeof p.peer_id !== "string" || !PEER_ID_REGEX.test(p.peer_id)) {
        log.warn(`federation sync: replica ${via} proposed an invalid peer_id, skipped`, {
          peer_id: String(p.peer_id).slice(0, 64),
        });
        continue;
      }
      if (typeof p.group_id !== "string" || !accepted.has(p.group_id)) {
        log.warn(`federation sync: replica ${via} relayed a peer in a group it did not present or was refused, skipped`, {
          peer_id: p.peer_id,
          group_id: String(p.group_id).slice(0, 64),
        });
        continue;
      }
      const existing = db
        .query("SELECT instance_token, peer_id, group_id, relay_base FROM peers WHERE relay_id = ? AND relay_ref = ?")
        .get(replicaId, p.relay_ref) as
        | { instance_token: string; peer_id: string; group_id: GroupId; relay_base: string | null }
        | null;
      if (existing && existing.group_id !== p.group_id) {
        // A peer never changes group under one token (switch_group registers
        // anew), so a moved relay_ref is not this row: ignored, and the row
        // goes dormant as absent rather than being rewritten into a group
        // where its name may already be held.
        log.warn(`federation sync: replica ${via} re-presented a relayed peer under another group, ignored`, {
          peer_id: p.peer_id,
          relay_ref: p.relay_ref,
        });
        continue;
      }
      const name = relayedDisplayName(p.peer_id, p.group_id, existing);
      const host = boundedText(p.host, "");
      const cwd = boundedText(p.cwd, "");
      const gitRoot = boundedNullable(p.git_root);
      const projectKey = normalizeIncomingProjectKey(p.project_key, { host, client_pid: 0 });
      const summary = boundedText(p.summary, "");
      const role = normalizeRole(p.role);
      const lastActivityAt = boundedNullable(p.last_activity_at);
      if (existing) {
        db.run(
          `UPDATE peers
             SET peer_id = ?, relay_base = ?, status = 'active', last_seen = ?, host = ?, cwd = ?,
                 git_root = ?, project_key = ?, summary = ?, role = ?, last_activity_at = ?, via = ?
           WHERE instance_token = ?`,
          [name, p.peer_id, now, host, cwd, gitRoot, projectKey, summary, role, lastActivityAt, via, existing.instance_token]
        );
        present.push(existing.instance_token);
        if (p.telemetry !== undefined) directory.set(existing.instance_token, p.telemetry);
      } else {
        // The internal token is minted here and never returned: the replica
        // addresses this row by (replica_id, relay_ref) only.
        const token = randomUUID();
        db.run(
          `INSERT INTO peers
             (instance_token, peer_id, group_id, pid, cwd, git_root, tty, summary, registered_at, last_seen,
              last_activity_at, host, client_pid, project_key, claude_cli_pid, role, status, relay_id, relay_ref, relay_base, via)
           VALUES (?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, NULL, ?, 'active', ?, ?, ?, ?)`,
          [token, name, p.group_id, cwd, gitRoot, summary, now, now, lastActivityAt, host, projectKey, role, replicaId, p.relay_ref, p.peer_id, via]
        );
        present.push(token);
        if (p.telemetry !== undefined) directory.set(token, p.telemetry);
      }
      assigned.push({ relay_ref: p.relay_ref, peer_id: name });
    }

    const notPresent = present.length ? `AND instance_token NOT IN (${present.map(() => "?").join(", ")})` : "";
    db.run(
      `UPDATE peers SET status = 'dormant', last_seen = ? WHERE relay_id = ? AND status = 'active' ${notPresent}`,
      [now, replicaId, ...present]
    );

    if (ack.length) {
      db.run(
        `UPDATE messages SET delivered = 1
          WHERE id IN (${ack.map(() => "?").join(", ")})
            AND to_token IN (SELECT instance_token FROM peers WHERE relay_id = ?)`,
        [...ack, replicaId]
      );
    }

    const acceptedList = [...accepted];
    let remotePeers: FederatedPeer[] = [];
    let messages: FederatedMessage[] = [];
    if (acceptedList.length) {
      const groupsIn = acceptedList.map(() => "?").join(", ");
      const sentinelsIn = SENTINEL_INSTANCE_TOKENS.map(() => "?").join(", ");
      const rows = db
        .query(
          `SELECT * FROM peers
            WHERE status = 'active' AND group_id IN (${groupsIn})
              AND (relay_id IS NULL OR relay_id <> ?)
              AND instance_token NOT IN (${sentinelsIn})
            ORDER BY group_id, peer_id`
        )
        .all(...acceptedList, replicaId, ...SENTINEL_INSTANCE_TOKENS) as PeerRow[];
      remotePeers = rows.map(toFederatedPeer);
      // A sentinel sender never crosses: Deck announcements and the operator
      // inbox are local to each broker.
      const waiting = db
        .query(
          `SELECT m.id, m.from_token, m.group_id, m.text, m.sent_at, m.from_context_pct, m.from_context_observed_at,
                  p.relay_ref AS to_ref
             FROM messages m JOIN peers p ON p.instance_token = m.to_token
            WHERE m.delivered = 0 AND p.relay_id = ? AND p.status = 'active'
              AND p.group_id IN (${groupsIn})
              AND m.from_token NOT IN (${sentinelsIn})
            ORDER BY m.id ASC
            LIMIT ?`
        )
        .all(replicaId, ...acceptedList, ...SENTINEL_INSTANCE_TOKENS, FEDERATION_MAX_MESSAGES) as {
        id: number;
        from_token: InstanceToken;
        group_id: GroupId;
        text: string;
        sent_at: string;
        from_context_pct: number | null;
        from_context_observed_at: number | null;
        to_ref: string;
      }[];
      messages = waiting.map((m) => ({
        id: m.id,
        to_ref: m.to_ref,
        ...resolveSenderMeta(m.from_token),
        group_id: m.group_id,
        text: m.text,
        sent_at: m.sent_at,
        ...persistedContextFields(m),
      }));
    }
    return {
      response: { upstream_id: BROKER_ID, assigned, peers: remotePeers, messages, refused_groups: refusedGroups },
      telemetry: [{ kind: "replace", namespace: replicaId, directory }],
    };
  }
);

// One warning per door and remote broker: the drop is identical whatever the bad value, so more lines add only noise.
function federatedContextPair(
  wire: { from_context_pct?: unknown; from_context_observed_at?: unknown },
  door: "send" | "pull",
  scope: string
): MessageContextSnapshot | null {
  if (wire.from_context_pct === undefined && wire.from_context_observed_at === undefined) return null;
  const pair = validateMessageContextPair(wire.from_context_pct, wire.from_context_observed_at);
  if (!pair) {
    federationWarnOnce(
      `context-pair:${door}:${scope.slice(0, 64)}`,
      "federation: a message carried an invalid sender context pair, the pair was dropped and the message kept",
      { door, pct_type: typeof wire.from_context_pct, observed_at_type: typeof wire.from_context_observed_at }
    );
  }
  return pair;
}

/**
 * The sender is resolved as an OBJECT first -- the row relayed by this very
 * caller under from_ref -- so a replica can only ever speak for its own peers;
 * the delivery itself is the ordinary send with that row's internal token.
 */
async function handleFederationSend(
  body: FederationSendRequest
): Promise<SendMessageResponse | { error: string; status: number }> {
  const refused = federationGuards("/federation/send");
  if (refused) return refused;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  if (typeof body.from_ref !== "string" || !RELAY_REF_REGEX.test(body.from_ref)) {
    return { error: "from_ref must be 32 hex chars", status: 400 };
  }
  if (typeof body.to_peer_id !== "string" || !body.to_peer_id) return { error: "to_peer_id is required", status: 400 };
  if (typeof body.text !== "string" || body.text.length > MESSAGE_TEXT_MAX) {
    return { error: `text must be a string of at most ${MESSAGE_TEXT_MAX} characters`, status: 400 };
  }
  if (body.to_peer_id === OPERATOR_PEER_ID) {
    return {
      error: "the operator inbox is local to each broker and never federated: a relayed peer cannot message this broker's operator",
      status: 400,
    };
  }
  const sender = db
    .query("SELECT instance_token FROM peers WHERE relay_id = ? AND relay_ref = ?")
    .get(replicaId, body.from_ref) as { instance_token: InstanceToken } | null;
  if (!sender) return { error: "from_ref is not a peer relayed by this replica", status: 404 };
  return handleSendMessage(
    { from_token: sender.instance_token, to_peer_id: body.to_peer_id, text: body.text },
    { kind: "federated", snapshot: federatedContextPair(body, "send", replicaId) }
  );
}

/**
 * Pick-list, not a rest-spread: `locked_by_token` and `operator_id` must never
 * cross the replication boundary in either direction, and a rest-spread would
 * ship the next column added to the table along with them. Listing every field
 * makes an omission a compile error and an addition a conscious line.
 */
function rowToSyncRow(row: RoadmapRow): RoadmapSyncRow {
  const item = publicRoadmapItem(row);
  return {
    id: item.id,
    project_key: item.project_key,
    kind: item.kind,
    title: item.title,
    description: item.description,
    rationale: item.rationale,
    context: item.context,
    priority: item.priority,
    value: item.value,
    effort: item.effort,
    status: item.status,
    triage: item.triage,
    tags: item.tags,
    depends_on: item.depends_on,
    created_by: item.created_by,
    updated_by: item.updated_by,
    created_at: item.created_at,
    updated_at: item.updated_at,
    content_updated_at: item.content_updated_at,
    deleted_at: item.deleted_at,
    queue: item.queue,
    lot_id: item.lot_id,
    // `queue` means the default lot's rank, so a named lot's travels beside it.
    ...(isNamedRoadmapLot(row.lot_id) ? { lot_rank: row.queue } : {}),
    directive: item.directive,
    target_peer_ids: item.target_peer_ids,
    locked: item.locked,
    locked_by: item.locked_by,
    locked_at: item.locked_at,
    locked_group: item.locked_group,
    inactive: item.inactive,
    lock_parked_at: item.lock_parked_at,
    lock_parked_by: item.lock_parked_by,
    sync_state: item.sync_state,
    lock_scope: item.lock_scope,
    lock_contested_by: item.lock_contested_by,
    rev: row.rev,
    content_rev: row.content_rev,
  };
}

function handleRoadmapSyncPull(
  body: RoadmapSyncPullRequest
): RoadmapSyncPullResponse | { error: string; status: number } {
  const refused = refuseWhenReplica("/roadmap/sync/pull");
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas("/roadmap/sync/pull");
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken("/roadmap/sync/pull");
  if (unauthenticated) return unauthenticated;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  const since = syncInteger(body.since_rev, "since_rev", 0);
  if (typeof since !== "number") return since;
  let limit = SYNC_PULL_LIMIT_MAX;
  if (body.limit !== undefined) {
    const asked = syncInteger(body.limit, "limit", 1);
    if (typeof asked !== "number") return asked;
    // Capped, not refused: the cap is a server-side page size, and a caller
    // asking for more simply gets a page plus a cursor to continue with.
    limit = Math.min(asked, SYNC_PULL_LIMIT_MAX);
  }
  const queue_revs: Record<string, number> = {};
  for (const state of db
    .query("SELECT project_key, rev FROM roadmap_queue_state WHERE lot_id = ?")
    .all(DEFAULT_ROADMAP_LOT_ID) as { project_key: string; rev: number }[]) {
    queue_revs[state.project_key] = state.rev;
  }
  const lot_queue_revs: Record<string, Record<string, number>> = {};
  for (const state of db
    .query("SELECT project_key, lot_id, rev FROM roadmap_queue_state")
    .all() as { project_key: string; lot_id: string; rev: number }[]) {
    (lot_queue_revs[state.project_key] ??= {})[state.lot_id] = state.rev;
  }
  const lots = shownRoadmapLots();
  const asksOffline = LOT_OFFLINE_UPSTREAM && body.lot_offline_protocol === 1;
  const cursors: LotPageCursors = { facts_since: 0, conflicts_since: 0, tombstones_since: 0, lot_states_since: 0 };
  for (const name of asksOffline ? LOT_CURSOR_NAMES : []) {
    if (body[name] === undefined) continue;
    const asked = syncInteger(body[name], name, 0);
    if (typeof asked !== "number") return asked;
    cursors[name] = asked;
  }
  const rows = db
    .query("SELECT * FROM roadmap_items WHERE rev > ? ORDER BY rev LIMIT ?")
    .all(since, limit) as RoadmapRow[];
  const items = rows.map(rowToSyncRow);
  // The last row of an ORDER BY rev page carries the greatest rev; an empty
  // page leaves the cursor where it was.
  const next_rev = items.length > 0 ? items[items.length - 1]!.rev : since;
  return {
    items,
    next_rev,
    queue_revs,
    lot_protocol: 2,
    lot_queue_revs,
    lots,
    ...(LOT_OFFLINE_UPSTREAM ? { lot_offline_protocol: 1 as const } : {}),
    // A page filled to its limit may have a successor, so it is not known to be the last.
    ...(asksOffline ? offlineLotPage(cursors, rows.length < limit) : {}),
  };
}

const LOT_CURSOR_NAMES = [
  "facts_since",
  "conflicts_since",
  "tombstones_since",
  "lot_states_since",
  "lot_states_high_water",
] as const;
type LotPageCursors = Required<Pick<RoadmapSyncPullRequest, Exclude<(typeof LOT_CURSOR_NAMES)[number], "lot_states_high_water">>> &
  Pick<RoadmapSyncPullRequest, "lot_states_high_water">;

/**
 * What a pull adds for lots processed offline. A caller adopts bases and ranks
 * only from a pull whose `snapshot_complete` is true: until then a lot revision
 * may name cards, facts or conflicts it has not received. Lot states stop at the
 * change number current when their reading started, so that writes cannot keep
 * it open: a lot moved past it comes in the next reading.
 */
function offlineLotPage(cursors: LotPageCursors, itemsFinal: boolean) {
  const facts = lotFactsAfter(cursors.facts_since);
  const changed = lotConflictsAfter(cursors.conflicts_since);
  const tombstones = db
    .query(
      `SELECT project_key, lot_id, closed_at, final_queue_rev, seq FROM roadmap_lot_tombstones
        WHERE seq > ? ORDER BY seq LIMIT ?`
    )
    .all(cursors.tombstones_since, LOT_TOMBSTONE_PAGE) as (RoadmapLotTombstone & { seq: number })[];
  const latest = (
    db.query("SELECT COALESCE(MAX(change_seq), 0) AS seq FROM roadmap_lot_sync_state").get() as { seq: number }
  ).seq;
  const highWater = cursors.lot_states_high_water ?? latest;
  const states = db
    .query(
      `SELECT l.project_key, l.id AS lot_id, s.coordination_rev AS upstream_rev, s.change_seq
         FROM roadmap_lot_sync_state s JOIN roadmap_lots l ON l.project_key = s.project_key AND l.id = s.lot_id
        WHERE s.change_seq > ? AND s.change_seq <= ? ORDER BY s.change_seq LIMIT ?`
    )
    .all(cursors.lot_states_since, highWater, LOT_STATE_PAGE) as (RoadmapLotUpstreamRev & { change_seq: number })[];
  const statesFinal = states.length < LOT_STATE_PAGE;
  const complete =
    itemsFinal && facts.final && changed.final && statesFinal && tombstones.length < LOT_TOMBSTONE_PAGE;
  return {
    broker_id: BROKER_ID,
    lot_states: states.map(({ change_seq: _, ...state }) => state),
    lot_states_next: statesFinal ? highWater : states.at(-1)!.change_seq,
    lot_states_high_water: highWater,
    ...facts.page,
    lot_conflicts: changed.conflicts.map(lotConflictSummary),
    conflicts_next: changed.next,
    tombstones: tombstones.map(({ seq: _, ...tombstone }) => tombstone),
    tombstones_next: tombstones.at(-1)?.seq ?? cursors.tombstones_since,
    snapshot_complete: complete,
    // Past the high-water mark, a lot moved while the reading went on: its listed revision is behind its cards.
    ...(complete ? { lot_states_latest: latest } : {}),
  };
}

// --- Lot conflicts as read outside this database: rebuilt field by field, never the stored JSON ---

const LOT_FINGERPRINT_REGEX = /^[0-9a-f]{64}$/;
const LOT_CONFLICT_SUMMARY_COLUMNS =
  "c.conflict_id, c.project_key, c.revision, c.lot_ids, c.card_ids, c.reasons, c.merged_into, c.resolution_id, c.change_seq";

interface LotConflictSummaryRow {
  conflict_id: string;
  project_key: string;
  revision: number;
  lot_ids: string;
  card_ids: string;
  reasons: string;
  merged_into: string | null;
  resolution_id: string | null;
  change_seq: number;
}

const storedStrings = (raw: string): string[] =>
  (JSON.parse(raw) as unknown[]).filter((value): value is string => typeof value === "string");

function lotConflictSummary(row: LotConflictSummaryRow): RoadmapLotConflictSummary {
  return {
    conflict_id: row.conflict_id,
    project_key: row.project_key,
    revision: row.revision,
    lot_ids: storedStrings(row.lot_ids),
    card_ids: storedStrings(row.card_ids),
    reasons: storedStrings(row.reasons),
    state: row.merged_into !== null ? "merged" : row.resolution_id !== null ? "resolved" : "open",
    merged_into: row.merged_into,
    resolution_id: row.resolution_id,
  };
}

/**
 * The conflicts changed after `since`, or only the open ones of a project: as many as both bounds of a page
 * allow, one at least. Their stored lists are measured before any is loaded.
 */
function lotConflictsAfter(
  since: number,
  openIn?: string
): { conflicts: LotConflictSummaryRow[]; next: number; final: boolean } {
  const scope = openIn === undefined ? "" : `AND c.project_key = ? AND ${OPEN_CONFLICT}`;
  const scoped = openIn === undefined ? [] : [openIn];
  const sized = db
    .query(
      `SELECT c.change_seq,
              length(CAST(c.lot_ids AS BLOB)) + length(CAST(c.card_ids AS BLOB)) + length(CAST(c.reasons AS BLOB)) AS bytes
         FROM roadmap_sync_conflicts c WHERE c.change_seq > ? ${scope} ORDER BY c.change_seq LIMIT ?`
    )
    .all(since, ...scoped, LOT_CONFLICT_PAGE) as { change_seq: number; bytes: number }[];
  let taken = 0;
  let bytes = 0;
  while (taken < sized.length && (taken === 0 || bytes + sized[taken]!.bytes <= LOT_CONFLICT_PAGE_BYTES)) {
    bytes += sized[taken]!.bytes;
    taken += 1;
  }
  const next = taken === 0 ? since : sized[taken - 1]!.change_seq;
  const conflicts = db
    .query(
      `SELECT ${LOT_CONFLICT_SUMMARY_COLUMNS} FROM roadmap_sync_conflicts c
        WHERE c.change_seq > ? AND c.change_seq <= ? ${scope} ORDER BY c.change_seq`
    )
    .all(since, next, ...scoped) as LotConflictSummaryRow[];
  return { conflicts, next, final: taken === sized.length && sized.length < LOT_CONFLICT_PAGE };
}

/** Null, and traced, for a stored entry its own grammar refuses today. */
function readStoredEntry<T>(conflictId: string, what: string, read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    log.error(`roadmap sync: a stored ${what} of conflict ${conflictId} is not servable`, error);
    return null;
  }
}

function projectLotBase(raw: unknown): { lot_id: string; base: LotBase | null } {
  const { lot_id, base } = raw as { lot_id?: unknown; base?: unknown };
  if (typeof lot_id !== "string" || !ROADMAP_ID_REGEX.test(lot_id)) throw new TypeError("the lot id is malformed");
  return { lot_id, base: canonicalLotBase(base) };
}

function projectMutationBranch(projectKey: string, raw: unknown): RoadmapLotMutationBranch {
  const { replica_id, mutation_id, mutation } = raw as { replica_id?: unknown; mutation_id?: unknown; mutation?: unknown };
  if (typeof replica_id !== "string" || !REPLICA_ID_REGEX.test(replica_id)) throw new TypeError("the replica id is malformed");
  if (typeof mutation_id !== "string" || !QUEUE_MUTATION_ID_REGEX.test(mutation_id)) {
    throw new TypeError("the mutation id is malformed");
  }
  const stored = (mutation ?? {}) as Record<string, unknown>;
  const queue = stored.default_queue as { expected_queue_rev: number | null } | null | undefined;
  const lots = Array.isArray(stored.lots) ? [...(stored.lots as unknown[])] : stored.lots;
  if (queue && Array.isArray(lots)) {
    const rev = queue.expected_queue_rev;
    lots.push({ lot_id: DEFAULT_ROADMAP_LOT_ID, ...(rev === null ? {} : { expected_queue_rev: rev }) });
  }
  const parsed = parseAutonomousDelta(lots, stored.meta, stored.ops);
  if (!parsed.ok) throw new TypeError(parsed.error);
  return { replica_id, mutation_id, mutation: JSON.parse(canonicalAutonomousDelta(projectKey, parsed.delta)) as object };
}

/** `operator_id` is dropped: a conflict shows no operator that the facts themselves do not already serve. */
function projectFactBranch(raw: unknown): RoadmapLotFactBranch {
  const { fingerprint, fact } = raw as { fingerprint?: unknown; fact?: unknown };
  if (typeof fingerprint !== "string" || !LOT_FINGERPRINT_REGEX.test(fingerprint)) {
    throw new TypeError("the fingerprint is malformed");
  }
  if (fact === null) return { fingerprint, fact: null };
  const text = canonicalLotFact(fact as LotFact);
  return { fingerprint, fact: JSON.parse(text, (key, value) => (key === "operator_id" ? undefined : value)) as object };
}

function lotConflictDetail(row: LotConflictSummaryRow & { bases: string; branches: string }): RoadmapLotConflictDetail {
  const id = row.conflict_id;
  const storedBases = JSON.parse(row.bases) as unknown[];
  const storedBranches = JSON.parse(row.branches) as unknown[];
  const bases = storedBases.flatMap((raw) => readStoredEntry(id, "base", () => projectLotBase(raw)) ?? []);
  const branches = storedBranches.flatMap(
    (raw) =>
      readStoredEntry(id, "branch", () =>
        id.startsWith("fact:") ? projectFactBranch(raw) : projectMutationBranch(row.project_key, raw)
      ) ?? []
  );
  const summary = lotConflictSummary(row);
  const snapshots = storedLotSnapshots(row.project_key, summary.lot_ids);
  const purged = standingTombstones(row.project_key, summary.lot_ids, snapshots);
  return {
    ...summary,
    bases,
    branches,
    unreadable: storedBases.length - bases.length + storedBranches.length - branches.length,
    current: lotMutationStates(row.project_key, summary.lot_ids, snapshots).map((state) => ({
      ...state,
      purged: purged.get(state.lot_id) ?? null,
    })),
    default_queue_rev: queueRev(row.project_key),
  };
}

type SyncConflictsRefusal = { error: string; status: number; code?: RoadmapLotMutationRefusalCode };

/** The upstream reading of the lot conflicts of a project: the open ones, or one in detail whatever its state. */
function handleRoadmapSyncLotConflicts(body: RoadmapSyncConflictsRequest): RoadmapSyncConflictsResponse | SyncConflictsRefusal {
  const route = "/roadmap/sync/conflicts";
  const refused = refuseWhenReplica(route) ?? requireServeReplicas(route) ?? requireBrokerToken(route);
  if (refused) return refused;
  const projectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!projectKey) return { error: "project_key is required", status: 400 };
  if (body.conflict_id === undefined) {
    const since = syncInteger(body.conflicts_since ?? 0, "conflicts_since", 0);
    if (typeof since !== "number") return since;
    const open = lotConflictsAfter(since, projectKey);
    return {
      items: [],
      broker_id: BROKER_ID,
      lot_conflicts: open.conflicts.map(lotConflictSummary),
      conflicts_next: open.next,
      complete: open.final,
    };
  }
  if (typeof body.conflict_id !== "string") return { error: "conflict_id must be a string", status: 400 };
  const row = db
    .query(
      `SELECT ${LOT_CONFLICT_SUMMARY_COLUMNS}, c.bases, c.branches FROM roadmap_sync_conflicts c
        WHERE c.conflict_id = ? AND c.project_key = ?`
    )
    .get(body.conflict_id, projectKey) as (LotConflictSummaryRow & { bases: string; branches: string }) | null;
  if (!row) return { error: "unknown lot conflict", status: 404 };
  // A conflict stored before the bound held, judged before any lot of it is read.
  const width = storedStrings(row.lot_ids).length;
  if (width > LOT_CONFLICT_LOTS_MAX) {
    const error = `lot conflict ${row.conflict_id} names ${width} lots, ${LOT_CONFLICT_LOTS_MAX} at most are shown`;
    log.warn(`${route}: ${error}`);
    return { error, status: 409, code: "lot_conflict_too_wide" };
  }
  return { items: [], broker_id: BROKER_ID, lot_conflicts: [lotConflictDetail(row)] };
}

// --- Lot conflicts as a replica shows them: it opens none and holds no more of one than its pulls bring ---

/** The summaries stored for a project: its open conflicts, or the one named whatever its state. */
function pulledLotConflicts(projectKey: string, conflictId: string | null): RoadmapLotConflictSummary[] {
  const rows = db
    .query(
      `SELECT conflict_id, project_key, revision, lot_ids, card_ids, reasons, state, merged_into, resolution_id
         FROM roadmap_lot_upstream_conflicts
        WHERE project_key = ?1 AND CASE WHEN ?2 IS NULL THEN state = 'open' ELSE conflict_id = ?2 END
        ORDER BY conflict_id`
    )
    .all(projectKey, conflictId) as (Omit<RoadmapLotConflictSummary, "lot_ids" | "card_ids" | "reasons"> & {
    lot_ids: string;
    card_ids: string;
    reasons: string;
  })[];
  return rows.map((row) => ({
    ...row,
    lot_ids: storedStrings(row.lot_ids),
    card_ids: storedStrings(row.card_ids),
    reasons: storedStrings(row.reasons),
  }));
}

const RELAYED_FACT_KEYS: ReadonlySet<string> = new Set([
  "fact_id", "origin_broker_id", "project_key", "lot_id", "execution_ref", "kind", "parents", "frontier", "payload",
]);

/**
 * A fact copy in the projected form the upstream serves, which `canonicalLotFact` refuses: its listed keys
 * are kept, any `operator_id` dropped.
 */
function relayedFactBranch(raw: unknown): RoadmapLotFactBranch {
  const { fingerprint, fact } = Object(raw) as { fingerprint?: unknown; fact?: unknown };
  if (typeof fingerprint !== "string" || !LOT_FINGERPRINT_REGEX.test(fingerprint)) {
    throw new TypeError("the fingerprint is malformed");
  }
  if (fact === null) return { fingerprint, fact: null };
  if (typeof fact !== "object" || Array.isArray(fact)) throw new TypeError("the fact is malformed");
  const listed = Object.fromEntries(Object.entries(fact).filter(([key]) => RELAYED_FACT_KEYS.has(key)));
  return { fingerprint, fact: JSON.parse(JSON.stringify(listed), (key, value) => (key === "operator_id" ? undefined : value)) };
}

/** A conflict detail served by the upstream, rebuilt field by field. Throws TypeError. */
function readUpstreamConflictDetail(raw: unknown): RoadmapLotConflictDetail {
  const summary = pickLotConflictSummary(raw);
  const o = Object(raw) as Record<string, unknown>;
  const entries = (value: unknown, where: string): unknown[] => {
    if (!Array.isArray(value)) throw new TypeError(`${where} must be an array`);
    return value;
  };
  const count = (value: unknown, where: string): number => {
    const read = storedInteger(value);
    if (read === null) throw new TypeError(`${where} must be a non-negative integer`);
    return read;
  };
  const id = summary.conflict_id;
  const storedBases = entries(o.bases, "bases");
  const storedBranches = entries(o.branches, "branches");
  const bases = storedBases.flatMap((entry) => readStoredEntry(id, "base", () => projectLotBase(entry)) ?? []);
  const branches = storedBranches.flatMap(
    (entry) =>
      readStoredEntry(id, "branch", () =>
        id.startsWith("fact:") ? relayedFactBranch(entry) : projectMutationBranch(summary.project_key, entry)
      ) ?? []
  );
  const current = entries(o.current, "current").map((entry) => {
    const lot = Object(entry) as Record<string, unknown>;
    if (typeof lot.lot_id !== "string" || !ROADMAP_ID_REGEX.test(lot.lot_id)) throw new TypeError("a lot id is malformed");
    const upstream_rev = count(lot.upstream_rev, "upstream_rev");
    const known = lot.snapshot === null ? null : canonicalLotBase({ kind: "known", upstream_rev, snapshot: lot.snapshot });
    const closedAt = lot.purged === null ? null : (Object(lot.purged) as { closed_at?: unknown }).closed_at;
    if (closedAt !== null && typeof closedAt !== "string") throw new TypeError("purged is malformed");
    return {
      lot_id: lot.lot_id,
      upstream_rev,
      queue_rev: count(lot.queue_rev, "queue_rev"),
      snapshot: known?.kind === "known" ? known.snapshot : null,
      purged: closedAt === null ? null : { closed_at: closedAt },
    };
  });
  const dropped = storedBases.length - bases.length + storedBranches.length - branches.length;
  return {
    ...summary,
    bases,
    branches,
    unreadable: count(o.unreadable, "unreadable") + dropped,
    current,
    default_queue_rev: count(o.default_queue_rev, "default_queue_rev"),
  };
}

/** The detail of one conflict from the bound upstream; null, and traced, when it cannot give it. */
async function upstreamConflictDetail(projectKey: string, conflictId: string): Promise<RoadmapLotConflictDetail | null> {
  const target = expectedUpstream();
  if (target.expected_broker_id === undefined || lotPlacesWithheld()) return null;
  try {
    const res = await upstreamPost<RoadmapSyncConflictsResponse>("/roadmap/sync/conflicts", {
      project_key: projectKey,
      lot_offline_protocol: 1,
      conflict_id: conflictId,
    });
    if (res.status !== 200 || !answersFor(target, res.body)) {
      log.warn(`roadmap sync: no detail of a lot conflict, answered ${res.status} or by another broker`);
      return null;
    }
    const detail = readUpstreamConflictDetail(res.body.lot_conflicts?.[0]);
    if (detail.conflict_id !== conflictId || detail.project_key !== projectKey) {
      throw new TypeError("it describes another conflict");
    }
    return detail;
  } catch (error) {
    log.warn("roadmap sync: detail of a lot conflict not read from the upstream", error);
    return null;
  }
}

async function replicaLotConflicts(
  body: RoadmapSyncConflictsRequest
): Promise<RoadmapSyncConflictsResponse | SyncConflictsRefusal> {
  const projectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!projectKey) return { error: "project_key is required", status: 400 };
  const served = (
    source: NonNullable<RoadmapSyncConflictsResponse["lot_conflicts_source"]>,
    conflicts: RoadmapLotConflictSummary[]
  ): RoadmapSyncConflictsResponse => ({
    items: [],
    broker_id: BROKER_ID,
    lot_conflicts: conflicts,
    lot_conflicts_source: source,
  });
  const { conflict_id } = body;
  if (conflict_id === undefined) return { ...served("pulled", pulledLotConflicts(projectKey, null)), complete: true };
  if (typeof conflict_id !== "string") return { error: "conflict_id must be a string", status: 400 };
  const detail = await upstreamConflictDetail(projectKey, conflict_id);
  if (detail) return served("upstream", [detail]);
  const pulled = pulledLotConflicts(projectKey, conflict_id);
  return pulled.length === 0 ? { error: "unknown lot conflict", status: 404 } : served("pulled", pulled);
}

// --- Facts of lots processed offline: observations, which grant nothing here ---

const LOT_FACT_BATCH_MAX = 500;
// Every new copy rewrites the whole list, so one conflict is bounded in both.
const LOT_FACT_CONFLICT_BRANCH_MAX = 16;
const LOT_FACT_CONFLICT_BYTES_MAX = 1_048_576;

// Bounds on the conflicts open at once. Only opening one is refused: joining or merging never is.
const LOT_SHAPE_OPEN_PER_PROJECT = 64;
// A replica declares its own replica_id, so this share only contains a faulty one: a hostile one names another.
const LOT_SHAPE_OPEN_PER_REPLICA = 32;
const LOT_FACT_OPEN_PER_LOT = 16;
const LOT_FACT_OPEN_PER_PROJECT = 256;
/** Refusals for a full conflict, a full bound or a conflict too wide since this broker started. */
let lotConflictRefusals = 0;

/** Thrown inside the ingestion so that a batch overflowing a conflict, or opening one too many, writes nothing. */
class LotConflictFull extends Error {
  constructor(readonly factIndex: number, message: string) {
    super(message);
  }
}

/** Thrown inside the ingestion so that a batch leaving a lot too many heads writes nothing. */
class LotFrontierFull extends Error {
  constructor(readonly factIndex: number, message: string) {
    super(message);
  }
}

function indexConflictLots(projectKey: string, conflictId: string, lotIds: Iterable<string>): void {
  for (const lotId of lotIds) {
    db.run("INSERT OR IGNORE INTO roadmap_sync_conflict_lots (project_key, lot_id, conflict_id) VALUES (?, ?, ?)", [
      projectKey,
      lotId,
      conflictId,
    ]);
  }
}

/** Why one more provenance conflict cannot be opened over these lots, null while it can. */
function openFactRefusal(projectKey: string, lotIds: readonly string[]): string | null {
  const project = db
    .query(
      `SELECT COUNT(*) AS n FROM roadmap_sync_conflicts c
        WHERE c.project_key = ? AND c.conflict_id LIKE 'fact:%' AND ${OPEN_CONFLICT}`
    )
    .get(projectKey) as { n: number };
  if (project.n >= LOT_FACT_OPEN_PER_PROJECT) {
    return `this project already holds ${LOT_FACT_OPEN_PER_PROJECT} open provenance conflicts`;
  }
  const held = db.query(
    `SELECT COUNT(*) AS n FROM roadmap_sync_conflict_lots l JOIN roadmap_sync_conflicts c ON c.conflict_id = l.conflict_id
      WHERE l.project_key = ? AND l.lot_id = ? AND l.conflict_id LIKE 'fact:%' AND ${OPEN_CONFLICT}`
  );
  const full = lotIds.find((lotId) => (held.get(projectKey, lotId) as { n: number }).n >= LOT_FACT_OPEN_PER_LOT);
  return full === undefined ? null : `lot '${full}' already holds ${LOT_FACT_OPEN_PER_LOT} open provenance conflicts`;
}

/** Why this replica cannot open one more conflict about the shape of lots, null while it can. */
function openShapeRefusal(projectKey: string, replicaId: string): string | null {
  const open = db
    .query(
      `SELECT COUNT(*) AS project, COALESCE(SUM(c.created_by_replica = ?2), 0) AS replica FROM roadmap_sync_conflicts c
        WHERE c.project_key = ?1 AND c.conflict_id NOT LIKE 'fact:%' AND ${OPEN_CONFLICT}`
    )
    .get(projectKey, replicaId) as { project: number; replica: number };
  if (open.project >= LOT_SHAPE_OPEN_PER_PROJECT) {
    return `this project already holds ${LOT_SHAPE_OPEN_PER_PROJECT} open lot conflicts`;
  }
  return open.replica >= LOT_SHAPE_OPEN_PER_REPLICA
    ? `this replica already opened ${LOT_SHAPE_OPEN_PER_REPLICA} of the open lot conflicts of this project`
    : null;
}

/** What an upstream receiving offline lots shows the operator; nothing with the flag off or no broker_token. */
function lotConflictStatus(): Pick<RoadmapSyncStatus, "lot_conflicts"> {
  if (!LOT_OFFLINE_UPSTREAM || !BROKER_TOKEN) return {};
  const open = db
    .query(
      `SELECT COALESCE(SUM(c.conflict_id NOT LIKE 'fact:%'), 0) AS shape, COALESCE(SUM(c.conflict_id LIKE 'fact:%'), 0) AS fact
         FROM roadmap_sync_conflicts c WHERE ${OPEN_CONFLICT}`
    )
    .get() as { shape: number; fact: number };
  return { lot_conflicts: { open_shape: open.shape, open_fact: open.fact, refused: lotConflictRefusals } };
}

function lotBlockedFactStatus(): Pick<RoadmapSyncStatus, "lot_blocked_facts" | "lot_unreadable_facts"> {
  const { n } = db
    .query("SELECT COUNT(*) AS n FROM roadmap_lot_pending_facts WHERE blocked_code IS NOT NULL")
    .get() as { n: number };
  return {
    ...(n + refusedLotFacts.size > 0 ? { lot_blocked_facts: n + refusedLotFacts.size } : {}),
    ...(unreadableLotFacts.size > 0 ? { lot_unreadable_facts: unreadableLotFacts.size } : {}),
  };
}

interface LotFactRow {
  seq: number;
  fact_id: string;
  fingerprint: string;
  origin_broker_id: string;
  project_key: string;
  lot_id: string;
  execution_ref: string;
  kind: string;
  parents: string;
  frontier: string | null;
  payload: string;
}

/** Rebuilt column by column and judged again: a stored row outside the closed payloads is not served. */
function storedLotFact(row: LotFactRow): LotFact | null {
  try {
    const fact = {
      fact_id: row.fact_id,
      origin_broker_id: row.origin_broker_id,
      project_key: row.project_key,
      lot_id: row.lot_id,
      execution_ref: row.execution_ref,
      kind: row.kind,
      parents: JSON.parse(row.parents),
      payload: JSON.parse(row.payload),
      ...(row.frontier === null ? {} : { frontier: JSON.parse(row.frontier) }),
    } as LotFact;
    canonicalLotFact(fact);
    unreadableLotFacts.delete(row.fact_id);
    return fact;
  } catch (error) {
    if (!unreadableLotFacts.has(row.fact_id)) {
      unreadableLotFacts.add(row.fact_id);
      log.error(`roadmap sync: stored lot fact ${row.fact_id} is not servable`, error);
    }
    return null;
  }
}

/** Stops before the first row it cannot serve: a cursor past it would hide a fact held and never given. */
function lotFactsAfter(since: number): { page: { facts: LotFact[]; facts_next: number }; final: boolean } {
  const rows = db
    .query("SELECT * FROM roadmap_lot_facts WHERE seq > ? ORDER BY seq LIMIT ?")
    .all(since, LOT_FACT_PAGE) as LotFactRow[];
  const facts: LotFact[] = [];
  let next = since;
  for (const row of rows) {
    const fact = storedLotFact(row);
    if (fact === null) return { page: { facts, facts_next: next }, final: false };
    facts.push(fact);
    next = row.seq;
  }
  return { page: { facts, facts_next: next }, final: rows.length < LOT_FACT_PAGE };
}

type SyncFactsRefusal = { error: string; status: number; code?: RoadmapSyncFactsRefusalCode; fact_index?: number };

/** A fact from the wire, judged on its shape, its identifiers and the origin it claims. */
function readSyncFact(raw: unknown): { fact: LotFact; text: string } | { error: string; code: RoadmapSyncFactsRefusalCode } {
  let read: { fact: LotFact; text: string };
  try {
    read = readWireLotFact(raw);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { error: error.message, code: "lot_fact_invalid" };
  }
  if (read.fact.origin_broker_id.toLowerCase() === BROKER_ID.toLowerCase()) {
    return { error: "origin_broker_id claims this broker, which sends it no fact of its own", code: "lot_fact_origin" };
  }
  return read;
}

function lotFactFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** `replicaId` names who relayed the fact here, null for one pulled from the upstream or written here. */
function insertLotFact(fact: LotFact, fingerprint: string, replicaId: string | null, writtenHere = false): void {
  const cited = JSON.stringify([
    ...fact.parents,
    ...(fact.kind === "start" ? [...fact.frontier.seen_facts, ...fact.frontier.accepted_closed_predecessors] : []),
  ]);
  const { project_key, lot_id, fact_id } = fact;
  db.transaction(() => {
    db.run(
      `INSERT INTO roadmap_lot_facts
         (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload,
          replica_id, written_here)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fact_id, fingerprint, fact.origin_broker_id, project_key, lot_id, fact.execution_ref,
        fact.kind, JSON.stringify(fact.parents),
        fact.kind === "start" ? JSON.stringify(fact.frontier) : null, JSON.stringify(fact.payload),
        replicaId, writtenHere ? 1 : 0,
      ]
    );
    db.run("INSERT OR IGNORE INTO roadmap_lot_fact_cites SELECT ?1, ?2, value FROM json_each(?3)", [project_key, lot_id, cited]);
    db.run(
      "DELETE FROM roadmap_lot_fact_heads WHERE project_key = ?1 AND lot_id = ?2 AND fact_id IN (SELECT value FROM json_each(?3))",
      [project_key, lot_id, cited]
    );
    // A fact cited before it arrived is no head.
    db.run(
      `INSERT INTO roadmap_lot_fact_heads SELECT ?1, ?2, ?3
        WHERE NOT EXISTS (SELECT 1 FROM roadmap_lot_fact_cites WHERE project_key = ?1 AND lot_id = ?2 AND cited_id = ?3)`,
      [project_key, lot_id, fact_id]
    );
  })();
}

/**
 * Keeps both copies of a fact id in one conflict per id, whose revision moves
 * only on a copy it does not hold yet. The held row is never rewritten. Null,
 * with nothing written, when a new copy would pass a bound of the conflict.
 * A copy not held yet reopens a resolved conflict. Throws LotConflictFull when
 * opening or reopening it would be one open conflict too many.
 */
function recordFactDivergence(held: LotFactRow, fact: LotFact, fingerprint: string, factIndex: number): string | null {
  const conflictId = `fact:${held.fact_id}`;
  const known = db
    .query(
      `SELECT 1 FROM roadmap_sync_conflicts c, json_each(c.fingerprints) f
        WHERE c.conflict_id = ? AND f.value = ? LIMIT 1`
    )
    .get(conflictId, fingerprint);
  if (known !== null) return conflictId;
  // A copy the conflict has no room for is refused on its stored sizes, its branches left unread.
  const sizes = db
    .query("SELECT branch_count, branch_bytes FROM roadmap_sync_conflicts WHERE conflict_id = ?")
    .get(conflictId) as { branch_count: number; branch_bytes: number } | null;
  const added = { fingerprint, fact };
  if (
    sizes &&
    (sizes.branch_count + 1 > LOT_FACT_CONFLICT_BRANCH_MAX ||
      sizes.branch_bytes + 1 + Buffer.byteLength(JSON.stringify(added), "utf8") > LOT_FACT_CONFLICT_BYTES_MAX)
  ) {
    return null;
  }
  const stored = db
    .query("SELECT lot_ids, branches, resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = ?")
    .get(conflictId) as { lot_ids: string; branches: string; resolution_id: string | null } | null;
  const branches: { fingerprint: string; fact: LotFact | null }[] = stored
    ? JSON.parse(stored.branches)
    : [{ fingerprint: held.fingerprint, fact: storedLotFact(held) }];
  if (branches.some((branch) => branch.fingerprint === fingerprint)) return conflictId;
  branches.push({ fingerprint, fact });
  const lotIds = new Set<string>(stored ? JSON.parse(stored.lot_ids) : [held.lot_id]);
  // A copy naming another project ties none of its lots to this one.
  if (fact.project_key === held.project_key) lotIds.add(fact.lot_id);
  const kept = JSON.stringify(branches);
  if (branches.length > LOT_FACT_CONFLICT_BRANCH_MAX || Buffer.byteLength(kept, "utf8") > LOT_FACT_CONFLICT_BYTES_MAX) {
    return null;
  }
  const opens = stored === null || stored.resolution_id !== null;
  const crowded = opens ? openFactRefusal(held.project_key, [...lotIds]) : null;
  if (crowded !== null) throw new LotConflictFull(factIndex, crowded);
  db.run(
    `INSERT INTO roadmap_sync_conflicts
       (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons, created_seq)
     VALUES (?, ?, 1, ?, '[]', '[]', ?, '["fact_provenance"]',
       (SELECT COALESCE(MAX(created_seq), 0) + 1 FROM roadmap_sync_conflicts))
     ON CONFLICT(conflict_id) DO UPDATE SET revision = revision + 1, lot_ids = excluded.lot_ids,
       branches = excluded.branches, resolution_id = NULL`,
    [conflictId, held.project_key, JSON.stringify([...lotIds].sort()), kept]
  );
  indexConflictLots(held.project_key, conflictId, lotIds);
  log.warn(`roadmap sync: lot fact ${held.fact_id} received with two contents, conflict ${conflictId}`);
  return conflictId;
}

/** Writes the fact journal and the conflicts, no table any judge reads. */
function handleRoadmapSyncFacts(
  body: RoadmapSyncFactsRequest
): { response: RoadmapSyncFactsResponse } | SyncFactsRefusal {
  const route = "/roadmap/sync/push";
  const refused = refuseWhenReplica(route);
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas(route);
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken(route);
  if (unauthenticated) return unauthenticated;
  const misdirected = refuseOtherBroker(route, body.expected_broker_id);
  if (misdirected) return misdirected;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  const refuse = (error: string, code: RoadmapSyncFactsRefusalCode, fact_index?: number): SyncFactsRefusal => {
    log.warn(`${route}: facts of replica ${replicaId} refused (${code}): ${error}`);
    return { error, status: 400, code, ...(fact_index === undefined ? {} : { fact_index }) };
  };
  if (!LOT_OFFLINE_UPSTREAM) return refuse("this broker does not receive lot facts", "lot_offline_unsupported");
  if (Object.hasOwn(body, "item")) return refuse("a push carries either an item or facts", "lot_fact_invalid");
  if (!Array.isArray(body.facts) || body.facts.length === 0 || body.facts.length > LOT_FACT_BATCH_MAX) {
    return refuse(`facts must be a list of 1 to ${LOT_FACT_BATCH_MAX}`, "lot_fact_invalid");
  }
  const facts: { fact: LotFact; text: string }[] = [];
  for (const [index, raw] of (body.facts as unknown[]).entries()) {
    const read = readSyncFact(raw);
    if ("error" in read) return refuse(read.error, read.code, index);
    facts.push(read);
  }
  const ingest = db.transaction((): RoadmapSyncFactsResponse => {
    const response: RoadmapSyncFactsResponse = { accepted: [], replayed: [], diverged: [] };
    const grown = new Map<string, { projectKey: string; lotId: string; index: number }>();
    for (const [index, { fact, text }] of facts.entries()) {
      const fingerprint = lotFactFingerprint(text);
      const held = db.query("SELECT * FROM roadmap_lot_facts WHERE fact_id = ?").get(fact.fact_id) as LotFactRow | null;
      const verdict = judgeFact(held?.fingerprint ?? null, fingerprint);
      if (verdict === "replay") response.replayed.push(fact.fact_id);
      else if (verdict === "diverged") {
        const conflictId = recordFactDivergence(held!, fact, fingerprint, index);
        if (conflictId === null) {
          throw new LotConflictFull(index, `the conflict of fact '${fact.fact_id}' holds no further copy`);
        }
        response.diverged.push({ fact_id: fact.fact_id, conflict_id: conflictId });
      } else {
        insertLotFact(fact, fingerprint, replicaId);
        response.accepted.push(fact.fact_id);
        grown.set(JSON.stringify([fact.project_key, fact.lot_id]), { projectKey: fact.project_key, lotId: fact.lot_id, index });
      }
    }
    for (const { projectKey, lotId, index } of grown.values()) {
      const heads = lotHeadCount(projectKey, lotId);
      if (heads > LOT_FRONTIER_MAX) {
        throw new LotFrontierFull(index, `lot '${lotId}' would hold ${heads} heads, ${LOT_FRONTIER_MAX} at most`);
      }
    }
    return response;
  });
  try {
    return { response: ingest() };
  } catch (error) {
    if (error instanceof LotFrontierFull) {
      return { ...refuse(error.message, "lot_frontier_too_wide", error.factIndex), status: 409 };
    }
    if (!(error instanceof LotConflictFull)) throw error;
    lotConflictRefusals += 1;
    return { ...refuse(error.message, "lot_conflict_full", error.factIndex), status: 409 };
  }
}

type SyncPushResult =
  | { ok: true; response: RoadmapSyncPushResponse }
  | { ok: false; conflict: RoadmapSyncPushConflict }
  | { error: string; status: number; code?: "lot_directive" };

/**
 * Validates the pushed card the way /roadmap/upsert validates a body: the
 * replica is trusted at the token level, which is not a reason to write
 * unchecked enums, unparsable timestamps (an unparsable `updated_at` freezes
 * the lock sweep for that row) or an author outside the identity charset.
 * `created_by`/`updated_by` are KEPT as sent -- including 'deck': the replica
 * verified the signature locally and this route relays its verdict.
 */
function validatePushItem(
  raw: unknown
): { item: RoadmapSyncPushItem } | { error: string; status: number } {
  if (typeof raw !== "object" || raw === null) return { error: "item is required", status: 400 };
  const it = raw as Record<string, unknown>;
  if (typeof it.id !== "string" || !ROADMAP_ID_REGEX.test(it.id)) {
    return { error: "item.id is missing or malformed", status: 400 };
  }
  const rawProjectKey = typeof it.project_key === "string" ? it.project_key : "";
  const projectKeyCheck = validateProjectKey(rawProjectKey);
  if (!projectKeyCheck.ok) {
    return { error: `item.project_key is invalid (${projectKeyCheck.reason})`, status: 400 };
  }
  const caseRefusal = projectKeyCaseRefusal(rawProjectKey);
  if (caseRefusal) return { error: caseRefusal, status: 400 };
  if (
    badEnum(it.kind, ROADMAP_KINDS) ||
    badEnum(it.priority, ROADMAP_PRIORITIES) ||
    badEnum(it.value, ROADMAP_LEVELS) ||
    badEnum(it.effort, ROADMAP_LEVELS) ||
    badEnum(it.status, ROADMAP_STATUSES)
  ) {
    return { error: "item has an invalid kind/priority/value/effort/status", status: 400 };
  }
  if (it.kind === undefined || it.priority === undefined || it.value === undefined ||
      it.effort === undefined || it.status === undefined) {
    return { error: "item is missing kind/priority/value/effort/status", status: 400 };
  }
  if (badEnum(it.triage ?? undefined, ROADMAP_TRIAGE_ROLES)) {
    return { error: "item has an invalid triage", status: 400 };
  }
  // The same invariant the local write paths enforce, applied to the pushed
  // card: a replica must not be the door through which a self-contradicting
  // card enters the upstream. An older replica omits the key entirely, which
  // reads as untriaged and can never contradict anything.
  if (refusesTriageContradiction((it.triage as RoadmapTriage | undefined) ?? null, it.priority as RoadmapPriority)) {
    return { error: "item has triage 'wontfix' with a priority that is not 'wont'", status: 400 };
  }
  if (badEnum(it.directive ?? undefined, DIRECTIVE_COMMANDS)) {
    return { error: "item has an invalid directive", status: 400 };
  }
  if (it.kind === "directive" && !it.directive) {
    return { error: "item of kind 'directive' carries no directive", status: 400 };
  }
  if (it.queue !== undefined && it.queue !== null && !isValidQueueRank(it.queue)) {
    return { error: "item.queue must be a positive integer or null", status: 400 };
  }
  const title = typeof it.title === "string" ? it.title.trim() : "";
  if (!title) return { error: "item.title is required", status: 400 };
  const pushTitleRefusal = roadmapTitleRefusal(title);
  if (pushTitleRefusal) return { error: `item.${pushTitleRefusal}`, status: 400 };
  for (const field of ["description", "rationale", "context"] as const) {
    if (typeof it[field] !== "string") return { error: `item.${field} must be a string`, status: 400 };
  }
  if (typeof it.inactive !== "boolean") return { error: "item.inactive must be a boolean", status: 400 };
  for (const field of ["created_at", "updated_at"] as const) {
    if (typeof it[field] !== "string" || Number.isNaN(Date.parse(it[field] as string))) {
      return { error: `item.${field} is not a parsable timestamp`, status: 400 };
    }
  }
  if (it.deleted_at !== null && it.deleted_at !== undefined) {
    if (typeof it.deleted_at !== "string" || Number.isNaN(Date.parse(it.deleted_at))) {
      return { error: "item.deleted_at is not a parsable timestamp", status: 400 };
    }
  }
  const authors: { created_by: string; updated_by: string } = { created_by: "", updated_by: "" };
  for (const field of ["created_by", "updated_by"] as const) {
    const claimed = typeof it[field] === "string" ? (it[field] as string) : "";
    const normalized = normalizeAuthorIdentity(claimed);
    if (!normalized.ok) {
      log.warn(`/roadmap/sync/push: refused an author claim outside [a-z0-9:_-]`, { field });
      return {
        error:
          normalized.code === "empty"
            ? `item.${field} is empty`
            : `item.${field} contains a disallowed character '${normalized.badChar}' -- only [a-z0-9:_-] allowed`,
        status: 400,
      };
    }
    authors[field] = normalized.value;
  }
  return {
    item: {
      id: it.id,
      project_key: rawProjectKey,
      kind: it.kind as RoadmapKind,
      title,
      description: it.description as string,
      rationale: it.rationale as string,
      context: it.context as string,
      priority: it.priority as RoadmapPriority,
      value: it.value as RoadmapLevel,
      effort: it.effort as RoadmapLevel,
      status: it.status as RoadmapStatus,
      // A replica that predates the column omits the key; null is the right
      // reading, since untriaged is exactly what such a card is.
      triage: (it.triage as RoadmapTriage | undefined) ?? null,
      tags: cleanList(it.tags) ?? [],
      depends_on: cleanList(it.depends_on) ?? [],
      deleted_at: typeof it.deleted_at === "string" ? it.deleted_at : null,
      // Absence PRESERVED, not mapped to null: an older replica omitting the
      // key must leave the upstream rank untouched, not clear it.
      queue: it.queue === undefined ? undefined : (typeof it.queue === "number" ? it.queue : null),
      directive: (it.directive as RoadmapDirective | undefined) ?? null,
      target_peer_ids: it.kind === "directive" ? cleanPeerIds(it.target_peer_ids) : [],
      inactive: it.inactive,
      created_by: authors.created_by,
      updated_by: authors.updated_by,
      created_at: it.created_at as string,
      updated_at: it.updated_at as string,
      content_updated_at: readContentDate(it.content_updated_at),
    },
  };
}

/** First 8 characters of a replica_id: enough to tell two replicas apart in an author column. */
const RELAY_ID_CHARS = 8;
/** Prefix marking an author this broker did not resolve itself, and the replica that did. */
const RELAY_AUTHOR_PREFIX = "via:";
/** The stale-lock sweep's own name: an author, and the key to the replicas' one auto-resolution. */
const SWEEP_AUTHOR = "lock-sweep";

/**
 * A pushed author naming a provenance the pushing replica is not entitled to
 * assert: ANOTHER replica's relay prefix (it would write as that machine's
 * operator, and that machine strips the prefix on the way in, so the forgery
 * lands as its own operator's work) or this broker's sweep (the name that
 * unlocks the auto-resolution every replica applies without asking).
 * Its OWN prefix is not a claim about anyone else, so it passes and is stored
 * verbatim -- re-pushing a row it already relayed must be idempotent.
 * `lock-sweep` is not refused but REWRITTEN below: a replica's local sweep is a
 * real event that has to travel.
 */
function forgesRelayedAuthor(name: string, replicaId: string): boolean {
  if (!name.startsWith(RELAY_AUTHOR_PREFIX)) return false;
  return !name.startsWith(`${RELAY_AUTHOR_PREFIX}${replicaId.slice(0, RELAY_ID_CHARS)}:`);
}

/**
 * The author a pushed card is stored under. A replica proves its own writers to
 * ITSELF, and this broker cannot re-check any of them: taken verbatim, a pushed
 * 'deck' would claim the operator identity that every local route demands an
 * Ed25519 signature for, a pushed name matching one of this broker's own peers
 * would credit that peer with a write it never made, and a pushed 'lock-sweep'
 * would speak as this broker's own sweep. All three are stamped
 * `via:<replica8>:<name>` instead -- provenance the operator can read, inside
 * the same [a-z0-9:_-] charset every author column obeys.
 *
 * A name this broker knows nothing about is kept as sent: it names an agent
 * that exists only over there, and prefixing it would say less, not more. What
 * that costs is stated rather than hidden: the check is made at PUSH time, so a
 * name that is registered as a peer here only later stays stored bare, and then
 * reads as that peer. The guarantee is about what a replica may ASSERT, not
 * about names this broker will hold in the future.
 *
 * The peers lookup is deliberately an EXISTENCE question over every group -- one
 * peer_id can name two identities in two groups, and either of them is a reason
 * to refuse the name.
 */
function relayedAuthor(name: string, replicaId: string): string {
  const knownHere =
    RESERVED_PEER_IDS.includes(name) ||
    // Not a reserved PEER id (nothing registers under it, and every other
    // consumer of RESERVED_PEER_IDS asks about peers), but an author name this
    // broker writes itself and its replicas read as a verdict.
    name === SWEEP_AUTHOR ||
    ((db.query("SELECT EXISTS(SELECT 1 FROM peers WHERE peer_id = ?) AS present").get(name) as {
      present: number;
    }).present === 1);
  return knownHere ? `via:${replicaId.slice(0, RELAY_ID_CHARS)}:${name}` : name;
}

type ImmutableContextDocumentResult =
  | { ok: true }
  | { ok: false; error: string; status: number };

function validateContextDocumentSync(
  raw: unknown,
): { document: RoadmapContextDocument } | { error: string; status: number } {
  if (typeof raw !== "object" || raw === null) return { error: "document is required", status: 400 };
  const document = raw as Record<string, unknown>;
  if (typeof document.id !== "string" || !ROADMAP_ID_REGEX.test(document.id)) {
    return { error: "document.id is missing or malformed", status: 400 };
  }
  if (typeof document.roadmap_item_id !== "string" || !ROADMAP_ID_REGEX.test(document.roadmap_item_id)) {
    return { error: "document.roadmap_item_id is missing or malformed", status: 400 };
  }
  const projectKey = typeof document.project_key === "string" ? document.project_key : "";
  const projectKeyCheck = validateProjectKey(projectKey);
  if (!projectKeyCheck.ok) return { error: `document.project_key is invalid (${projectKeyCheck.reason})`, status: 400 };
  const caseRefusal = projectKeyCaseRefusal(projectKey);
  if (caseRefusal) return { error: `document.${caseRefusal}`, status: 400 };
  const author = normalizeAuthorIdentity(typeof document.created_by === "string" ? document.created_by : "");
  if (!author.ok) return { error: "document.created_by is empty or outside [a-z0-9:_-]", status: 400 };
  if (typeof document.created_at !== "string" || Number.isNaN(Date.parse(document.created_at))) {
    return { error: "document.created_at is not a parsable timestamp", status: 400 };
  }
  if (!Array.isArray(document.units) || document.units.length === 0) {
    return { error: "document.units must be a non-empty array", status: 400 };
  }
  const unitIds = new Set<string>();
  const targets = new Set<string>();
  const positions = new Set<number>();
  const units: RoadmapContextDocument["units"] = [];
  for (const rawUnit of document.units) {
    if (typeof rawUnit !== "object" || rawUnit === null) return { error: "document.units contains an invalid unit", status: 400 };
    const unit = rawUnit as Record<string, unknown>;
    if (typeof unit.id !== "string" || !ROADMAP_ID_REGEX.test(unit.id)) {
      return { error: "document.units contains a unit with a malformed id", status: 400 };
    }
    if (unitIds.has(unit.id)) return { error: "document.units repeats a unit id", status: 400 };
    if (
      typeof unit.source_target !== "string" ||
      !unit.source_target ||
      targets.has(unit.source_target) ||
      (unit.source_target !== "body" && Number.isNaN(Date.parse(unit.source_target)))
    ) {
      return { error: "document.units repeats or has an invalid source_target", status: 400 };
    }
    if (typeof unit.raw !== "string" || !isValidRoadmapContextDocumentText(unit.raw)) {
      return { error: "document.units contains invalid or NUL-bearing text", status: 400 };
    }
    if (typeof unit.deported_at !== "string" || Number.isNaN(Date.parse(unit.deported_at))) {
      return { error: "document.units contains a unit with an unparsable deported_at", status: 400 };
    }
    if (
      typeof unit.position !== "number" ||
      !Number.isInteger(unit.position) ||
      unit.position < 0 ||
      positions.has(unit.position)
    ) {
      return { error: "document.units contains a unit with an invalid position", status: 400 };
    }
    unitIds.add(unit.id);
    targets.add(unit.source_target);
    positions.add(unit.position);
    units.push({
      id: unit.id,
      source_target: unit.source_target,
      raw: unit.raw,
      deported_at: unit.deported_at,
      position: unit.position,
    });
  }
  for (let position = 0; position < units.length; position += 1) {
    if (!positions.has(position)) {
      return { error: "document.units positions must cover 0 through n-1", status: 400 };
    }
  }
  const limits = validateRoadmapContextDocumentLimits(units);
  if (!limits.ok) return { error: limits.message, status: 400 };
  return {
    document: {
      id: document.id,
      roadmap_item_id: document.roadmap_item_id,
      project_key: projectKey,
      created_by: author.value,
      created_at: document.created_at,
      units,
    },
  };
}

function contextDocumentMetadataMatches(
  existing: RoadmapContextDocumentSyncStorageRow,
  document: RoadmapContextDocument,
): boolean {
  return existing.roadmap_item_id === document.roadmap_item_id &&
    existing.project_key === document.project_key &&
    existing.created_by === document.created_by &&
    existing.created_at === document.created_at;
}

function contextDocumentUnitMatches(
  existing: RoadmapContextDocumentUnitRow,
  incoming: RoadmapContextDocument["units"][number],
): boolean {
  return existing.source_target === incoming.source_target &&
    existing.raw === incoming.raw &&
    existing.deported_at === incoming.deported_at &&
    existing.position === incoming.position;
}

// A document is immutable: an exact repeat is accepted, and each new deportation has a new id.
function insertOrVerifyImmutableContextDocument(document: RoadmapContextDocument): ImmutableContextDocumentResult {
  const existing = db
    .query(
      `SELECT id, roadmap_item_id, project_key, created_by, created_at, sync_rev
         FROM roadmap_context_documents
        WHERE id = ?`,
    )
    .get(document.id) as RoadmapContextDocumentSyncStorageRow | null;
  if (existing) {
    if (!contextDocumentMetadataMatches(existing, document)) {
      return { error: "document id already exists with different immutable metadata", status: 409, ok: false };
    }
    const storedUnits = db
      .query(
        `SELECT id, source_target, raw, deported_at, position
           FROM roadmap_context_document_units
          WHERE document_id = ?`,
      )
      .all(document.id) as RoadmapContextDocumentUnitRow[];
    if (storedUnits.length !== document.units.length) {
      return { error: "document id already exists with a different immutable unit set", status: 409, ok: false };
    }
    const storedById = new Map(storedUnits.map((unit) => [unit.id, unit]));
    for (const unit of document.units) {
      const stored = storedById.get(unit.id);
      if (!stored || !contextDocumentUnitMatches(stored, unit)) {
        return { error: "document id already exists with a different immutable unit set", status: 409, ok: false };
      }
    }
    return { ok: true };
  }

  db.run(
    `INSERT INTO roadmap_context_documents
       (id, roadmap_item_id, project_key, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      document.id,
      document.roadmap_item_id,
      document.project_key,
      document.created_by,
      document.created_at,
    ],
  );
  const insertUnit = db.prepare(
    `INSERT INTO roadmap_context_document_units
       (id, document_id, source_target, raw, deported_at, position)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const unit of document.units) {
    insertUnit.run(unit.id, document.id, unit.source_target, unit.raw, unit.deported_at, unit.position);
  }
  return { ok: true };
}

function handleRoadmapContextDocumentSyncPull(
  body: RoadmapContextDocumentSyncPullRequest,
): RoadmapContextDocumentSyncPullResponse | { error: string; status: number } {
  const refused = refuseWhenReplica("/roadmap/context-document/sync/pull");
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas("/roadmap/context-document/sync/pull");
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken("/roadmap/context-document/sync/pull");
  if (unauthenticated) return unauthenticated;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  const since = syncInteger(body.since_rev, "since_rev", 0);
  if (typeof since !== "number") return since;
  let limit = SYNC_PULL_LIMIT_MAX;
  if (body.limit !== undefined) {
    const asked = syncInteger(body.limit, "limit", 1);
    if (typeof asked !== "number") return asked;
    limit = Math.min(asked, SYNC_PULL_LIMIT_MAX);
  }
  const rows = db
    .query("SELECT id FROM roadmap_context_documents WHERE sync_rev > ? ORDER BY sync_rev LIMIT ?")
    .all(since, limit) as { id: string }[];
  const documents = rows.map((row) => getRoadmapContextDocumentSyncRow(row.id)!);
  const next_rev = documents.length > 0 ? documents[documents.length - 1]!.sync_rev : since;
  return { documents, next_rev };
}

function handleRoadmapContextDocumentSyncPush(
  body: RoadmapContextDocumentSyncPushRequest,
): RoadmapContextDocumentSyncPushResponse | { error: string; status: number } {
  const refused = refuseWhenReplica("/roadmap/context-document/sync/push");
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas("/roadmap/context-document/sync/push");
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken("/roadmap/context-document/sync/push");
  if (unauthenticated) return unauthenticated;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  const validated = validateContextDocumentSync(body.document);
  if ("error" in validated) return validated;
  const document = {
    ...validated.document,
    created_by: relayedAuthor(validated.document.created_by, replicaId),
  };
  if (forgesRelayedAuthor(document.created_by, replicaId)) {
    return {
      error: `document.created_by claims a relay this replica does not own -- only 'via:${replicaId.slice(0, RELAY_ID_CHARS)}:' may be pushed from here`,
      status: 400,
    };
  }
  const accept = db.transaction(() => insertOrVerifyImmutableContextDocument(document));
  const result = accept() as ImmutableContextDocumentResult;
  if (!result.ok) return result;
  return { document: getRoadmapContextDocumentSyncRow(document.id)! };
}

/**
 * Whether this replica is the live relay of the card's work-lock. Asked in SQL,
 * against the same fragment the sweep reads: a stored timestamp compared in JS
 * would need its own parsing of SQLite's space-separated datetimes, and the two
 * answers must be the same answer.
 */
function relayHoldsLock(id: string, replicaId: string): boolean {
  const row = db
    .query(
      `SELECT ${RELAY_HEARTBEAT_FRESH} AS fresh FROM roadmap_items
        WHERE id = ? AND locked = 1 AND lock_relay = ?`
    )
    .get(`-${LOCK_GRACE_SEC} seconds`, id, replicaId) as { fresh: number } | null;
  return row?.fresh === 1;
}

function handleRoadmapSyncPush(body: RoadmapSyncPushRequest): SyncPushResult {
  const refused = refuseWhenReplica("/roadmap/sync/push");
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas("/roadmap/sync/push");
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken("/roadmap/sync/push");
  if (unauthenticated) return unauthenticated;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  let expected: number | null = null;
  if (body.expected_content_rev !== null && body.expected_content_rev !== undefined) {
    const parsed = syncInteger(body.expected_content_rev, "expected_content_rev", 0);
    if (typeof parsed !== "number") return parsed;
    expected = parsed;
  }
  const validated = validatePushItem(body.item);
  if ("error" in validated) return validated;
  const lotBase = readPushLotBase(body.lot_base);
  if (lotBase !== undefined && "error" in lotBase) return lotBase;
  const item = {
    ...validated.item,
    created_by: relayedAuthor(validated.item.created_by, replicaId),
    updated_by: relayedAuthor(validated.item.updated_by, replicaId),
  };
  let answeredLot: string | null = null;

  const existing = getRoadmapRow(item.id);
  // Only the fields this push actually WRITES are checked for a forged
  // provenance: `created_by` is written on the insert alone, so a card the
  // upstream already attributes to another replica keeps flowing through a
  // second replica's edits instead of becoming permanently unpushable.
  const claimedAuthors = existing ? ([["updated_by", item.updated_by]] as const)
    : ([["created_by", item.created_by], ["updated_by", item.updated_by]] as const);
  for (const [field, name] of claimedAuthors) {
    if (forgesRelayedAuthor(name, replicaId)) {
      log.warn(`/roadmap/sync/push: refused an author claiming another replica's relay`, {
        field,
        replica_id: replicaId,
      });
      return {
        error: `item.${field} claims a relay this replica does not own -- only 'via:${replicaId.slice(0, RELAY_ID_CHARS)}:' may be pushed from here`,
        status: 400,
      };
    }
  }
  if (existing) {
    // The work-lock guard, in the one form it can take here: this route has no
    // caller identity to compare against `locked_by` (the agent is registered
    // on the replica, not here), so the question it CAN answer is whether the
    // holder is a lock this replica is CURRENTLY relaying -- the pointer and a
    // heartbeat still inside the grace window, the very predicate the sweep
    // uses to decide the agent behind it is still there. Anyone else's lock
    // refuses the write, whatever the revisions -- the same answer
    // /roadmap/upsert gives a third party, and the reason the operator sees it
    // as a conflict to settle at reconnection rather than an edit that
    // silently landed.
    if (existing.locked === 1 && !relayHoldsLock(item.id, replicaId)) {
      log.info(
        `/roadmap/sync/push: card ${item.id} is work-locked by '${existing.locked_by}', replica ${replicaId} refused`
      );
      return {
        ok: false,
        conflict: { error: "conflict", reason: "locked_upstream", item: rowToSyncRow(existing) },
      };
    }
    // An `expected` of null claims the upstream has never seen this card, so a
    // row under the same id IS the divergence, whatever its content_rev.
    if (expected === null || existing.content_rev !== expected) {
      return {
        ok: false,
        conflict: { error: "conflict", reason: "content", item: rowToSyncRow(existing) },
      };
    }
    if (isNamedRoadmapLot(existing.lot_id) && item.kind === "directive" && existing.kind !== "directive") {
      log.warn(`/roadmap/sync/push: refused turning card ${item.id} of a named lot into a directive (lot_directive)`);
      return {
        error: `item '${item.id}' belongs to a named lot -- it cannot become a directive`,
        status: 400,
        code: "lot_directive",
      };
    }
    // A replica proves no execution holder: on a lot under execution it may only edit text.
    const held = rowToRoadmapItem(existing);
    const changesWork =
      item.status !== held.status ||
      item.kind !== held.kind ||
      item.inactive !== held.inactive ||
      item.directive !== held.directive ||
      JSON.stringify(item.target_peer_ids) !== JSON.stringify(held.target_peer_ids) ||
      JSON.stringify(item.depends_on) !== JSON.stringify(held.depends_on) ||
      (item.deleted_at === null) !== (existing.deleted_at === null);
    const takesClaim = item.status === "in_progress" && existing.status !== "in_progress";
    if (
      changesWork &&
      beginOrContinueExecution(existing, UNPROVEN_WRITER, takesClaim ? "claim" : "change", "/roadmap/sync/push")
    ) {
      return {
        ok: false,
        conflict: { error: "conflict", reason: "locked_upstream", item: rowToSyncRow(existing) },
      };
    }
    if (LOT_OFFLINE_UPSTREAM && changesWork && isNamedRoadmapLot(existing.lot_id)) {
      const lotId = existing.lot_id!;
      const current = storedLotSnapshots(existing.project_key, [lotId]).get(lotId) ?? null;
      if (lotBase === undefined || !lotStructureHolds(lotBase.lot_id, lotBase.base, lotId, current)) {
        log.info(
          `/roadmap/sync/push: card ${item.id} changes its work over ${lotBase === undefined ? "no" : "another"} structure of lot ${lotId}, replica ${replicaId} refused`
        );
        return {
          ok: false,
          conflict: { error: "conflict", reason: "coordination", item: rowToSyncRow(existing) },
        };
      }
      answeredLot = lotId;
    }
    // An omitted `queue` key leaves the upstream rank alone (older replicas never
    // send it), except on a terminal status, which always clears it. A rank, null
    // included, sent for a live card this broker holds in a named lot is dropped
    // and the content still lands. Lock columns (their own protocol) and
    // `operator_id` (a local signature proof) stay out of this SET on purpose.
    const rankDropped =
      isNamedRoadmapLot(existing.lot_id) &&
      item.queue !== undefined &&
      item.queue !== existing.queue &&
      !isTerminalStatus(item.status);
    if (rankDropped) log.warn(`/roadmap/sync/push: ${namedLotRankRefusal(item.id)}, rank ignored`);
    const writesRank = (item.queue !== undefined && !rankDropped) || isTerminalStatus(item.status);
    const pushedRank = writesRank ? queueForStatus(item.status, item.queue ?? null) : existing.queue;
    db.run(
      `UPDATE roadmap_items SET
         kind = ?, title = ?, description = ?, rationale = ?, context = ?, priority = ?,
         value = ?, effort = ?, status = ?, triage = ?, tags = ?, depends_on = ?, deleted_at = ?,
         directive = ?, target_peer_ids = ?, inactive = ?,
         queue = CASE WHEN ? = 1 THEN ? ELSE queue END, lot_id = ?,
         content_updated_at = ?,
         updated_by = ?, updated_at = ?
       WHERE id = ?`,
      [
        item.kind, item.title, item.description, item.rationale, item.context, item.priority,
        item.value, item.effort, item.status, item.triage, JSON.stringify(item.tags),
        JSON.stringify(item.depends_on), item.deleted_at, item.directive,
        JSON.stringify(item.target_peer_ids), item.inactive ? 1 : 0,
        writesRank ? 1 : 0,
        pushedRank,
        lotForRank(existing.lot_id, pushedRank),
        adoptedContentDate(
          item.content_updated_at ?? null,
          contentEquals(pickSyncContent(rowToRoadmapItem(existing)), pickSyncContent(item)),
          existing.content_updated_at
        ),
        item.updated_by, item.updated_at, item.id,
      ]
    );
  } else {
    if (expected !== null) {
      // The replica derives from a row this broker no longer has: it cannot be
      // fast-forwarded and cannot be inserted under a base that is gone.
      return { ok: false, conflict: { error: "conflict", reason: "missing", item: null } };
    }
    db.run(
      `INSERT INTO roadmap_items
         (id, project_key, kind, title, description, rationale, context, priority, value,
          effort, status, triage, tags, depends_on, created_by, updated_by, created_at, updated_at,
          deleted_at, queue, lot_id, directive, target_peer_ids, locked, inactive, content_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        item.id, item.project_key, item.kind, item.title, item.description, item.rationale,
        item.context, item.priority, item.value, item.effort, item.status, item.triage,
        JSON.stringify(item.tags), JSON.stringify(item.depends_on), item.created_by,
        item.updated_by, item.created_at, item.updated_at, item.deleted_at,
        // A brand-new card has no upstream rank to lose, so an omitted key
        // and an explicit null are the same NULL here -- unlike the SET
        // above, presence does not need to be distinguished on the INSERT.
        queueForStatus(item.status, item.queue ?? null),
        lotForRank(null, queueForStatus(item.status, item.queue ?? null)),
        item.directive, JSON.stringify(item.target_peer_ids), item.inactive ? 1 : 0,
        item.content_updated_at ?? null,
      ]
    );
  }
  const stored = getRoadmapRow(item.id)!;
  const row = rowToSyncRow(stored);
  const after = answeredLot === null ? null : lotMutationStates(stored.project_key, [answeredLot])[0]!;
  const lot_base: RoadmapSyncLotBase | undefined =
    after?.snapshot == null
      ? undefined
      : { lot_id: after.lot_id, base: { kind: "known", upstream_rev: after.upstream_rev, snapshot: after.snapshot } };
  return { ok: true, response: { item: row, rev: row.rev, content_rev: row.content_rev, ...(lot_base ? { lot_base } : {}) } };
}

/** The lot base a push carries, read by the grammar of the lot protocol; undefined when the push carries none. */
function readPushLotBase(raw: unknown): RoadmapSyncLotBase | undefined | { error: string; status: number } {
  if (raw === undefined) return undefined;
  const refuse = (why: string) => {
    log.warn(`/roadmap/sync/push: refused a lot_base, ${why}`);
    return { error: `lot_base ${why}`, status: 400 };
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("must be an object");
  const { lot_id: lotId, base, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return refuse("takes lot_id and base alone");
  if (typeof lotId !== "string" || !ROADMAP_ID_REGEX.test(lotId) || !isNamedRoadmapLot(lotId)) {
    return refuse("lot_id must name a lot other than the default one");
  }
  // Counted before the grammar walks the lists, as the v3 door bounds the same snapshots.
  const snapshot = Object(Object(base).snapshot) as { members?: unknown; execution_refs?: unknown };
  const size = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
  if (size(snapshot.members) + size(snapshot.execution_refs) > QUEUE_DELTA_MAX_IDS) {
    return refuse(`base lists more than ${QUEUE_DELTA_MAX_IDS} cards and executions`);
  }
  try {
    return { lot_id: lotId, base: canonicalLotBase(base) };
  } catch (e) {
    return refuse(`base is invalid: ${e instanceof Error ? e.message : String(e)}`);
  }
}

type QueueDeltaResult =
  | { ok: true; response: RoadmapQueueDeltaResponse }
  | { ok: false; conflict: RoadmapQueueDeltaConflict }
  | { error: string; status: number; op_index?: number; item_id?: string };

/**
 * What a receipt keeps: the identity of the mutation and which cards it moved,
 * never the cards themselves. A receipt is never purged, so a stored row would
 * grow it with every card the mutation touched and replay a stale copy of one.
 */
interface QueueDeltaReceipt {
  mutation_id: string;
  payload_hash: string;
  queue_rev: number;
  changes: { id: string; queue: number | null; rev: number }[];
}

/** The reply of a mutation, with the CURRENT rows of the cards it moved. */
function queueDeltaResponse(receipt: QueueDeltaReceipt, replayed: boolean): RoadmapQueueDeltaResponse {
  const items: RoadmapSyncRow[] = [];
  for (const { id } of receipt.changes) {
    const row = getRoadmapRow(id);
    if (row) items.push(rowToSyncRow(row));
  }
  return {
    mutation_id: receipt.mutation_id,
    payload_hash: receipt.payload_hash,
    queue_rev: receipt.queue_rev,
    replayed,
    items,
  };
}

/** Revision of one lot's queue; a lot that never held a card reads as 0. */
function lotQueueRev(projectKey: string, lotId: string): number {
  const row = db
    .query("SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = ?")
    .get(projectKey, lotId) as { rev: number } | null;
  return row?.rev ?? 0;
}

/** Revision of the default lot, the one queue the v1 envelope carries. */
function queueRev(projectKey: string): number {
  return lotQueueRev(projectKey, DEFAULT_ROADMAP_LOT_ID);
}

/**
 * The upstream half of a queue mutation: one envelope, one transaction, one
 * receipt. The receipt is looked up BEFORE the revision is compared, because
 * the commit of the first attempt is itself what made `expected_queue_rev`
 * stale for its own retry. A refusal writes nothing, the receipt included.
 * No `content_rev` is read: a rank move depends on the queue, not on what the
 * cards say.
 */
function handleRoadmapQueueDelta(
  body: RoadmapQueueDeltaRequest
): QueueDeltaResult | LotQueueDeltaResult | LotMutationResult | OtherBrokerRefusal {
  const route = "/roadmap/sync/queue-delta";
  const refused = refuseWhenReplica(route);
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas(route);
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken(route);
  if (unauthenticated) return unauthenticated;
  if (typeof body !== "object" || body === null) return { error: "body must be an object", status: 400 };
  const misdirected = refuseOtherBroker(route, body.expected_broker_id);
  if (misdirected) return misdirected;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  const projectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!projectKey) return { error: "project_key is required", status: 400 };
  const projectKeyCheck = validateProjectKey(projectKey);
  if (!projectKeyCheck.ok) {
    return { error: `project_key is invalid (${projectKeyCheck.reason})`, status: 400 };
  }
  const caseRefusal = projectKeyCaseRefusal(projectKey);
  if (caseRefusal) return { error: caseRefusal, status: 400 };
  if (typeof body.mutation_id !== "string" || !QUEUE_MUTATION_ID_REGEX.test(body.mutation_id)) {
    return { error: "mutation_id must be 8 to 64 chars of [A-Za-z0-9-]", status: 400 };
  }
  const mutationId = body.mutation_id;
  const envelope = body as unknown as Record<string, unknown>;
  if (envelope.version === 3 && LOT_OFFLINE_UPSTREAM) {
    return applyAutonomousLotMutation(envelope, replicaId, projectKey, mutationId);
  }
  if (envelope.version !== undefined) return applyLotQueueMutation(envelope, replicaId, projectKey, mutationId);
  const expected = syncInteger(body.expected_queue_rev, "expected_queue_rev", 0);
  if (typeof expected !== "number") return expected;
  const parsed = parseQueueDeltaOps(body.ops);
  if (!parsed.ok) return { error: parsed.error, status: 400, op_index: parsed.op_index };
  const ops = parsed.ops;
  const malformedId = queueDeltaCardIds(ops).find((id) => !ROADMAP_ID_REGEX.test(id));
  if (malformedId !== undefined) {
    return { error: `card id '${malformedId}' is malformed`, status: 400, item_id: malformedId };
  }
  const payloadHash = createHash("sha256").update(canonicalQueueDelta(projectKey, expected, ops)).digest("hex");

  const apply = db.transaction((): QueueDeltaResult => {
    const receipt = db
      .query(
        "SELECT payload_hash, response FROM roadmap_queue_receipts WHERE replica_id = ? AND project_key = ? AND mutation_id = ?"
      )
      .get(replicaId, projectKey, mutationId) as { payload_hash: string; response: string } | null;
    if (receipt) {
      if (receipt.payload_hash !== payloadHash) {
        return {
          ok: false,
          conflict: { error: "conflict", reason: "mutation_reused", queue_rev: queueRev(projectKey) },
        };
      }
      return { ok: true, response: queueDeltaResponse(JSON.parse(receipt.response) as QueueDeltaReceipt, true) };
    }
    const before = queueRev(projectKey);
    if (before !== expected) {
      return { ok: false, conflict: { error: "conflict", reason: "queue_rev", queue_rev: before } };
    }

    const cards = new Map<string, RoadmapRow>();
    for (const id of queueDeltaCardIds(ops)) {
      const row = getRoadmapRow(id);
      if (!row || row.project_key !== projectKey) {
        return { error: `unknown roadmap item '${id}' in this project`, status: 404, item_id: id };
      }
      if (isNamedRoadmapLot(row.lot_id)) {
        return { error: namedLotRankRefusal(id), status: 400, item_id: id };
      }
      cards.set(id, row);
    }
    for (const op of ops) {
      if (op.op !== "place" && op.op !== "join") continue;
      for (const id of op.ids) {
        const row = cards.get(id)!;
        if (row.status === "done" || row.status === "archived") {
          return { error: `item '${id}' is ${row.status} and cannot be queued`, status: 400, item_id: id };
        }
        if (row.inactive === 1) {
          return {
            error: `item '${id}' is inactive -- clear inactive before queuing it`,
            status: 403,
            item_id: id,
          };
        }
      }
    }

    // The queue the dispatcher and the reorder read: a done or archived card
    // that kept a rank is not in it, so it is never renumbered or rewritten here.
    const queued = db
      .query(
        "SELECT id, queue, kind FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL AND status NOT IN ('done', 'archived')"
      )
      .all(projectKey, DEFAULT_ROADMAP_LOT_ID) as { id: string; queue: number; kind: string }[];
    const applied = applyQueueDelta(queueToWaves(queued), ops);
    if (!applied.ok) {
      return { error: applied.error, status: 400, op_index: applied.op_index, ...(applied.item_id ? { item_id: applied.item_id } : {}) };
    }
    const kindOf = new Map(queued.map((row) => [row.id, row.kind]));
    for (const id of cards.keys()) kindOf.set(id, cards.get(id)!.kind);
    const named = new Set(queueDeltaMovedIds(ops));
    for (const wave of applied.waves) {
      if (wave.length < 2 || !wave.some((id) => named.has(id))) continue;
      const directive = wave.find((id) => kindOf.get(id) === "directive");
      if (directive !== undefined) {
        return { error: `directive item '${directive}' must be in a singleton wave`, status: 400, item_id: directive };
      }
    }

    const ranks = wavesToRanks(applied.waves);
    const previous = new Map(queued.map((row) => [row.id, row.queue]));
    const changed = [...new Set([...previous.keys(), ...ranks.keys()])].filter(
      (id) => (previous.get(id) ?? null) !== (ranks.get(id) ?? null)
    );
    // Only a card the operations move or remove is protected by its lock: a card
    // that merely takes a new rank number keeps its place relative to the others.
    const removed = changed.filter((id) => !ranks.has(id));
    for (const id of new Set([...named, ...removed])) {
      const row = cards.get(id) ?? getRoadmapRow(id);
      if (row && row.locked === 1 && !relayHoldsLock(id, replicaId)) {
        log.info(`${route}: card ${id} is work-locked by '${row.locked_by}', replica ${replicaId} refused`);
        return {
          ok: false,
          conflict: { error: "conflict", reason: "locked_upstream", queue_rev: before, item_id: id },
        };
      }
    }

    const by = relayedAuthor("deck", replicaId);
    for (const id of changed) {
      db.run(
        "UPDATE roadmap_items SET queue = ?, lot_id = COALESCE(lot_id, ?), updated_by = ?, updated_at = datetime('now') WHERE id = ?",
        [ranks.get(id) ?? null, DEFAULT_ROADMAP_LOT_ID, by, id]
      );
    }
    const after = queueRev(projectKey);
    const stored: QueueDeltaReceipt = {
      mutation_id: mutationId,
      payload_hash: payloadHash,
      queue_rev: after,
      changes: changed.map((id) => {
        const row = getRoadmapRow(id)!;
        return { id, queue: row.queue, rev: row.rev };
      }),
    };
    db.run(
      `INSERT INTO roadmap_queue_receipts
         (replica_id, project_key, mutation_id, payload_hash, queue_rev_before, queue_rev_after, response)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [replicaId, projectKey, mutationId, payloadHash, before, after, JSON.stringify(stored)]
    );
    return { ok: true, response: queueDeltaResponse(stored, false) };
  });
  try {
    return apply();
  } catch (error) {
    log.error(`${route}: queue delta write failed`, error);
    return { error: "queue delta write failed", status: 500 };
  }
}

type LotQueueDeltaResult =
  | { ok: true; response: RoadmapLotQueueDeltaResponse }
  | { ok: false; conflict: RoadmapLotQueueDeltaConflict }
  | { error: string; status: number; op_index?: number; item_id?: string; lot_id?: string; code?: "lot_directive" };

/** Stored beside v1 receipts; the two are told apart by their payload hash before either is parsed. */
interface LotQueueDeltaReceipt {
  v: 2;
  mutation_id: string;
  payload_hash: string;
  lot_revs: Record<string, number>;
  changes: { id: string; lot_id: string | null; queue: number | null; rev: number }[];
}

function lotQueueDeltaResponse(receipt: LotQueueDeltaReceipt, replayed: boolean): RoadmapLotQueueDeltaResponse {
  return {
    mutation_id: receipt.mutation_id,
    payload_hash: receipt.payload_hash,
    lot_revs: receipt.lot_revs,
    replayed,
    items: receipt.changes.flatMap(({ id }) => {
      const row = getRoadmapRow(id);
      return row ? [rowToSyncRow(row)] : [];
    }),
  };
}

/** The v2 half of /roadmap/sync/queue-delta, reached past the gates the two envelopes share. */
function applyLotQueueMutation(
  envelope: Record<string, unknown>,
  replicaId: string,
  projectKey: string,
  mutationId: string
): LotQueueDeltaResult {
  const route = "/roadmap/sync/queue-delta";
  let result: LotQueueDeltaResult;
  try {
    result = judgeLotQueueMutation(envelope, replicaId, projectKey, mutationId);
  } catch (error) {
    log.error(`${route}: v2 queue delta write failed`, error);
    return { error: "queue delta write failed", status: 500 };
  }
  if ("error" in result) {
    log.warn(`${route}: v2 queue delta refused (${result.status}) for ${mutationId}: ${result.error}`);
  } else if (!result.ok) {
    const { reason, lot_id, item_id } = result.conflict;
    log.warn(
      `${route}: v2 queue delta refused (409 ${reason}) for ${mutationId}, lot ${lot_id ?? "-"}, card ${item_id ?? "-"}`
    );
  }
  return result;
}

/**
 * One transaction and one receipt, as for v1: the receipt is looked up before
 * any revision is compared, and a refusal writes nothing. Each listed lot is
 * judged on its own revision. The receipt table's revision columns hold the
 * default lot's, whatever lots the mutation names.
 */
function judgeLotQueueMutation(
  envelope: Record<string, unknown>,
  replicaId: string,
  projectKey: string,
  mutationId: string
): LotQueueDeltaResult {
  if (envelope.version !== 2) return { error: "version must be 2 for an envelope that carries one", status: 400 };
  if (envelope.expected_queue_rev !== undefined) {
    return { error: "a version 2 envelope carries lots, not expected_queue_rev", status: 400 };
  }
  const parsed = parseLotQueueDelta(envelope.lots, envelope.ops);
  if (!parsed.ok) {
    return { error: parsed.error, status: 400, ...(parsed.op_index === undefined ? {} : { op_index: parsed.op_index }) };
  }
  const { lots, ops } = parsed;
  const malformedId = lotQueueDeltaCardIds(ops).find((id) => !ROADMAP_ID_REGEX.test(id));
  if (malformedId !== undefined) {
    return { error: `card id '${malformedId}' is malformed`, status: 400, item_id: malformedId };
  }
  const payloadHash = createHash("sha256").update(canonicalLotQueueDelta(projectKey, lots, ops)).digest("hex");
  const lotRevs = (): Record<string, number> =>
    Object.fromEntries(lots.map(({ lot_id }) => [lot_id, lotQueueRev(projectKey, lot_id)]));
  const conflict = (
    reason: RoadmapLotQueueDeltaConflict["reason"],
    named: { lot_id?: string; item_id?: string } = {}
  ): LotQueueDeltaResult => ({ ok: false, conflict: { error: "conflict", reason, lot_revs: lotRevs(), ...named } });

  return db.transaction((): LotQueueDeltaResult => {
    const receipt = db
      .query(
        "SELECT payload_hash, response FROM roadmap_queue_receipts WHERE replica_id = ? AND project_key = ? AND mutation_id = ?"
      )
      .get(replicaId, projectKey, mutationId) as { payload_hash: string; response: string } | null;
    if (receipt) {
      if (receipt.payload_hash !== payloadHash) return conflict("mutation_reused");
      return { ok: true, response: lotQueueDeltaResponse(JSON.parse(receipt.response) as LotQueueDeltaReceipt, true) };
    }
    const stale = lots.find((lot) => lotQueueRev(projectKey, lot.lot_id) !== lot.expected_queue_rev);
    if (stale) return conflict("queue_rev", { lot_id: stale.lot_id });

    const closed = new Set<string>();
    for (const { lot_id } of lots) {
      if (lot_id === DEFAULT_ROADMAP_LOT_ID) continue;
      const lot = db
        .query("SELECT closed_at FROM roadmap_lots WHERE project_key = ? AND id = ?")
        .get(projectKey, lot_id) as { closed_at: string | null } | null;
      if (!lot) return { error: `unknown lot '${lot_id}' in this project`, status: 404, lot_id };
      if (lot.closed_at !== null) closed.add(lot_id);
    }
    // A closed lot takes no card and no rank; cards may still leave it.
    for (const op of ops) {
      const destination =
        op.op === "move_members" ? op.to : op.op === "place" || op.op === "join" ? op.lot_id : null;
      if (destination !== null && closed.has(destination)) return conflict("lot_closed", { lot_id: destination });
    }

    const cards = new Map<string, RoadmapRow>();
    for (const id of lotQueueDeltaCardIds(ops)) {
      const row = getRoadmapRow(id);
      if (!row || row.project_key !== projectKey) {
        return { error: `unknown roadmap item '${id}' in this project`, status: 404, item_id: id };
      }
      cards.set(id, row);
    }
    // Only the cards an operation brings or queues: a directive serving as anchor, or leaving a lot, passes.
    for (const [op_index, op] of ops.entries()) {
      if (op.op !== "move_members" && op.op !== "place" && op.op !== "join") continue;
      if (!isNamedRoadmapLot(op.op === "move_members" ? op.to : op.lot_id)) continue;
      const directive = op.ids.find((id) => cards.get(id)!.kind === "directive");
      if (directive !== undefined) {
        return {
          error: `directive item '${directive}' cannot join a named lot`,
          status: 400,
          code: "lot_directive",
          item_id: directive,
          op_index,
        };
      }
    }
    for (const op of ops) {
      if (op.op !== "place" && op.op !== "join") continue;
      for (const id of op.ids) {
        const row = cards.get(id)!;
        if (row.status === "done" || row.status === "archived") {
          return { error: `item '${id}' is ${row.status} and cannot be queued`, status: 400, item_id: id };
        }
        if (row.inactive === 1) {
          return { error: `item '${id}' is inactive -- clear inactive before queuing it`, status: 403, item_id: id };
        }
      }
    }

    const queued = db
      .query(
        `SELECT * FROM roadmap_items WHERE project_key = ? AND lot_id IN (${lots.map(() => "?").join(", ")})
           AND queue IS NOT NULL AND status NOT IN ('done', 'archived')`
      )
      .all(projectKey, ...lots.map((lot) => lot.lot_id)) as RoadmapRow[];
    const stored = new Map([...queued, ...cards.values()].map((row) => [row.id, row]));
    const applied = applyLotQueueDelta(
      {
        membership: new Map([...stored.values()].map((row) => [row.id, row.lot_id])),
        waves: new Map(
          lots.map(({ lot_id }) => [
            lot_id,
            queueToWaves(queued.filter((row) => row.lot_id === lot_id) as { id: string; queue: number }[]),
          ])
        ),
      },
      ops
    );
    if (!applied.ok) {
      if (applied.code === "lot_mismatch") return conflict("lot_mismatch", { item_id: applied.item_id });
      return {
        error: applied.error,
        status: 400,
        op_index: applied.op_index,
        ...(applied.item_id ? { item_id: applied.item_id } : {}),
      };
    }
    const moved = new Set(lotQueueDeltaMovedIds(ops));
    const ranks = new Map<string, number>();
    for (const waves of applied.waves.values()) {
      for (const wave of waves) {
        const directive = wave.find((id) => stored.get(id)!.kind === "directive");
        if (wave.length > 1 && directive !== undefined && wave.some((id) => moved.has(id))) {
          return { error: `directive item '${directive}' must be in a singleton wave`, status: 400, item_id: directive };
        }
      }
      for (const [id, rank] of wavesToRanks(waves)) ranks.set(id, rank);
    }

    const changed = [...new Set([...queued.map((row) => row.id), ...moved])]
      .map((id) => ({ id, lot_id: applied.membership.get(id) ?? null, queue: ranks.get(id) ?? null }))
      .filter((next) => {
        const row = stored.get(next.id)!;
        return row.lot_id !== next.lot_id || row.queue !== next.queue;
      });
    // As for v1: the lock protects a card the operations move or unqueue, not
    // one that merely takes a new rank number.
    const guarded = new Set([...moved, ...changed.filter((next) => next.queue === null).map((next) => next.id)]);
    for (const id of guarded) {
      const row = stored.get(id)!;
      if (row.locked === 1 && !relayHoldsLock(id, replicaId)) return conflict("locked_upstream", { item_id: id });
    }
    // A rank or a membership of a lot under execution never moves from a replica, whichever side it is on.
    for (const next of changed) {
      const row = stored.get(next.id)!;
      if (
        beginOrContinueExecution(row, UNPROVEN_WRITER, "restructure", "/roadmap/sync/queue-delta") ||
        beginOrContinueExecution({ ...row, lot_id: next.lot_id }, UNPROVEN_WRITER, "restructure", "/roadmap/sync/queue-delta")
      ) {
        return conflict("locked_upstream", { item_id: next.id });
      }
    }
    const sent = changed.find((next) => strandsOpenSend(stored.get(next.id)!, next.lot_id));
    if (sent) return conflict("locked_upstream", { item_id: sent.id });

    const defaultRevBefore = queueRev(projectKey);
    const by = relayedAuthor("deck", replicaId);
    for (const next of changed) {
      db.run(
        "UPDATE roadmap_items SET lot_id = ?, queue = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
        [next.lot_id, next.queue, by, next.id]
      );
    }
    const record: LotQueueDeltaReceipt = {
      v: 2,
      mutation_id: mutationId,
      payload_hash: payloadHash,
      lot_revs: lotRevs(),
      changes: changed.map((next) => ({ ...next, rev: getRoadmapRow(next.id)!.rev })),
    };
    db.run(
      `INSERT INTO roadmap_queue_receipts
         (replica_id, project_key, mutation_id, payload_hash, queue_rev_before, queue_rev_after, response)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [replicaId, projectKey, mutationId, payloadHash, defaultRevBefore, queueRev(projectKey), JSON.stringify(record)]
    );
    return { ok: true, response: lotQueueDeltaResponse(record, false) };
  })();
}

// --- Autonomous lot mutations: version 3 of the queue delta, behind LOT_OFFLINE_UPSTREAM ---

const LOT_DELTA_BODY_MAX = 2_097_152;
/** An import file carries whole cards, so it runs far past the entry journaled from it. */
const LOT_IMPORT_BODY_MAX = 33_554_432;
/** Also what one conflict branch holds, so it stays well under the bound of a conflict. */
const LOT_DELTA_TEXT_MAX = 1_048_576;
const LOT_CONFLICT_BYTES_MAX = 4_194_304;
const LOT_MUTATION_KEYS = [
  "replica_id", "project_key", "mutation_id", "version", "lots", "meta", "ops", "expected_broker_id",
];

type LotMutationRefusal = {
  error: string;
  status: number;
  code: RoadmapLotMutationRefusalCode;
  item_id?: string;
  lot_id?: string;
  op_index?: number;
  meta_index?: number;
};

type LotMutationResult =
  | { ok: true; response: RoadmapLotMutationResponse }
  | { ok: false; conflict: RoadmapLotQueueDeltaConflict }
  | LotMutationRefusal
  | { error: string; status: 500 };

/** Thrown inside the transaction so that a mutation overflowing its conflict writes nothing. */
class LotMutationConflictFull extends Error {
  constructor(message = "the conflict this mutation belongs to holds no further branch") {
    super(message);
  }
}

/** Thrown the same way when the conflict would name more lots than one resolution can carry. */
class LotMutationConflictTooWide extends Error {
  constructor(lots: number) {
    super(`the conflict of this mutation would name ${lots} lots, ${LOT_CONFLICT_LOTS_MAX} at most`);
  }
}

function byLotId<T extends { lot_id: string }>(rows: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const held = grouped.get(row.lot_id);
    if (held) held.push(row);
    else grouped.set(row.lot_id, [row]);
  }
  return grouped;
}

/** Condition on `lot_id`: one of the lots bound as a JSON list. */
const AMONG_LOTS = "IN (SELECT value FROM json_each(?2))";

/**
 * Condition on a row of `roadmap_lot_facts`: shown outside this database. A replica with offline lots shows a fact
 * it wrote itself only once the upstream holds it, the sent cursor having reached it.
 */
function sharedLotFact(alias: string): string {
  if (!LOT_OFFLINE_REPLICA) return "1";
  return `(${alias}.written_here = 0 OR ${alias}.seq <= COALESCE((SELECT CAST(value AS INTEGER) FROM roadmap_sync_meta WHERE key = 'lot_facts_sent_seq'), 0))`;
}

/** Condition on an execution row: no start of its own is still held back. */
function sharedLotExecution(alias: string): string {
  if (!LOT_OFFLINE_REPLICA) return "1";
  return `NOT EXISTS (SELECT 1 FROM roadmap_lot_facts u WHERE u.project_key = ${alias}.project_key AND u.lot_id = ${alias}.lot_id
            AND u.execution_ref = ${alias}.execution_ref AND u.kind = 'start' AND NOT ${sharedLotFact("u")})`;
}

/**
 * Each of these lots as this broker compares it, those it holds no row of left
 * out: canonical creator, every card and every execution it has heard of. A
 * fixed number of reads, however many lots are asked for.
 */
function storedLotSnapshots(projectKey: string, lotIds: readonly string[]): Map<string, LotSnapshot> {
  const asked = JSON.stringify(lotIds);
  const lots = db
    .query(`SELECT * FROM roadmap_lots WHERE project_key = ?1 AND id ${AMONG_LOTS}`)
    .all(projectKey, asked) as RoadmapLot[];
  const cards = byLotId(
    db
      .query(`SELECT id, lot_id, queue, status FROM roadmap_items WHERE project_key = ?1 AND lot_id ${AMONG_LOTS} ORDER BY id`)
      .all(projectKey, asked) as (Pick<RoadmapRow, "id" | "queue" | "status"> & { lot_id: string })[]
  );
  const executions = byLotId(
    db
      .query(
        `SELECT lot_id, execution_ref FROM roadmap_lot_executions e
          WHERE project_key = ?1 AND lot_id ${AMONG_LOTS} AND execution_ref IS NOT NULL AND ${sharedLotExecution("e")}
         UNION SELECT lot_id, execution_ref FROM roadmap_lot_facts f
          WHERE project_key = ?1 AND lot_id ${AMONG_LOTS} AND kind = 'start' AND ${sharedLotFact("f")}
         ORDER BY execution_ref`
      )
      .all(projectKey, asked) as { lot_id: string; execution_ref: string }[]
  );
  return new Map(
    lots.map((lot) => {
      const held = cards.get(lot.id) ?? [];
      const queued = held.filter(
        (card): card is typeof card & { queue: number } => card.queue !== null && !isTerminalStatus(card.status)
      );
      const snapshot: LotSnapshot = {
        name: lot.name,
        color: lot.color,
        closed_at: lot.closed_at,
        created_by: lot.created_by,
        created_at: lot.created_at,
        members: held.map((card) => card.id),
        waves: queueToWaves(queued),
        execution_refs: (executions.get(lot.id) ?? []).map((row) => row.execution_ref),
      };
      return [lot.id, snapshot];
    })
  );
}

/** The state of each of these lots as shown outside this database, in the order asked. */
function lotMutationStates(
  projectKey: string,
  lotIds: readonly string[],
  snapshots = storedLotSnapshots(projectKey, lotIds)
): RoadmapLotMutationState[] {
  const asked = JSON.stringify(lotIds);
  const states = byLotId(
    db
      .query(
        `SELECT lot_id, coordination_rev, relayed_created_by FROM roadmap_lot_sync_state
          WHERE project_key = ?1 AND lot_id ${AMONG_LOTS}`
      )
      .all(projectKey, asked) as { lot_id: string; coordination_rev: number; relayed_created_by: string | null }[]
  );
  const queues = byLotId(
    db
      .query(`SELECT lot_id, rev FROM roadmap_queue_state WHERE project_key = ?1 AND lot_id ${AMONG_LOTS}`)
      .all(projectKey, asked) as { lot_id: string; rev: number }[]
  );
  return lotIds.map((lotId) => {
    const state = states.get(lotId)?.[0];
    const snapshot = snapshots.get(lotId);
    return {
      lot_id: lotId,
      upstream_rev: state?.coordination_rev ?? 0,
      queue_rev: queues.get(lotId)?.[0]?.rev ?? 0,
      snapshot: snapshot ? { ...snapshot, created_by: state?.relayed_created_by ?? snapshot.created_by } : null,
    };
  });
}

/** The tombstones still standing over these lot ids: a kept lot holding its id again, closed, has none. */
function standingTombstones(
  projectKey: string,
  lotIds: readonly string[],
  snapshots?: ReadonlyMap<string, LotSnapshot>
): Map<string, { closed_at: string }> {
  const rows = db
    .query(
      `SELECT t.lot_id, t.closed_at, s.coordination_rev AS kept_rev
         FROM roadmap_lot_tombstones t LEFT JOIN roadmap_lot_sync_state s
           ON s.project_key = t.project_key AND s.lot_id = t.lot_id AND s.kept_at IS NOT NULL
        WHERE t.project_key = ?1 AND t.lot_id ${AMONG_LOTS}`
    )
    .all(projectKey, JSON.stringify(lotIds)) as { lot_id: string; closed_at: string; kept_rev: number | null }[];
  const held =
    snapshots ?? storedLotSnapshots(projectKey, rows.filter((row) => row.kept_rev !== null).map((row) => row.lot_id));
  const standing = new Map<string, { closed_at: string }>();
  for (const { lot_id, closed_at, kept_rev } of rows) {
    const snapshot = held.get(lot_id);
    const restored = kept_rev === null || !snapshot ? null : { upstream_rev: kept_rev, snapshot };
    if (judgeTombstone(true, restored)) standing.set(lot_id, { closed_at });
  }
  return standing;
}

/** A base built from what this broker shows names the relayed creator: it is read back as the canonical one. */
function withCanonicalCreators(projectKey: string, delta: AutonomousDelta): AutonomousDelta {
  const seen = delta.lots.flatMap(({ lot_id, base }) => (base?.kind === "known" ? [[lot_id, base.snapshot.created_by]] : []));
  const rows = db
    .query(
      `SELECT l.id AS lot_id, l.created_by FROM json_each(?2) seen
         JOIN roadmap_lots l ON l.project_key = ?1 AND l.id = json_extract(seen.value, '$[0]')
         JOIN roadmap_lot_sync_state s ON s.project_key = l.project_key AND s.lot_id = l.id
        WHERE s.relayed_created_by = json_extract(seen.value, '$[1]')`
    )
    .all(projectKey, JSON.stringify(seen)) as { lot_id: string; created_by: string }[];
  const canonical = new Map(rows.map((row) => [row.lot_id, row.created_by]));
  return {
    ...delta,
    lots: delta.lots.map((entry) => {
      const created_by = canonical.get(entry.lot_id);
      if (entry.base?.kind !== "known" || created_by === undefined) return entry;
      return { ...entry, base: { ...entry.base, snapshot: { ...entry.base.snapshot, created_by } } };
    }),
  };
}

interface LotConflictRow {
  conflict_id: string;
  revision: number;
  lot_ids: string;
  card_ids: string;
  bases: string;
  branches: string;
  reasons: string;
}

/**
 * Condition on `c`: an open conflict about the shape of one of the lots bound as
 * a project key and a JSON list of lot ids. A provenance conflict blocks no
 * mutation and is merged into none.
 */
const OPEN_SHAPE_CONFLICT_OF_LOTS = `c.conflict_id IN (SELECT conflict_id FROM roadmap_sync_conflict_lots
    WHERE project_key = ? AND lot_id IN (SELECT value FROM json_each(?)))
  AND ${OPEN_CONFLICT} AND c.conflict_id NOT LIKE 'fact:%'`;

function joinsLotConflict(projectKey: string, lotIds: readonly string[]): boolean {
  const found = db
    .query(`SELECT 1 FROM roadmap_sync_conflicts c WHERE ${OPEN_SHAPE_CONFLICT_OF_LOTS} LIMIT 1`)
    .get(projectKey, JSON.stringify(lotIds));
  return found !== null;
}

/**
 * Loads the open conflicts of these lots, at most one per lot, to merge them with
 * one more branch. Throws before loading any when the result would pass a bound.
 */
function openLotConflicts(projectKey: string, lotIds: readonly string[], branch: object): LotConflictRow[] {
  const bound = [projectKey, JSON.stringify(lotIds)];
  const held = db
    .query(
      `SELECT COUNT(*) AS conflicts, COALESCE(SUM(c.branch_count), 0) AS branches, COALESCE(SUM(c.branch_bytes), 0) AS bytes
         FROM roadmap_sync_conflicts c WHERE ${OPEN_SHAPE_CONFLICT_OF_LOTS}`
    )
    .get(...bound) as { conflicts: number; branches: number; bytes: number };
  // Merging the stored lists drops one bracket pair per conflict and adds one comma each.
  const bytes = 2 + held.bytes - held.conflicts + Buffer.byteLength(JSON.stringify(branch), "utf8");
  if (held.branches + 1 > LOT_CONFLICT_BRANCH_MAX || bytes > LOT_CONFLICT_BYTES_MAX) throw new LotMutationConflictFull();
  return db
    .query(
      `SELECT conflict_id, revision, lot_ids, card_ids, bases, branches, reasons FROM roadmap_sync_conflicts c
        WHERE ${OPEN_SHAPE_CONFLICT_OF_LOTS} ORDER BY c.created_seq`
    )
    .all(...bound) as LotConflictRow[];
}

/** Executions named by any copy of a fact one of these lots holds under two contents. */
function ambiguousExecutions(projectKey: string, lotIds: readonly string[]): Set<string> {
  const rows = db
    .query(
      `SELECT j.value AS execution_ref
         FROM roadmap_sync_conflict_lots l JOIN roadmap_sync_conflicts c ON c.conflict_id = l.conflict_id,
           json_each(c.execution_refs) j
        WHERE l.project_key = ?1 AND l.lot_id ${AMONG_LOTS} AND l.conflict_id LIKE 'fact:%' AND ${OPEN_CONFLICT}`
    )
    .all(projectKey, JSON.stringify(lotIds)) as { execution_ref: string }[];
  return new Set(rows.map((row) => row.execution_ref));
}

/**
 * Whether accepting would rest on an ambiguous fact. Executions decide a
 * comparison only when one side is closed and the other is not.
 */
function restsOnAmbiguousFact(
  projectKey: string,
  lotId: string,
  base: LotBase,
  proposal: LotSnapshot,
  stored: LotSnapshot
): boolean {
  if ((proposal.closed_at === null) === (stored.closed_at === null)) return false;
  const seen = new Set(base.kind === "known" ? base.snapshot.execution_refs : []);
  const ambiguous = ambiguousExecutions(projectKey, [lotId]);
  return [...proposal.execution_refs, ...stored.execution_refs].some((ref) => !seen.has(ref) && ambiguous.has(ref));
}

/**
 * One conflict over everything the mutation ties together. The oldest of the
 * conflicts it joins survives, one revision past the highest of them.
 */
function recordLotConflict(
  projectKey: string,
  mutation: {
    replica_id: string;
    mutation_id: string;
    delta: AutonomousDelta;
    text: string;
    lot_ids: string[];
    reasons: Iterable<RoadmapLotMutationReason>;
  }
): string {
  const lists = <T>(rows: readonly LotConflictRow[], column: "lot_ids" | "card_ids" | "bases" | "branches" | "reasons") =>
    rows.flatMap((row) => JSON.parse(row[column]) as T[]);
  const branch = {
    replica_id: mutation.replica_id,
    mutation_id: mutation.mutation_id,
    mutation: JSON.parse(mutation.text) as object,
  };
  const tied = openLotConflicts(projectKey, mutation.lot_ids, branch);
  const linked = linkedLots(
    [...tied.map((row) => ({ lot_ids: lists<string>([row], "lot_ids") })), { lot_ids: mutation.lot_ids }],
    mutation.lot_ids
  );
  if (linked.length > LOT_CONFLICT_LOTS_MAX) throw new LotMutationConflictTooWide(linked.length);
  const branches = [...lists<object>(tied, "branches"), branch];
  const kept = JSON.stringify(branches);
  // The first base each lot was seen at stays: later gestures depend on it.
  const bases = new Map<string, object>();
  for (const seen of [
    ...lists<{ lot_id: string }>(tied, "bases"),
    ...mutation.delta.lots.map(({ lot_id, base }) => ({ lot_id, base })),
  ]) {
    if (!bases.has(seen.lot_id)) bases.set(seen.lot_id, seen);
  }
  const union = (held: string[], added: Iterable<string>) => JSON.stringify([...new Set([...held, ...added])].sort());
  const crowded = tied.length > 0 ? null : openShapeRefusal(projectKey, mutation.replica_id);
  if (crowded !== null) throw new LotMutationConflictFull(crowded);
  const survivor = tied[0]?.conflict_id ?? randomUUID();
  // The creating replica is stored on insertion alone: joining a conflict does not take it over.
  db.run(
    `INSERT INTO roadmap_sync_conflicts
       (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons, created_seq, created_by_replica)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(created_seq), 0) + 1 FROM roadmap_sync_conflicts), ?)
     ON CONFLICT(conflict_id) DO UPDATE SET revision = excluded.revision, lot_ids = excluded.lot_ids,
       card_ids = excluded.card_ids, bases = excluded.bases, branches = excluded.branches, reasons = excluded.reasons`,
    [
      survivor,
      projectKey,
      Math.max(0, ...tied.map((row) => row.revision)) + 1,
      JSON.stringify(linked),
      union(lists<string>(tied, "card_ids"), lotQueueDeltaCardIds(mutation.delta.ops)),
      JSON.stringify([...bases.values()]),
      kept,
      union(lists<string>(tied, "reasons"), mutation.reasons),
      mutation.replica_id,
    ]
  );
  for (const row of tied.slice(1)) {
    db.run("UPDATE roadmap_sync_conflicts SET merged_into = ? WHERE conflict_id = ?", [survivor, row.conflict_id]);
    db.run("DELETE FROM roadmap_sync_conflict_lots WHERE conflict_id = ?", [row.conflict_id]);
  }
  indexConflictLots(projectKey, survivor, linked);
  log.warn(`roadmap sync: lot mutation ${mutation.mutation_id} of replica ${mutation.replica_id} held in conflict ${survivor}`);
  return survivor;
}

const planCard = (row: RoadmapRow): LotPlanCard => ({
  lot_id: row.lot_id,
  queue: row.queue,
  terminal: isTerminalStatus(row.status),
  inactive: row.inactive === 1,
  directive: row.kind === "directive",
});

/** The ranked cards of the default queue, closed ones left out. */
function rankedDefaultCards(projectKey: string): (RoadmapRow & { queue: number })[] {
  return db
    .query(
      `SELECT * FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL
         AND status NOT IN ('done', 'archived')`
    )
    .all(projectKey, DEFAULT_ROADMAP_LOT_ID) as (RoadmapRow & { queue: number })[];
}

/**
 * Writes the lots and the card places of an accepted plan, as given. A lot with
 * no row yet is inserted, `shownCreator` naming whom it shows as its creator.
 */
function writeLotPlan(
  projectKey: string,
  plan: {
    writes: ReadonlyMap<string, LotSnapshot>;
    moves: readonly { id: string; lot_id: string | null; queue: number | null }[];
  },
  isNew: (lotId: string) => boolean,
  shownCreator: (lotId: string, lot: LotSnapshot) => string | null,
  by: string
): void {
  for (const [lotId, lot] of plan.writes) {
    if (isNew(lotId)) {
      db.run(
        "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [projectKey, lotId, lot.name, lot.created_by, lot.created_at, lot.closed_at, lot.color]
      );
      db.run(
        `INSERT INTO roadmap_lot_sync_state (project_key, lot_id, relayed_created_by) VALUES (?, ?, ?)
         ON CONFLICT(project_key, lot_id) DO UPDATE SET relayed_created_by = excluded.relayed_created_by`,
        [projectKey, lotId, shownCreator(lotId, lot)]
      );
    } else {
      db.run("UPDATE roadmap_lots SET name = ?, color = ?, closed_at = ? WHERE project_key = ? AND id = ?", [
        lot.name,
        lot.color,
        lot.closed_at,
        projectKey,
        lotId,
      ]);
    }
  }
  for (const move of plan.moves) {
    db.run(
      "UPDATE roadmap_items SET lot_id = ?, queue = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
      [move.lot_id, move.queue, by, move.id]
    );
  }
}

/** Run inside the mutation's transaction: every refusal returns before the first write. */
function settleAutonomousMutation(
  sent: AutonomousDelta,
  text: string,
  payloadHash: string,
  replicaId: string,
  projectKey: string,
  mutationId: string
): Exclude<LotMutationResult, { status: 500 }> {
  const refuse = (
    status: number,
    code: RoadmapLotMutationRefusalCode,
    error: string,
    named: { item_id?: string; lot_id?: string; op_index?: number } = {}
  ): LotMutationRefusal => ({ error, status, code, ...named });
  const namedLots = sent.lots.map((entry) => entry.lot_id);

  const receipt = db
    .query(
      "SELECT payload_hash, response FROM roadmap_queue_receipts WHERE replica_id = ? AND project_key = ? AND mutation_id = ?"
    )
    .get(replicaId, projectKey, mutationId) as { payload_hash: string; response: string } | null;
  if (receipt) {
    if (receipt.payload_hash !== payloadHash) {
      const lot_revs = Object.fromEntries(namedLots.map((id) => [id, lotQueueRev(projectKey, id)]));
      return { ok: false, conflict: { error: "conflict", reason: "mutation_reused", lot_revs } };
    }
    const stored = (JSON.parse(receipt.response) as { response: RoadmapLotMutationResponse }).response;
    return { ok: true, response: { ...stored, replayed: true } };
  }

  const cards = new Map<string, RoadmapRow>();
  for (const id of lotQueueDeltaCardIds(sent.ops)) {
    const row = getRoadmapRow(id);
    if (!row || row.project_key !== projectKey) {
      return refuse(404, "lot_unknown_card", `unknown roadmap item '${id}' in this project`, { item_id: id });
    }
    cards.set(id, row);
  }
  for (const [op_index, op] of sent.ops.entries()) {
    if (op.op !== "move_members" && op.op !== "place" && op.op !== "join") continue;
    if (!isNamedRoadmapLot(op.op === "move_members" ? op.to : op.lot_id)) continue;
    const directive = op.ids.find((id) => cards.get(id)!.kind === "directive");
    if (directive !== undefined) {
      return refuse(400, "lot_directive", `directive item '${directive}' cannot join a named lot`, {
        item_id: directive,
        op_index,
      });
    }
  }

  const delta = withCanonicalCreators(projectKey, sent);
  const defaultRev = queueRev(projectKey);
  const expected = delta.default_queue?.expected_queue_rev;
  const proposal = proposeLots(delta, expected === defaultRev ? queueToWaves(rankedDefaultCards(projectKey)) : null);
  if (!proposal.ok && proposal.code === "invalid") {
    const { error, ok: _, code: __, ...named } = proposal;
    return refuse(400, "lot_delta_invalid", error, named);
  }

  const reasons = new Set<RoadmapLotMutationReason>(proposal.ok ? [] : ["unknown_base"]);
  const writes = new Map<string, LotSnapshot>();
  const snapshots = storedLotSnapshots(projectKey, namedLots);
  const stored = new Map(namedLots.map((id) => [id, snapshots.get(id) ?? null]));
  let merged = false;
  if (proposal.ok) {
    const purged = standingTombstones(projectKey, namedLots, snapshots);
    for (const { lot_id, base } of delta.lots) {
      if (purged.has(lot_id)) {
        reasons.add("purged");
        continue;
      }
      const local = proposal.lots.get(lot_id)!;
      const remote = stored.get(lot_id)!;
      const compared = compareLot(base, local, remote);
      if (compared.outcome === "conflict") {
        for (const reason of compared.reasons) reasons.add(reason);
        continue;
      }
      if (remote && restsOnAmbiguousFact(projectKey, lot_id, base!, local, remote)) {
        reasons.add("fact_provenance");
        continue;
      }
      if (compared.outcome === "merged" || compared.outcome === "remote") merged = true;
      if (compared.outcome === "local") writes.set(lot_id, local);
      if (compared.outcome === "merged") writes.set(lot_id, compared.merged);
    }
  }

  const joined = joinsLotConflict(projectKey, namedLots);
  const linked = new Set(namedLots);
  let moves: { id: string; lot_id: string | null; queue: number | null }[] = [];
  if (proposal.ok && reasons.size === 0 && !joined) {
    const held = [...writes.keys()].flatMap(
      (id) => db.query("SELECT * FROM roadmap_items WHERE project_key = ? AND lot_id = ?").all(projectKey, id) as RoadmapRow[]
    );
    const members = [...writes.values()].flatMap((lot) => lot.members.flatMap((id) => getRoadmapRow(id) ?? []));
    for (const row of [...held, ...members, ...(expected === undefined ? [] : rankedDefaultCards(projectKey))]) {
      if (row.project_key === projectKey) cards.set(row.id, row);
    }
    const plan = planApply(delta, proposal, writes, new Map([...cards].map(([id, row]) => [id, planCard(row)])), defaultRev);
    if (!plan.ok && plan.code === "invalid") {
      const code = plan.reason === "unknown_card" ? "lot_unknown_card" : plan.reason === "lot_directive" ? "lot_directive" : "lot_delta_invalid";
      return refuse(code === "lot_unknown_card" ? 404 : 400, code, `${plan.reason}: card '${plan.item_id}'`, {
        item_id: plan.item_id,
      });
    }
    if (!plan.ok) {
      for (const reason of plan.reasons) reasons.add(reason);
      for (const id of plan.lot_ids) linked.add(id);
    } else {
      moves = plan.moves;
      for (const [lotId, result] of writes) {
        if (openLotExecution(projectKey, lotId)) reasons.add("open_execution");
        const closing = result.closed_at !== null && stored.get(lotId)?.closed_at === null;
        if (closing && openLotSends(projectKey, lotId).length > 0) reasons.add("open_send");
      }
      const moved = new Set(lotQueueDeltaMovedIds(delta.ops));
      for (const move of moves) {
        const row = cards.get(move.id)!;
        if (strandsOpenSend(row, move.lot_id)) reasons.add("open_send");
        // As for the other envelopes: a lock protects a card moved or unqueued, not one merely renumbered.
        if (!moved.has(move.id) && move.queue !== null) continue;
        if (row.locked === 1 && !relayHoldsLock(move.id, replicaId)) reasons.add("locked");
      }
    }
  }
  // A card found elsewhere than its source ties the lot holding it, whatever else refused the mutation.
  for (const op of delta.ops) {
    if (op.op !== "move_members") continue;
    for (const id of op.ids) {
      const current = cards.get(id)!.lot_id;
      if (current !== op.from && current !== op.to && current !== null && isNamedRoadmapLot(current)) linked.add(current);
    }
  }

  const conflicted = joined || reasons.size > 0;
  let conflictId: string | undefined;
  if (conflicted) {
    conflictId = recordLotConflict(projectKey, {
      replica_id: replicaId,
      mutation_id: mutationId,
      delta: sent,
      text,
      lot_ids: [...linked].sort(),
      reasons,
    });
  } else {
    writeLotPlan(
      projectKey,
      { writes, moves },
      (lotId) => stored.get(lotId) === null,
      (_, lot) => relayedAuthor(lot.created_by, replicaId),
      relayedAuthor("deck", replicaId)
    );
  }

  const response: RoadmapLotMutationResponse = {
    mutation_id: mutationId,
    payload_hash: payloadHash,
    outcome: conflicted ? "conflict" : merged ? "merged" : "applied",
    ...(conflictId === undefined ? {} : { conflict_id: conflictId, reasons: [...reasons].sort() }),
    lots: lotMutationStates(projectKey, namedLots),
    ...(delta.default_queue ? { default_queue_rev: queueRev(projectKey) } : {}),
    items: conflicted ? [] : moves.map((move) => rowToSyncRow(getRoadmapRow(move.id)!)),
    replayed: false,
  };
  db.run(
    `INSERT INTO roadmap_queue_receipts
       (replica_id, project_key, mutation_id, payload_hash, queue_rev_before, queue_rev_after, response)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [replicaId, projectKey, mutationId, payloadHash, defaultRev, queueRev(projectKey), JSON.stringify({ v: 3, response })]
  );
  return { ok: true, response };
}

/** The version 3 half of /roadmap/sync/queue-delta: parsed, bounded, then judged in one transaction. */
function applyAutonomousLotMutation(
  envelope: Record<string, unknown>,
  replicaId: string,
  projectKey: string,
  mutationId: string
): LotMutationResult {
  const route = "/roadmap/sync/queue-delta";
  const refused = (result: LotMutationRefusal): LotMutationRefusal => {
    log.warn(`${route}: v3 lot mutation ${mutationId} refused (${result.status} ${result.code}): ${result.error}`);
    return result;
  };
  const oversized = (error: string) => refused({ error, status: 413, code: "lot_delta_too_large" });
  const invalid = (error: string, meta_index?: number, op_index?: number) =>
    refused({
      error,
      status: 400,
      code: "lot_delta_invalid",
      ...(meta_index === undefined ? {} : { meta_index }),
      ...(op_index === undefined ? {} : { op_index }),
    });
  const extra = Object.keys(envelope).find((key) => !LOT_MUTATION_KEYS.includes(key));
  if (extra !== undefined) return invalid(`a version 3 envelope takes no key '${extra.slice(0, 64)}'`);
  const parsed = parseAutonomousDelta(envelope.lots, envelope.meta, envelope.ops);
  if (!parsed.ok) {
    return parsed.code === "too_large" ? oversized(parsed.error) : invalid(parsed.error, parsed.meta_index, parsed.op_index);
  }
  const text = canonicalAutonomousDelta(projectKey, parsed.delta);
  if (Buffer.byteLength(text, "utf8") > LOT_DELTA_TEXT_MAX) {
    return oversized(`the canonical text of the mutation exceeds ${LOT_DELTA_TEXT_MAX} bytes`);
  }
  const payloadHash = createHash("sha256").update(text).digest("hex");
  try {
    const settle = db.transaction(() =>
      settleAutonomousMutation(parsed.delta, text, payloadHash, replicaId, projectKey, mutationId)
    );
    const result = settle();
    return "error" in result ? refused(result) : result;
  } catch (error) {
    if (error instanceof LotMutationConflictFull) {
      lotConflictRefusals += 1;
      return refused({ error: error.message, status: 409, code: "lot_conflict_full" });
    }
    // An integrity refusal, not a full bound to retry against: the same envelope stays too wide.
    if (error instanceof LotMutationConflictTooWide) {
      lotConflictRefusals += 1;
      return refused({ error: error.message, status: 400, code: "lot_conflict_too_wide" });
    }
    log.error(`${route}: v3 lot mutation write failed`, error);
    return { error: "queue delta write failed", status: 500 };
  }
}

// --- The operator's direct resolution of a lot conflict ---

type LotResolveRefusal = {
  error: string;
  status: number;
  code: RoadmapLotResolutionRefusalCode;
  reasons?: RoadmapLotMutationReason[];
  revision?: number;
  merged_into?: string;
};

const refuseResolution = (
  status: number,
  code: RoadmapLotResolutionRefusalCode,
  error: string,
  named: Pick<LotResolveRefusal, "reasons" | "revision" | "merged_into"> = {}
): LotResolveRefusal => ({ error, status, code, ...named });

/** The conflict a merged one ended up in, however many merges away. */
function survivingConflict(conflictId: string): string {
  const end = db
    .query(
      `WITH RECURSIVE chain(id) AS (
         SELECT ?1 UNION SELECT c.merged_into FROM chain JOIN roadmap_sync_conflicts c ON c.conflict_id = chain.id
          WHERE c.merged_into IS NOT NULL)
       SELECT id FROM chain WHERE NOT EXISTS (
         SELECT 1 FROM roadmap_sync_conflicts c WHERE c.conflict_id = chain.id AND c.merged_into IS NOT NULL)`
    )
    .get(conflictId) as { id: string };
  return end.id;
}

/**
 * Why this broker refuses a resolution the current state accepts. Reads a fixed
 * number of statements as long as nothing stands in the way.
 */
function resolutionBlocks(
  projectKey: string,
  plan: Extract<LotResolutionOutcome, { ok: true }>,
  added: readonly string[],
  stored: ReadonlyMap<string, LotSnapshot>,
  cards: ReadonlyMap<string, RoadmapRow>,
  relay: string | null
): RoadmapLotMutationReason[] {
  const { delta, writes, moves, restored } = plan;
  const reasons = new Set<RoadmapLotMutationReason>();
  const taken = db
    .query(
      `SELECT 1 FROM roadmap_sync_conflict_lots l JOIN roadmap_sync_conflicts c ON c.conflict_id = l.conflict_id
        WHERE l.project_key = ?1 AND l.lot_id ${AMONG_LOTS} AND ${OPEN_CONFLICT} LIMIT 1`
    )
    .get(projectKey, JSON.stringify(added));
  if (taken) reasons.add("identity");
  const executing = db
    .query(`SELECT lot_id FROM roadmap_lot_executions WHERE project_key = ?1 AND lot_id ${AMONG_LOTS} AND state <> 'closed'`)
    .all(projectKey, JSON.stringify([...writes.keys()])) as { lot_id: string }[];
  for (const { lot_id } of executing) {
    if (openLotExecution(projectKey, lot_id)) reasons.add("open_execution");
  }
  // A restored lot was closed before it was purged: bringing it back closes nothing.
  const closing = [...writes]
    .filter(([id, lot]) => lot.closed_at !== null && !restored.includes(id) && !stored.get(id)?.closed_at)
    .map(([id]) => id);
  if (ambiguousExecutions(projectKey, closing).size > 0) reasons.add("fact_provenance");
  const places = new Map(moves.map((move) => [move.id, move.lot_id]));
  const sends = db
    .query(
      `SELECT s.card_id, s.project_key = ?1 AND s.lot_id ${AMONG_LOTS} AS waited
         FROM roadmap_lot_dispatched s JOIN roadmap_items i ON i.id = s.card_id
        WHERE s.settled_at IS NULL AND i.status NOT IN ('done', 'archived')
          AND (waited OR s.card_id IN (SELECT value FROM json_each(?3)))`
    )
    .all(projectKey, JSON.stringify(closing), JSON.stringify([...places.keys()])) as { card_id: string; waited: number }[];
  const stranded = sends.some(
    ({ card_id, waited }) => waited === 1 || strandsOpenSend(cards.get(card_id)!, places.get(card_id) ?? null)
  );
  if (stranded) reasons.add("open_send");
  const moved = new Set(lotQueueDeltaMovedIds(delta.ops));
  // As for a mutation: a lock protects a card moved or unqueued, not one merely renumbered,
  // and yields to the replica relaying it.
  const held = moves.some(
    (move) =>
      (moved.has(move.id) || move.queue === null) &&
      cards.get(move.id)!.locked === 1 &&
      !(relay !== null && relayHoldsLock(move.id, relay))
  );
  if (held) reasons.add("locked");
  return [...reasons].sort();
}

/** Run inside the resolution's transaction: every refusal returns before the first write of the decision. */
function settleLotResolution(
  decision: RoadmapLotResolutionDecision,
  canonical: string,
  by: string,
  relay: string | null
): RoadmapSyncLotResolveResponse | LotResolveRefusal {
  const { project_key: projectKey, conflict_id, revision, resolution_id } = decision;
  // The relayed author keeps a prefix of the replica id alone: the whole one is digested.
  const digest = createHash("sha256")
    .update(relay === null ? canonical : `${canonical}\n${relay}`)
    .digest("hex");
  const receipt = db
    .query("SELECT digest, resolved_by, response FROM roadmap_lot_resolutions WHERE resolution_id = ?")
    .get(resolution_id) as { digest: string; resolved_by: string; response: string } | null;
  if (receipt) {
    if (receipt.digest !== digest || receipt.resolved_by !== by) {
      return refuseResolution(409, "lot_resolution_reused", "this resolution_id already names another decision");
    }
    return { ...(JSON.parse(receipt.response) as RoadmapSyncLotResolveResponse), replayed: true };
  }

  const conflict = db
    .query("SELECT * FROM roadmap_sync_conflicts WHERE conflict_id = ? AND project_key = ?")
    .get(conflict_id, projectKey) as
    | (LotConflictRow & { merged_into: string | null; resolution_id: string | null; created_by_replica: string | null })
    | null;
  if (!conflict) return refuseResolution(404, "lot_conflict_unknown", "unknown lot conflict");
  if (conflict.merged_into !== null) {
    const merged_into = survivingConflict(conflict_id);
    return refuseResolution(409, "lot_conflict_merged", `this conflict was merged into ${merged_into}`, { merged_into });
  }
  if (conflict.resolution_id !== null || conflict.revision !== revision) {
    const error = conflict.resolution_id !== null ? "this conflict is resolved" : `this conflict is at revision ${conflict.revision}`;
    return refuseResolution(409, "lot_conflict_stale", error, { revision: conflict.revision });
  }
  const lotIds = storedStrings(conflict.lot_ids);
  if (lotIds.length > LOT_CONFLICT_LOTS_MAX) {
    const error = `this conflict names ${lotIds.length} lots, ${LOT_CONFLICT_LOTS_MAX} at most are resolved`;
    return refuseResolution(409, "lot_conflict_too_wide", error);
  }

  const { meta, ops, restore } = JSON.parse(canonical) as Pick<AutonomousDelta, "meta" | "ops"> & { restore: unknown[] };
  const oversize = lotResolutionSizeRefusal({ meta, ops, restore });
  if (oversize) return refuseResolution(400, "lot_resolution_invalid", oversize);
  // Every named lot the decision can ask about, read together.
  const asked = [...new Set([...lotIds, ...meta.map((change) => change.lot_id), ...lotQueueDeltaLots(ops)])].filter(
    isNamedRoadmapLot
  );
  const stored = storedLotSnapshots(projectKey, asked);
  const tombstones = standingTombstones(projectKey, asked, stored);
  const revs = new Map(lotMutationStates(projectKey, asked, stored).map((lot) => [lot.lot_id, lot.upstream_rev]));
  const ranked = rankedDefaultCards(projectKey);
  const cards = new Map<string, RoadmapRow>();
  const outcome = validateResolution(decision.resolution, {
    conflict: {
      conflict_id,
      lot_ids: lotIds,
      card_ids: storedStrings(conflict.card_ids),
      bases: (JSON.parse(conflict.bases) as unknown[]).flatMap(
        (raw) => readStoredEntry(conflict_id, "base", () => projectLotBase(raw)) ?? []
      ),
    },
    lot: (id) => ({ upstream_rev: revs.get(id)!, snapshot: stored.get(id) ?? null, tombstone: tombstones.get(id) ?? null }),
    default_queue: { rev: queueRev(projectKey), waves: queueToWaves(ranked) },
    cards: (named) => {
      const held = db
        .query(
          `SELECT * FROM roadmap_items WHERE project_key = ?1
             AND (lot_id ${AMONG_LOTS} OR id IN (SELECT value FROM json_each(?3)))`
        )
        .all(projectKey, JSON.stringify(asked), JSON.stringify(named)) as RoadmapRow[];
      for (const row of [...ranked, ...held]) cards.set(row.id, row);
      return new Map([...cards].map(([id, row]) => [id, planCard(row)]));
    },
  });
  if (!outcome.ok) {
    const { code, error, reasons } = outcome;
    if (code === "directive") return refuseResolution(400, "lot_directive", error);
    if (code === "stale") return refuseResolution(409, "lot_resolution_stale", error);
    if (code === "blocked") return refuseResolution(409, "lot_resolution_blocked", error, { reasons });
    return refuseResolution(400, "lot_resolution_invalid", error);
  }

  const { delta, writes, moves, restored } = outcome;
  const conflictLots = new Set(lotIds);
  const added = [...writes.keys()].filter((id) => !conflictLots.has(id));
  const reasons = resolutionBlocks(projectKey, outcome, added, stored, cards, relay);
  if (reasons.length > 0) {
    const error = `this broker refuses the resolution: ${reasons.join(", ")}`;
    return refuseResolution(409, "lot_resolution_blocked", error, { reasons });
  }

  const at = new Date().toISOString();
  // Read before the inserts, which forget the creator a purged id showed.
  const shown = new Map(
    (
      db
        .query(`SELECT lot_id, relayed_created_by FROM roadmap_lot_sync_state WHERE project_key = ?1 AND lot_id ${AMONG_LOTS}`)
        .all(projectKey, JSON.stringify(restored)) as { lot_id: string; relayed_created_by: string | null }[]
    ).map((row) => [row.lot_id, row.relayed_created_by])
  );
  const branches = JSON.parse(conflict.branches) as { replica_id: string; mutation?: Pick<AutonomousDelta, "meta"> }[];
  const maker = (lotId: string): string =>
    branches.find((branch) => branch.mutation?.meta.some((c) => c.op === "create" && c.lot_id === lotId))?.replica_id ??
    conflict.created_by_replica!;
  // A lot new to the conflict is this operator's own, whatever creator the decision names.
  const own = new Set(added);
  writeLotPlan(
    projectKey,
    {
      writes: new Map([...writes].map(([id, lot]) => [id, own.has(id) ? { ...lot, created_by: by, created_at: at } : lot])),
      moves,
    },
    (lotId) => !stored.has(lotId),
    (lotId, lot) => {
      if (own.has(lotId)) return null;
      return restored.includes(lotId) ? shown.get(lotId) ?? null : relayedAuthor(lot.created_by, maker(lotId));
    },
    by
  );
  db.run(
    "UPDATE roadmap_lot_sync_state SET kept_at = ? WHERE project_key = ? AND lot_id IN (SELECT value FROM json_each(?))",
    [at, projectKey, JSON.stringify(restored)]
  );
  db.run("UPDATE roadmap_sync_conflicts SET resolution_id = ? WHERE conflict_id = ?", [resolution_id, conflict_id]);
  db.run("DELETE FROM roadmap_sync_conflict_lots WHERE conflict_id = ?", [conflict_id]);

  const written = new Map(
    (
      db
        .query("SELECT * FROM roadmap_items WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(moves.map((move) => move.id))) as RoadmapRow[]
    ).map((row) => [row.id, row])
  );
  const response: RoadmapSyncLotResolveResponse = {
    resolution_id,
    conflict_id,
    outcome: "resolved",
    lots: lotMutationStates(projectKey, [...lotIds, ...added]),
    ...(delta.default_queue ? { default_queue_rev: queueRev(projectKey) } : {}),
    items: moves.map((move) => rowToSyncRow(written.get(move.id)!)),
    replayed: false,
  };
  db.run(
    `INSERT INTO roadmap_lot_resolutions (resolution_id, project_key, conflict_id, digest, response, resolved_by, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [resolution_id, projectKey, conflict_id, digest, JSON.stringify(response), by, at]
  );
  log.info(`roadmap sync: lot conflict ${conflict_id} resolved by '${by}' (resolution ${resolution_id})`);
  return response;
}

type LotResolutionResult =
  | RoadmapSyncLotResolveResponse
  | RoadmapSyncLotPendingResponse
  | LotResolveRefusal
  | { error: string; status: number; code?: RoadmapSyncResolveRefusalCode };

function tracedResolutionRefusal(route: string, result: LotResolveRefusal): LotResolveRefusal {
  log.warn(`${route}: lot resolution refused (${result.status} ${result.code}): ${result.error}`);
  return result;
}

/** The text a decision is digested from, or why its grammar refuses it. */
function readLotDecision(route: string, decision: RoadmapLotResolutionDecision): string | LotResolveRefusal {
  const invalid = (error: string) =>
    tracedResolutionRefusal(route, refuseResolution(400, "lot_resolution_invalid", error));
  const { project_key, conflict_id, revision, resolution_id, resolution } = decision;
  if (typeof project_key !== "string" || !validateProjectKey(project_key).ok) return invalid("project_key is invalid");
  const caseRefusal = projectKeyCaseRefusal(project_key);
  if (caseRefusal) return invalid(caseRefusal);
  if (typeof conflict_id !== "string" || !conflict_id) return invalid("conflict_id is required");
  if (!Number.isSafeInteger(revision) || revision < 1) return invalid("revision must be a positive integer");
  if (typeof resolution_id !== "string" || !QUEUE_MUTATION_ID_REGEX.test(resolution_id)) {
    return invalid("resolution_id must be 8 to 64 chars of [A-Za-z0-9-]");
  }
  try {
    return canonicalLotResolution({ project_key, conflict_id, revision, resolution });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return invalid(error.message);
  }
}

/** Reads a decision off the wire, whichever door brought it, and settles it in one transaction. */
function applyLotResolution(
  route: string,
  decision: RoadmapLotResolutionDecision,
  by: string,
  relay: string | null
): LotResolutionResult {
  const canonical = readLotDecision(route, decision);
  if (typeof canonical !== "string") return canonical;
  try {
    const result = db.transaction(() => settleLotResolution(decision, canonical, by, relay))();
    return "error" in result ? tracedResolutionRefusal(route, result) : result;
  } catch (error) {
    log.error(`${route}: lot resolution write failed`, error);
    return { error: "lot resolution write failed", status: 500 };
  }
}

/**
 * The replica's side of its operator's door: a decision it can judge valid is recorded for the upstream,
 * which alone settles it, and nothing of it is applied here. One decision waits per conflict; a refused
 * one gives way.
 */
function recordLotResolution(route: string, decision: RoadmapLotResolutionDecision): LotResolutionResult {
  const canonical = readLotDecision(route, decision);
  if (typeof canonical !== "string") return canonical;
  const refused = (status: number, code: RoadmapLotResolutionRefusalCode, error: string) =>
    tracedResolutionRefusal(route, refuseResolution(status, code, error));
  const oversize = lotResolutionSizeRefusal(JSON.parse(canonical) as Parameters<typeof lotResolutionSizeRefusal>[0]);
  if (oversize) return refused(400, "lot_resolution_invalid", oversize);
  const { project_key, conflict_id, revision, resolution_id, resolution } = decision;
  const digest = createHash("sha256").update(canonical).digest("hex");
  return db.transaction((): LotResolutionResult => {
    const named = db
      .query("SELECT digest, refused FROM roadmap_lot_pending_resolutions WHERE resolution_id = ?")
      .get(resolution_id) as { digest: string; refused: string | null } | null;
    // The digest covers the project and the conflict.
    if (named && named.digest !== digest) {
      return refused(409, "lot_resolution_reused", "this resolution_id already names another decision");
    }
    const waiting = db
      .query(
        `SELECT 1 FROM roadmap_lot_pending_resolutions
          WHERE project_key = ? AND conflict_id = ? AND resolution_id <> ? AND refused IS NULL`
      )
      .get(project_key, conflict_id, resolution_id);
    if (waiting) return refused(409, "lot_resolution_pending", "a resolution of this conflict already waits for the upstream");
    const replayed = named !== null && named.refused === null;
    if (!replayed) {
      const sent: RoadmapLotResolutionDecision = { project_key, conflict_id, revision, resolution_id, resolution };
      db.run(
        `INSERT OR REPLACE INTO roadmap_lot_pending_resolutions (project_key, conflict_id, resolution_id, digest, decision)
         VALUES (?, ?, ?, ?, ?)`,
        [project_key, conflict_id, resolution_id, digest, JSON.stringify(sent)]
      );
      log.info(`roadmap sync: resolution ${resolution_id} of a lot conflict recorded for the upstream`);
    }
    return { resolution_id, conflict_id, outcome: "pending", replayed };
  })();
}

/** The direct door: this broker's operator, whose proof names this door and this broker. */
function handleRoadmapSyncLotResolve(body: RoadmapSyncLotResolveRequest, author: RoadmapAuthor): LotResolutionResult {
  const route = "/roadmap/sync/resolve";
  const refused = (status: number, code: RoadmapLotResolutionRefusalCode, error: string) =>
    tracedResolutionRefusal(route, refuseResolution(status, code, error));
  // 'deck' is reserved, taken under the operator's signature alone; every other reserved name is one too.
  if (author.by !== "deck") {
    return refused(403, "lot_resolution_unproven", "a lot conflict is resolved by the operator alone, as 'deck'");
  }
  const closed = LOT_OFFLINE_REPLICA
    ? null
    : refuseWhenReplica(route) ?? requireServeReplicas(route) ?? requireBrokerToken(route);
  if (closed) return closed;
  // Both are signed: a proof made for another door or another broker settles nothing here.
  if (body.route !== route || body.broker_id !== BROKER_ID) {
    return refused(403, "lot_resolution_misbound", "this proof was made for another route or broker");
  }
  return LOT_OFFLINE_REPLICA ? recordLotResolution(route, body) : applyLotResolution(route, body, author.by, null);
}

const LOT_RELAY_KEYS = ["replica_id", "lot_resolution", "expected_broker_id"];
const LOT_DECISION_KEYS = ["project_key", "conflict_id", "revision", "resolution_id", "resolution"];

/**
 * The relayed door: a decision proven by the operator of a replica, on that
 * replica. Here it is only the replica's word under the Bearer, so the body
 * names no author and the write is attributed to the replica.
 */
function handleRoadmapSyncLotRelay(body: RoadmapSyncLotRelayRequest): LotResolutionResult {
  const route = "/roadmap/sync/resolve-relayed";
  const closed =
    refuseWhenReplica(route) ??
    requireServeReplicas(route) ??
    requireBrokerToken(route) ??
    refuseOtherBroker(route, body.expected_broker_id);
  if (closed) return closed;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  const refused = (code: RoadmapLotResolutionRefusalCode, error: string) =>
    tracedResolutionRefusal(route, refuseResolution(400, code, error));
  if (!LOT_OFFLINE_UPSTREAM) return refused("lot_offline_unsupported", "this broker does not receive lot resolutions");
  const decision = Object(body.lot_resolution) as RoadmapLotResolutionDecision;
  const extra =
    Object.keys(body).find((key) => !LOT_RELAY_KEYS.includes(key)) ??
    Object.keys(decision).find((key) => !LOT_DECISION_KEYS.includes(key));
  if (extra !== undefined) {
    return refused("lot_resolution_invalid", `a relayed resolution takes no key '${extra.slice(0, 64)}'`);
  }
  return applyLotResolution(route, decision, relayedAuthor("deck", replicaId), replicaId);
}

type SyncLockResult =
  | { ok: true; claim: RoadmapSyncLockClaimResponse }
  | { ok: true; release: RoadmapSyncLockReleaseResponse }
  | { ok: false; contested: RoadmapSyncLockClaimResponse }
  | { ok: false; inactive: RoadmapSyncLockInactiveResponse }
  | { error: string; status: number; code?: OtherBrokerRefusal["code"] };

/**
 * The upstream half of the lock relay. A relayed lock keeps the agent's
 * peer_id in `locked_by` for display, carries `locked_by_token = NULL` (the
 * agent's credential never leaves its own broker) and is kept alive by
 * `lock_relay_seen`, which the sweep reads in place of the absent peer row.
 */
function handleRoadmapSyncLock(body: RoadmapSyncLockRequest): SyncLockResult {
  const refused = refuseWhenReplica("/roadmap/sync/lock");
  if (refused) return refused;
  const notAnUpstream = requireServeReplicas("/roadmap/sync/lock");
  if (notAnUpstream) return notAnUpstream;
  const unauthenticated = requireBrokerToken("/roadmap/sync/lock");
  if (unauthenticated) return unauthenticated;
  const misdirected = refuseOtherBroker("/roadmap/sync/lock", body.expected_broker_id);
  if (misdirected) return misdirected;
  const replicaId = syncReplicaId(body.replica_id);
  if (typeof replicaId !== "string") return replicaId;
  if (body.action !== "claim" && body.action !== "release") {
    return { error: "action must be 'claim' or 'release'", status: 400 };
  }
  if (typeof body.id !== "string" || !ROADMAP_ID_REGEX.test(body.id)) {
    return { error: "id is missing or malformed", status: 400 };
  }
  const owner = body.owner;
  if (typeof owner !== "object" || owner === null) {
    return { error: "owner { peer_id, group_id } is required", status: 400 };
  }
  const normalizedOwner = normalizeAuthorIdentity(
    typeof owner.peer_id === "string" ? owner.peer_id : ""
  );
  if (!normalizedOwner.ok) {
    return { error: "owner.peer_id is empty or outside [a-z0-9:_-]", status: 400 };
  }
  const ownerPeer = normalizedOwner.value;
  const ownerGroup = typeof owner.group_id === "string" ? owner.group_id : null;
  const tag = `${ownerPeer}@${replicaId}`;

  const row = getRoadmapRow(body.id);
  if (!row) {
    if (body.action === "release") {
      // A release for a card this broker does not have has nothing left to
      // undo: answering 200 lets the replica clear its pending release
      // instead of retrying it forever.
      return { ok: true, release: { released: false, item: null } };
    }
    return { error: "unknown roadmap item", status: 404 };
  }
  const contested = parseStringList(row.lock_contested_by);
  const withoutOwner = contested.filter((entry) => entry !== tag);
  const heldByThisRelay =
    row.locked === 1 && row.lock_relay === replicaId && row.locked_by === ownerPeer;

  if (body.action === "claim") {
    // The same rule an agent's own claim obeys: a card the operator set aside
    // cannot be taken, whichever broker the taker sits behind. The replica
    // refuses it locally too, so reaching this is a replica out of step -- not
    // a reason to let the claim through.
    if (refusesInactiveClaim(row.inactive === 1, row.status, row.locked === 1, row.status, true)) {
      // Refused with a body of its own, not the generic error shape: a replica
      // that read this as the contested answer would mark a lock conflict on a
      // card no one else holds.
      return { ok: false, inactive: { error: "inactive", item: rowToSyncRow(row) } };
    }
    // Re-asserting a relayed lock continues it; any other claim takes the card.
    if (beginOrContinueExecution(row, UNPROVEN_WRITER, heldByThisRelay ? "change" : "claim", "/roadmap/sync/lock")) {
      return { ok: false, contested: { scope: "contested", item: rowToSyncRow(row) } };
    }
    if (row.locked === 0) {
      db.run(
        `UPDATE roadmap_items SET
           locked = 1, locked_by = ?, locked_group = ?, locked_by_token = NULL,
           locked_at = datetime('now'), lock_relay = ?, lock_relay_seen = datetime('now'),
           lock_contested_by = ?
         WHERE id = ?`,
        [ownerPeer, ownerGroup, replicaId, JSON.stringify(withoutOwner), body.id]
      );
    } else if (heldByThisRelay) {
      // Re-assertion. `lock_relay_seen` alone is deliberately outside the
      // rev-tracked columns, so a heartbeat every tick does not re-publish
      // the row to every other replica.
      if (withoutOwner.length !== contested.length) {
        db.run(
          "UPDATE roadmap_items SET lock_relay_seen = datetime('now'), lock_contested_by = ? WHERE id = ?",
          [JSON.stringify(withoutOwner), body.id]
        );
      } else {
        db.run("UPDATE roadmap_items SET lock_relay_seen = datetime('now') WHERE id = ?", [body.id]);
      }
    } else {
      // Refused: annotate the holder so the operator sees who else wants it,
      // and write only when the annotation actually changes (an unchanged
      // list re-written every tick would bump `rev` forever).
      if (!contested.includes(tag)) {
        db.run("UPDATE roadmap_items SET lock_contested_by = ? WHERE id = ?", [
          JSON.stringify([...contested, tag]),
          body.id,
        ]);
      }
      return { ok: false, contested: { scope: "contested", item: rowToSyncRow(getRoadmapRow(body.id)!) } };
    }
    return { ok: true, claim: { scope: "global", item: rowToSyncRow(getRoadmapRow(body.id)!) } };
  }

  // No execution door here: a relay giving back its own lock only lowers its hold.
  if (heldByThisRelay) {
    db.run(
      `UPDATE roadmap_items SET ${CLEAR_LOCK_SET}, ${CLEAR_LOCK_RELAY_SET} WHERE id = ?`,
      [body.id]
    );
    return { ok: true, release: { released: true, item: rowToSyncRow(getRoadmapRow(body.id)!) } };
  }
  // Not ours to release: the only thing this owner can withdraw is its own
  // contested claim.
  if (withoutOwner.length !== contested.length) {
    db.run("UPDATE roadmap_items SET lock_contested_by = ? WHERE id = ?", [
      JSON.stringify(withoutOwner),
      body.id,
    ]);
  }
  return { ok: true, release: { released: false, item: rowToSyncRow(getRoadmapRow(body.id)!) } };
}

/**
 * Answers in every mode, so one Deck poll can tell a replica from a broker
 * that has no replication state at all. 'upstream' is the mode of a broker
 * configured to defer to a remote one: its clients talk to that remote broker
 * directly, so it holds no cursor and no conflicts of its own.
 */
function handleRoadmapSyncStatus(): RoadmapSyncStatus {
  if (BROKER_MODE === "local") return { mode: "local", ...lotConflictStatus(), ...lotBlockedFactStatus() };
  if (BROKER_MODE === "remote") return { mode: "upstream", ...lotConflictStatus(), ...lotBlockedFactStatus() };
  // `conflicts`, `pending_push` and `refused` are BROKER-WIDE, every project
  // included: a replica mirrors every project its upstream carries, and the
  // operator's badge must not hide work waiting under another project_key.
  const conflicts = (
    db.query("SELECT COUNT(*) AS n FROM roadmap_items WHERE sync_state = 'conflict'").get() as {
      n: number;
    }
  ).n;
  const pendingPush = (
    db.query(`SELECT COUNT(*) AS n FROM roadmap_items WHERE ${SYNC_PENDING_PUSH_WHERE}`).get() as {
      n: number;
    }
  ).n;
  const scopeRows = db
    .query(
      "SELECT lock_scope AS scope, COUNT(*) AS n FROM roadmap_items WHERE lock_scope IS NOT NULL GROUP BY lock_scope"
    )
    .all() as { scope: string; n: number }[];
  const locks = { local: 0, global: 0, contested: 0, remote: 0 };
  for (const r of scopeRows) {
    if (r.scope === "local" || r.scope === "global" || r.scope === "contested" || r.scope === "remote") {
      locks[r.scope] = r.n;
    }
  }
  return {
    mode: "replica",
    upstream_url: UPSTREAM_URL ?? "",
    online: syncPublished.online,
    since: syncPublished.since,
    offline_reason: syncPublished.offline_reason,
    last_error: syncPublished.last_error,
    last_sync_at: syncPublished.last_sync_at,
    cursor: parseInt(syncMetaGet("upstream_cursor") ?? "0", 10),
    conflicts,
    pending_push: pendingPush,
    refused: syncPublished.refused,
    refused_locks: syncPublished.refused_locks,
    queue_replaced: syncPublished.queue_replaced,
    queue_outbox: {
      pending: (db.query("SELECT COUNT(*) AS n FROM roadmap_queue_outbox").get() as { n: number }).n,
      refused: syncPublished.queue_refusals,
      last_failure: syncPublished.queue_last_failure,
    },
    ...lotOfflineStatus(),
    ...lotBlockedFactStatus(),
    locks,
    federation: syncPublished.federation,
  };
}

function lotOfflineStatus(): Pick<RoadmapSyncStatus, "lot_offline"> {
  if (!LOT_OFFLINE_REPLICA) return {};
  const shared = syncMetaGet("lot_upstream_broker_id") !== null && !lotPlacesWithheld();
  const blocked = allQueueEntries().flatMap((entry) =>
    entry.blocked === null
      ? []
      : [
          {
            project_key: entry.project_key,
            mutation_id: entry.mutation_id,
            lot_ids: entryLots(entry),
            code: entry.blocked,
          },
        ]
  );
  const conflicts = db
    .query(
      `SELECT project_key, lot_id, conflict_id FROM roadmap_lot_sync_state
        WHERE conflict_id IS NOT NULL ORDER BY project_key, lot_id`
    )
    .all() as RoadmapLotOfflineStatus["conflicts"];
  const resolutions = (
    db
      .query(
        `SELECT project_key, conflict_id, resolution_id, refused AS code FROM roadmap_lot_pending_resolutions
          ORDER BY project_key, conflict_id`
      )
      .all() as Omit<RoadmapLotPendingResolution, "state">[]
  ).map((row): RoadmapLotPendingResolution => ({ ...row, state: row.code === null ? "pending" : "refused" }));
  return { lot_offline: { sharing: shared ? "supported" : "unsupported", blocked, conflicts, resolutions } };
}

/**
 * Rebuilds the operator's arbitration material: what this broker holds, what
 * the upstream held when the two diverged, and the content both derive from.
 * A row whose stored upstream snapshot cannot be read is reported in the log
 * and left out -- presenting a conflict with no remote side would offer a
 * choice that cannot be applied.
 */
function handleRoadmapSyncConflicts(
  body: RoadmapSyncConflictsRequest
): RoadmapSyncConflictsResponse | SyncConflictsRefusal | Promise<RoadmapSyncConflictsResponse | SyncConflictsRefusal> {
  if (LOT_OFFLINE_UPSTREAM && body.lot_offline_protocol === 1) return handleRoadmapSyncLotConflicts(body);
  if (LOT_OFFLINE_REPLICA && body.lot_offline_protocol === 1) return replicaLotConflicts(body);
  const refused = requireReplica("/roadmap/sync/conflicts");
  if (refused) return refused;
  const projectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!projectKey) return { error: "project_key is required", status: 400 };
  const rows = db
    .query("SELECT * FROM roadmap_items WHERE project_key = ? AND sync_state = 'conflict' ORDER BY updated_at DESC")
    .all(projectKey) as RoadmapRow[];
  const items: RoadmapSyncConflict[] = [];
  for (const row of rows) {
    const remote = parseSyncRemote(row.id, row.sync_remote);
    if (!remote) continue;
    // Read by this replica's own clients, which are handed no named lot's rank.
    const { lot_rank: _, ...local } = rowToSyncRow(row);
    items.push({
      local,
      remote: maskNamedLotRank(remote),
      base: readSyncBase(row.id, row.sync_base),
    });
  }
  return { items };
}

/** A count read back from a stored blob: a non-negative integer or nothing (NaN and 1.5 alike are nothing). */
function storedInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function storedText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function storedNullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The upstream row stored at conflict time, rebuilt field by field. The blob
 * was written by this broker, but it is READ BACK from a column and handed to
 * the operator's dialog, so it is picked rather than cast: a cast would carry
 * whatever the stored object happens to hold -- a column added to the pull
 * projection tomorrow, a credential a future writer forgets to strip -- into a
 * response whose whole contract is that it carries neither. The three fields
 * the resolution depends on (`id`, `content_rev` as the new merge base, and the
 * content itself) are validated; the rest is picked with a safe default.
 */
function parseSyncRemote(id: string, raw: string | null): RoadmapSyncRow | null {
  if (!raw) {
    log.error(`roadmap sync: card ${id} is flagged conflict with no stored upstream row`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    log.error(`roadmap sync: card ${id} has an unreadable stored upstream row`, e);
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    log.error(`roadmap sync: card ${id} has a stored upstream row that is not an object`);
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const contentRev = storedInteger(record.content_rev);
  if (typeof record.id !== "string" || contentRev === null) {
    log.error(`roadmap sync: card ${id} has a stored upstream row without id/content_rev`);
    return null;
  }
  const content = parseSyncContent(raw);
  if (!content) {
    log.error(`roadmap sync: card ${id} has a stored upstream row missing content fields`);
    return null;
  }
  return {
    id: record.id,
    project_key: storedText(record.project_key),
    kind: content.kind,
    title: content.title,
    description: content.description,
    rationale: content.rationale,
    context: content.context,
    priority: content.priority,
    value: content.value,
    effort: content.effort,
    status: content.status,
    triage: content.triage,
    tags: content.tags,
    depends_on: content.depends_on,
    created_by: storedText(record.created_by),
    updated_by: storedText(record.updated_by),
    created_at: storedText(record.created_at),
    updated_at: storedText(record.updated_at),
    content_updated_at: readContentDate(record.content_updated_at),
    deleted_at: content.deleted_at,
    queue: storedInteger(record.queue),
    lot_id: storedNullableText(record.lot_id),
    directive: content.directive,
    target_peer_ids: content.target_peer_ids,
    locked: record.locked === true,
    locked_by: storedNullableText(record.locked_by),
    locked_at: storedNullableText(record.locked_at),
    locked_group: storedNullableText(record.locked_group),
    inactive: content.inactive,
    lock_parked_at: storedNullableText(record.lock_parked_at),
    lock_parked_by: storedNullableText(record.lock_parked_by),
    sync_state: readSyncState(storedNullableText(record.sync_state)),
    lock_scope: readLockScope(storedNullableText(record.lock_scope)),
    lock_contested_by: cleanList(record.lock_contested_by) ?? [],
    rev: storedInteger(record.rev) ?? 0,
    content_rev: contentRev,
  };
}

/**
 * The stored common ancestor. A null column is the ordinary "this card was
 * never synced" case; a column that is present but unreadable is not, and is
 * traced -- the merge would otherwise silently treat every field as locally
 * changed, which looks exactly like a successful merge.
 */
function readSyncBase(id: string, raw: string | null): RoadmapSyncContent | null {
  const parsed = parseSyncContent(raw);
  if (raw !== null && parsed === null) {
    log.warn(`roadmap sync: card ${id} has an unreadable merge base, merging as if it had none`);
  }
  return parsed;
}

function handleRoadmapSyncResolve(
  body: RoadmapSyncResolveRequest
): RoadmapSyncResolveResponse | LotResolutionResult {
  // Same author proof as /roadmap/upsert -- this is a Deck write, and 'deck'
  // names the operator -- resolved BEFORE the mode check so an unprovable
  // author is refused identically on every deployment.
  const author = resolveRoadmapAuthor(body, "/roadmap/sync/resolve");
  if ("error" in author) return author;
  if ((LOT_OFFLINE_UPSTREAM || LOT_OFFLINE_REPLICA) && (body as { target?: unknown }).target === "lot_conflict") {
    return handleRoadmapSyncLotResolve(body as unknown as RoadmapSyncLotResolveRequest, author);
  }
  const refused = requireReplica("/roadmap/sync/resolve");
  if (refused) return refused;
  if (typeof body.id !== "string" || !body.id) return { error: "id is required", status: 400 };
  if (body.choice !== "remote" && body.choice !== "local" && body.choice !== "merge_reopen") {
    return { error: "choice must be 'remote', 'local' or 'merge_reopen'", status: 400 };
  }
  const row = getRoadmapRow(body.id);
  if (!row) return { error: "unknown roadmap item", status: 404 };
  if (readSyncState(row.sync_state) !== "conflict") {
    return { error: "item is not in conflict", status: 409 };
  }
  // A stored upstream row may carry another broker's card until a whole reading of the bound one.
  if (LOT_OFFLINE_REPLICA && syncMetaGet("lot_foreign_rows") === "1") {
    const error = "the upstream rows stored here may come from another broker, resolve once the bound upstream is read again";
    log.warn(`/roadmap/sync/resolve: card ${row.id} not resolved, ${error}`);
    return { error, status: 409, code: "lot_upstream_foreign" };
  }
  const remote = parseSyncRemote(row.id, row.sync_remote);
  if (!remote) return { error: "the stored upstream row is unreadable, cannot resolve", status: 409 };
  const remoteContent = pickSyncContent(remote);
  const localContent = pickSyncContent(rowToRoadmapItem(row));
  const base = readSyncBase(row.id, row.sync_base);

  const applied =
    body.choice === "remote"
      ? remoteContent
      : body.choice === "merge_reopen"
        ? mergeReopen(base, localContent, remoteContent)
        : null;
  // 'local' keeps the local content and stays dirty, so it is pushed on the
  // next pass; 'remote' adopts the upstream content and is clean; a merge is a
  // local content of its own, hence dirty like 'local'.
  const dirty = body.choice !== "remote";

  const writeRefusal = withApplying((): string | null => {
    if (applied !== null && !contentEquals(applied, localContent)) {
      const resolvedAt = new Date().toISOString();
      // A merge equal to the upstream side keeps that side's date; one that is
      // neither side is new content and is dated now.
      const refused = writeSyncContent(
        row.id,
        applied,
        contentEquals(applied, remoteContent) ? remote.content_updated_at : resolvedAt,
        author.by,
        resolvedAt
      );
      if (refused) return refused;
    }
    clearSyncConflict(row.id, remote, dirty);
    // The operator decided over the lot as this replica holds it now: the card goes over that base, or none.
    if (!dirty) db.run("DELETE FROM roadmap_card_lot_bases WHERE card_id = ?", [row.id]);
    else {
      db.run(
        `UPDATE roadmap_card_lot_bases SET base = (SELECT s.base FROM roadmap_lot_sync_state s
           WHERE s.project_key = roadmap_card_lot_bases.project_key AND s.lot_id = roadmap_card_lot_bases.lot_id)
         WHERE card_id = ?`,
        [row.id]
      );
    }
    // A pending card kept its named lot, and a clean one is served again only to a pull that starts over.
    const upstreamLot = remote.lot_id === undefined ? row.lot_id : storedNullableText(remote.lot_id);
    if (LOT_OFFLINE_REPLICA && !dirty && namedLotOf(row.lot_id) !== namedLotOf(upstreamLot)) {
      restartUpstreamPull(`card ${row.id} resolved 'remote' out of its upstream lot`);
    }
    return null;
  });
  if (writeRefusal) {
    return { error: `the stored upstream row cannot be applied, cannot resolve: ${writeRefusal}`, status: 409 };
  }
  log.info(`roadmap sync: conflict on card ${row.id} resolved '${body.choice}' by '${author.by}'`);
  return { item: getRoadmapItem(row.id)! };
}

/**
 * Ends a conflict: the base becomes the upstream row, and `dirty` says whether
 * the local content still has to be pushed. Opens no transaction of its own:
 * both callers already run inside withApplying, and a nested one would reset
 * the applying flag before the outer pass is done.
 */
function clearSyncConflict(id: string, remote: RoadmapSyncRow, dirty: boolean): void {
  db.run(
    `UPDATE roadmap_items SET
       sync_base_rev = ?, sync_base = ?, sync_dirty = ?, sync_state = 'clean', sync_remote = NULL
     WHERE id = ?`,
    [remote.content_rev, JSON.stringify(pickSyncContent(remote)), dirty ? 1 : 0, id]
  );
}

/** A replicated title comes from another broker, typed only by its JSON. */
function syncTitleRefusal(title: unknown): string | null {
  return typeof title === "string" ? roadmapTitleRefusal(title.trim()) : "title is not a string";
}

/**
 * The one statement that writes replicated content onto a local card, for the
 * pull and for a resolve alike. Returns the refusal instead of writing a title
 * the direct doors would refuse; null once written.
 */
function writeSyncContent(
  id: string,
  content: RoadmapSyncContent,
  contentUpdatedAt: string | null,
  updatedBy: string,
  updatedAt: string
): string | null {
  const titleRefusal = syncTitleRefusal(content.title);
  if (titleRefusal) return titleRefusal;
  db.run(
    `UPDATE roadmap_items SET
       kind = ?, title = ?, description = ?, rationale = ?, context = ?, priority = ?,
       value = ?, effort = ?, status = ?, triage = ?, tags = ?, depends_on = ?, deleted_at = ?,
       directive = ?, target_peer_ids = ?, inactive = ?,
       content_updated_at = ?,
       updated_by = ?, updated_at = ?
     WHERE id = ?`,
    [
      content.kind, content.title, content.description, content.rationale, content.context,
      content.priority, content.value, content.effort, content.status, content.triage,
      JSON.stringify(content.tags), JSON.stringify(content.depends_on), content.deleted_at,
      content.directive, JSON.stringify(content.target_peer_ids), content.inactive ? 1 : 0,
      contentUpdatedAt, updatedBy, updatedAt, id,
    ]
  );
  const projectKey = getRoadmapRow(id)?.project_key;
  if (BROKER_MODE === "replica" && isTerminalStatus(content.status) && projectKey !== undefined) {
    unnameTerminalCard(projectKey, id);
  }
  return null;
}

// --- Roadmap replication: the pass a replica runs against its upstream (§8) ---

type SyncOnlineState = "unknown" | "online" | "offline";

let syncOnlineState: SyncOnlineState = "unknown";
let syncStateSince = new Date().toISOString();
let syncLastError: string | null = null;
let syncLastSyncAt: string | null = null;
/** Published offline_reason of the pass currently in the 'offline' state; see RoadmapSyncOfflineError. */
let syncOfflineReason: RoadmapSyncOfflineReason | null = null;

/**
 * What a status read is answered with, replaced as ONE object at the very end
 * of a pass. The counts move while the pass runs and the online state is
 * decided only once it ends, so a poll landing in between would otherwise mix
 * this pass's refusals with the previous pass's verdict -- a state that never
 * existed, and the kind an operator (and a test) reads as a contradiction.
 * The DB-backed counts of the status route are not here: they are the
 * database's own truth, consistent whenever they are read.
 */
interface SyncPublishedState {
  online: boolean;
  since: string;
  offline_reason: RoadmapSyncOfflineReason | null;
  last_error: string | null;
  last_sync_at: string | null;
  refused: number;
  refused_locks: number;
  queue_replaced: number;
  queue_refusals: RoadmapQueueOutboxRefusal[];
  queue_last_failure: string | null;
  federation: FederationStatus;
}
let syncPublished: SyncPublishedState = {
  online: false,
  since: syncStateSince,
  offline_reason: null,
  last_error: null,
  last_sync_at: null,
  refused: 0,
  refused_locks: 0,
  queue_replaced: 0,
  queue_refusals: [],
  queue_last_failure: null,
  federation: { active: true, relayed: 0, remote: 0, queued: 0, refused_groups: 0, last_error: null },
};
/**
 * Broker-lifetime tally of the local queue positions the upstream order has
 * overwritten: it fires whenever a pulled row carries a rank that differs
 * from the local one, whatever the reason the local rank never made it
 * upstream first (an unpushed offline reorder, or a push refused because the
 * card's content had moved). Monotonic and never reset while the process
 * lives, so a poller that remembers the last value it read can tell "an
 * offline reorder was just lost" from "one was lost an hour ago"; a per-pass
 * count would read as zero again on the very next tick.
 */
let syncQueueReplacedTotal = 0;
let syncInFlight = false;
let syncFailures = 0;
let syncBackoffMs = SYNC_TICK_MS;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Every replication write runs inside this: the `applying` flag tells the
 * content trigger not to mark the card dirty (the change came FROM the
 * upstream, it is not a local edit) and the lock triggers not to read a
 * mirrored lock as a local claim. Set and cleared inside one transaction with
 * a finally, so a throw can never leave the flag stuck -- and the rollback
 * would clear it a second time anyway.
 */
function withApplying<T>(fn: () => T): T {
  const tx = db.transaction(() => {
    syncMetaSet("applying", "1");
    try {
      return fn();
    } finally {
      syncMetaSet("applying", "0");
    }
  });
  return tx() as T;
}

/** The replica's own identity upstream: persisted, so a restart keeps its relays. */
function ensureReplicaId(): string {
  const stored = syncMetaGet("replica_id");
  if (stored && REPLICA_ID_REGEX.test(stored)) return stored;
  const minted = randomUUID();
  syncMetaSet("replica_id", minted);
  log.info(`roadmap sync: this replica is ${minted}`);
  return minted;
}

function upstreamErrorText(body: unknown): string {
  if (body && typeof body === "object" && "error" in body) {
    return String((body as { error: unknown }).error);
  }
  return "no error field";
}

let syncServeReplicasHinted = false;
/**
 * Said once per process, and only for the refusal a retry can never settle: an
 * upstream that answers 403 naming `serve_replicas` is configured, reachable
 * and authenticating this replica -- it simply does not play the upstream part.
 * The pass still treats it as an unreachable upstream (the pull throws, the
 * online hysteresis flips exactly as it does on a network cut), so without this
 * line the operator would read "working offline" against a broker that answers
 * every one of his own requests.
 */
function hintIfNotAnUpstream(status: number, body: unknown): void {
  if (status !== 403 || syncServeReplicasHinted) return;
  if (!upstreamErrorText(body).includes("serve_replicas")) return;
  syncServeReplicasHinted = true;
  log.error(
    `roadmap sync: upstream is not configured to serve replicas: set serve_replicas: true on ${UPSTREAM_URL}`
  );
}

/**
 * Carries the discriminant a caller would otherwise reparse out of the
 * message (card 7974fb83) ON THE EXCEPTION ITSELF, not a module variable: a
 * pass that never classifies (a genuine transport failure) throws a plain
 * Error, and runSyncPass's catch falls back to 'transport' for anything that
 * is not this class -- there is no leftover state a later, differently-caused
 * failure could misread, because none is kept between passes.
 */
class RoadmapSyncOfflineError extends Error {
  constructor(message: string, readonly offlineReason: RoadmapSyncOfflineReason) {
    super(message);
  }
}

/** 404/403 classify the same way whether or not the upstream's body happens to be JSON. */
function classifyUpstreamStatus(status: number): RoadmapSyncOfflineReason | null {
  if (status === 404) return "stale_upstream";
  if (status === 403) return "refused";
  return null;
}

async function upstreamPost<T>(path: string, body: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // Same Bearer the other clients of this upstream present; absent when the
  // upstream runs unauthenticated.
  if (BROKER_TOKEN) headers.authorization = `Bearer ${BROKER_TOKEN}`;
  const res = await fetch(`${UPSTREAM_URL}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SYNC_HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!text) return { status: res.status, body: null as T };
  let parsed: T;
  try {
    parsed = JSON.parse(text) as T;
  } catch (e) {
    // A reverse proxy mid-restart answers HTML on the very same statuses a
    // real upstream answers JSON on: classified the same way, or a stale
    // upstream / a refused replica would show as a plain network outage.
    const message = `${path} answered ${res.status} with a body that is not JSON: ${e instanceof Error ? e.message : String(e)}`;
    const reason = classifyUpstreamStatus(res.status);
    if (reason) throw new RoadmapSyncOfflineError(message, reason);
    throw new Error(message);
  }
  hintIfNotAnUpstream(res.status, parsed);
  return { status: res.status, body: parsed };
}

/**
 * The mirror of `relayedAuthor`, read from the other end: a `via:<replica8>:`
 * prefix naming THIS replica was added upstream to an author that was ours to
 * begin with, so it is peeled off before the row lands -- the operator's own
 * writes must read 'deck' on the machine that made them. A prefix naming
 * another replica is kept: there it is the provenance it was written for.
 */
function localAuthor(name: string): string {
  if (REPLICA_ID === "") return name;
  const prefix = `via:${REPLICA_ID.slice(0, RELAY_ID_CHARS)}:`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * The contesting holders worth mirroring HERE. The upstream annotates a card
 * with every replica whose claim it refused, and this replica's own agents are
 * in that list precisely when they are the ones contesting -- a state the local
 * row already carries as `lock_scope = 'contested'`. Echoing our own entry back
 * would tell an agent that its own claim is somebody else's, so only the
 * entries naming another replica land.
 */
function foreignContested(contested: readonly string[] | undefined): string[] {
  if (!Array.isArray(contested)) return [];
  const ownSuffix = `@${REPLICA_ID}`;
  return contested.filter((entry) => !entry.endsWith(ownSuffix));
}

/** Adopts the upstream's revision numbers without touching content: the pulled change is the stale-lock sweep and nothing else. */
function keepLocalAgainstSweep(remote: RoadmapSyncRow): void {
  db.run(`UPDATE roadmap_items SET sync_base_rev = ?, sync_base = ? WHERE id = ?`, [
    remote.content_rev,
    JSON.stringify(pickSyncContent(remote)),
    remote.id,
  ]);
  log.info(
    `roadmap sync: card ${remote.id} kept local, the upstream change came from the lock sweep`
  );
}

/**
 * The queue each acknowledged push sent, for the cards whose rank moved here
 * while that push was in flight. Keyed by card id alone: ids are unique across
 * projects, and a replica talks to one upstream for the life of its process.
 * Held in memory only: after a restart the echo overwrites the rank like any
 * pulled row.
 */
const pushedQueueEcho = new Map<string, number | null>();

/** The rank the upstream holds for a card: `queue` in the default lot, `lot_rank` in a named one. */
function upstreamRank(row: RoadmapSyncRow): number | null {
  return isNamedRoadmapLot(row.lot_id) ? row.lot_rank ?? null : row.queue;
}

/**
 * Why the first row with a missing or unreadable lot field refuses the whole
 * answer it came in, or null: read as null, it would move a card out of its lot
 * or drop its rank for good. An upstream that announces the lot protocol writes
 * `lot_rank` on every named-lot card, null included; without that announcement
 * an absent field passes.
 */
function lotFieldsRefusal(rows: readonly RoadmapSyncRow[], lotsAnnounced: boolean): string | null {
  for (const row of rows) {
    const lot: unknown = row.lot_id ?? null;
    const rank: unknown = row.lot_rank ?? null;
    const fault =
      lot !== null && (typeof lot !== "string" || !ROADMAP_ID_REGEX.test(lot))
        ? "unreadable lot_id"
        : rank !== null && !isValidQueueRank(rank)
          ? "unreadable lot_rank"
          : lotsAnnounced && isNamedRoadmapLot(row.lot_id) && !("lot_rank" in row)
            ? "missing lot_rank"
            : null;
    if (fault !== null) {
      return `${fault} for card ${JSON.stringify(row.id).slice(0, 100)}, nothing of this answer is applied`;
    }
  }
  return null;
}

/**
 * Applies one pulled row. Returns true when a local queue position was
 * replaced, so the pass can report how much local ordering the upstream order
 * overwrote (losing a local order must not be silent). The echo of an
 * acknowledged push is the one pulled row that keeps a rank moved since that
 * push was sent. With `takesPlaces` false the row brings content alone: a held
 * card keeps its lot, rank and lock, a new one arrives outside any lot and
 * unlocked.
 */
function applyPulledRow(remote: RoadmapSyncRow, takesPlaces: boolean): boolean {
  // Checked before every branch: the conflict branch parks the row in
  // sync_remote, which a later resolve would write back as the card.
  const titleRefusal = syncTitleRefusal(remote.title);
  if (titleRefusal) {
    log.warn(`roadmap sync: pulled card ${remote.id} skipped, ${titleRefusal}`);
    return false;
  }
  const local = getRoadmapRow(remote.id);
  const content = pickSyncContent(remote);
  const contentJson = JSON.stringify(content);
  const remoteContentDate = readContentDate(remote.content_updated_at);
  const createdBy = localAuthor(remote.created_by);
  const updatedBy = localAuthor(remote.updated_by);
  // Written on every branch that touches the lock columns, and never on its
  // own: it rides the statements that already write `queue`, so mirroring it
  // costs no extra row version.
  const contestedJson = JSON.stringify(takesPlaces ? foreignContested(remote.lock_contested_by) : []);
  // Absent from an upstream that predates lots, which then says nothing about them.
  const remoteLot = remote.lot_id === undefined ? local?.lot_id ?? null : storedNullableText(remote.lot_id);
  if (!local) {
    // Only this INSERT stores the upstream's project_key; skipping the card
    // lets its page neighbours apply and the cursor advance past it.
    const caseRefusal =
      typeof remote.project_key === "string"
        ? projectKeyCaseRefusal(remote.project_key)
        : "project_key is not a string";
    if (caseRefusal) {
      log.warn(`roadmap sync: pulled card ${remote.id} skipped, ${caseRefusal}`);
      return false;
    }
    const lockedRemotely = takesPlaces && remote.locked && remote.locked_by !== null;
    const insertFrozen =
      takesPlaces && queueFreeze.get(remote.project_key)?.lots.has(remoteLot ?? DEFAULT_ROADMAP_LOT_ID) === true;
    if (insertFrozen) withholdPulledPlace(remote.project_key, remote, remoteLot);
    const insertRank = !takesPlaces || insertFrozen ? null : upstreamRank(remote);
    const place = takesPlaces
      ? guardedPlace(
          remote.project_key,
          null,
          { lot_id: lotForRank(remoteLot, insertRank), queue: insertRank },
          content.kind,
          false
        )
      : OUTSIDE_LOTS;
    db.run(
      `INSERT INTO roadmap_items
         (id, project_key, kind, title, description, rationale, context, priority, value,
          effort, status, triage, tags, depends_on, created_by, updated_by, created_at, updated_at,
          deleted_at, queue, lot_id, directive, target_peer_ids, inactive,
          locked, locked_by, locked_group, locked_at, lock_scope, lock_contested_by,
          sync_base_rev, sync_base, sync_dirty, sync_state, content_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?, ?, ?, ?, 0, 'clean', ?)`,
      [
        remote.id, remote.project_key, content.kind, content.title, content.description,
        content.rationale, content.context, content.priority, content.value, content.effort,
        content.status, content.triage, JSON.stringify(content.tags), JSON.stringify(content.depends_on),
        createdBy, updatedBy, remote.created_at, remote.updated_at,
        content.deleted_at, place.queue, place.lot_id, content.directive,
        JSON.stringify(content.target_peer_ids), content.inactive ? 1 : 0,
        lockedRemotely ? 1 : 0, lockedRemotely ? remote.locked_by : null,
        lockedRemotely ? remote.locked_group : null, lockedRemotely ? remote.locked_at : null,
        lockedRemotely ? "remote" : null, contestedJson,
        remote.content_rev, contentJson, remoteContentDate,
      ]
    );
    return false;
  }

  const remoteRank = upstreamRank(remote);
  const queueReplaced = local.queue !== null && local.queue !== remoteRank;
  const syncBaseContent = local.sync_base === null ? null : parseSyncContent(local.sync_base);
  const dirty =
    local.sync_dirty === 1 &&
    (syncBaseContent === null || !contentEquals(pickSyncContent(rowToRoadmapItem(local)), syncBaseContent));
  const echoedQueue = pushedQueueEcho.get(remote.id);
  pushedQueueEcho.delete(remote.id);
  const queuePending =
    echoedQueue !== undefined && echoedQueue === remoteRank && local.sync_base_rev === remote.content_rev;
  const freeze = queueFreeze.get(local.project_key);
  // An upstream that predates lots ranks this card in its single queue.
  const foreignRank = remote.lot_id === undefined && isNamedRoadmapLot(local.lot_id);
  if (takesPlaces && foreignRank && remote.queue !== local.queue) warnForeignRank(remote.id);
  const setAside =
    takesPlaces && freeze !== undefined && !foreignRank && withholdPulledPlace(local.project_key, remote, remoteLot);
  // A card a pending mutation moves between lots keeps the place it was given here.
  const movedHere = freeze?.moved.has(remote.id) === true;
  // The ranks of a lot with a pending mutation are not written by the pull. A
  // card that changed lot upstream holds no rank of that lot's queue to keep.
  const keepsLocalRank =
    freeze?.lots.has(remoteLot ?? DEFAULT_ROADMAP_LOT_ID) === true ||
    (queuePending && !isNamedRoadmapLot(remoteLot));
  const sameQueue = (local.lot_id ?? DEFAULT_ROADMAP_LOT_ID) === (remoteLot ?? DEFAULT_ROADMAP_LOT_ID);
  const pulledQueue =
    foreignRank || movedHere ? local.queue : !keepsLocalRank ? remoteRank : sameQueue ? local.queue : null;
  const pulledLot = movedHere ? local.lot_id : lotForRank(remoteLot, pulledQueue);
  // Hoisted: the clean branch below needs it too. heldLocally is a SCOPE
  // predicate (locked/lock_scope on this row), never a liveness check: a
  // dead holder's lock is released only by this replica's OWN stale-lock
  // sweep against its own peers table, on that sweep's own schedule -- a
  // pulled row is never the release path for it.
  const localScope = readLockScope(local.lock_scope);
  // A release waiting for the upstream is held here with the lock already cleared.
  const heldLocally =
    localScope === "release_pending" ||
    (local.locked === 1 && (localScope === "local" || localScope === "global" || localScope === "contested"));
  const runningHere = local.lot_id !== null && runningHereLots.has(lotRefKey(local.project_key, local.lot_id));
  if (readSyncState(local.sync_state) === "conflict") {
    // Already waiting on the operator: keep the arbitration material current.
    db.run("UPDATE roadmap_items SET sync_remote = ? WHERE id = ?", [
      JSON.stringify(remote),
      remote.id,
    ]);
    if (isTerminalStatus(content.status)) unnameTerminalCard(local.project_key, remote.id);
  } else if (runningHere) {
    // A done applied here would settle the execution's send by trigger; the pull that follows the close applies it.
  } else if (
    // A lock replicated without a hitch leaves this row CLEAN, so without
    // this branch the sweep protection below is unreachable for it: the
    // upstream's stale-lock sweep would overwrite status in silence while
    // `locked` stays 1 (card 8d74c669). Gated on heldLocally, a SCOPE test: a
    // lock abandoned here still reads as held until this replica's own sweep
    // clears it, so the sweep's status change is deferred, never applied
    // behind the lock.
    !dirty &&
    heldLocally &&
    remote.updated_by === SWEEP_AUTHOR &&
    isSweepOnlyStatusChange(pickSyncContent(rowToRoadmapItem(local)), content)
  ) {
    keepLocalAgainstSweep(remote);
  } else if (!dirty) {
    const writeRefusal = writeSyncContent(
      remote.id,
      content,
      adoptedContentDate(
        remoteContentDate,
        contentEquals(pickSyncContent(rowToRoadmapItem(local)), content),
        local.content_updated_at
      ),
      updatedBy,
      remote.updated_at
    );
    if (writeRefusal) {
      log.warn(`roadmap sync: pulled card ${remote.id} skipped, ${writeRefusal}`);
      return false;
    }
    db.run(
      `UPDATE roadmap_items SET sync_base_rev = ?, sync_base = ?, sync_dirty = ?,
         sync_state = 'clean', sync_remote = NULL WHERE id = ?`,
      [remote.content_rev, contentJson, queuePending ? 1 : 0, remote.id]
    );
  } else if (local.sync_base_rev !== null && local.sync_base_rev === remote.content_rev) {
    // Dirty here, untouched there: the local edit stands and will be pushed.
  } else if (
    // The RAW pulled name, never the localised one: only THIS upstream's own
    // sweep carries it bare, a relayed one arrives prefixed with the replica
    // whose sweep it was.
    remote.updated_by === SWEEP_AUTHOR &&
    isSweepOnlyStatusChange(parseSyncContent(local.sync_base), content)
  ) {
    // The stale-lock sweep reclaiming a card this replica is still working on,
    // and nothing else: resolved as 'local' with no operator arbitration. The
    // content check is what makes that safe -- the sweep's name alone would
    // also cover a human edit it happens to have written after.
    keepLocalAgainstSweep(remote);
  } else {
    db.run("UPDATE roadmap_items SET sync_state = 'conflict', sync_remote = ? WHERE id = ?", [
      JSON.stringify(remote),
      remote.id,
    ]);
    log.info(`roadmap sync: card ${remote.id} diverged from the upstream, operator arbitration needed`);
    if (isTerminalStatus(content.status)) unnameTerminalCard(local.project_key, remote.id);
  }

  if (!takesPlaces || runningHere) return false;

  const pending = dirty || readSyncState(local.sync_state) === "conflict";
  const pulled: CardPlace = { lot_id: pulledLot, queue: pulledQueue };
  const place = guardedPlace(local.project_key, local, pulled, pending ? local.kind : content.kind, pending);
  const keptHere = place !== pulled && place.queue === local.queue;

  // Queue and locks travel outside the content protocol and are applied on
  // every branch, conflict included.
  if (heldLocally) {
    // A card held HERE still shows who else wants it upstream: the local holder
    // is the one who most needs to know the lock is disputed across machines.
    db.run("UPDATE roadmap_items SET queue = ?, lot_id = ?, lock_contested_by = ? WHERE id = ?", [
      place.queue,
      place.lot_id,
      contestedJson,
      remote.id,
    ]);
  } else if (remote.locked && remote.locked_by !== null) {
    db.run(
      `UPDATE roadmap_items SET queue = ?, lot_id = ?, locked = 1, locked_by = ?, locked_group = ?,
         locked_by_token = NULL, locked_at = ?, lock_scope = 'remote',
         lock_contested_by = ? WHERE id = ?`,
      [place.queue, place.lot_id, remote.locked_by, remote.locked_group, remote.locked_at, contestedJson, remote.id]
    );
  } else if (localScope === "remote") {
    db.run(
      `UPDATE roadmap_items SET queue = ?, lot_id = ?, ${CLEAR_LOCK_SET}, lock_scope = NULL,
         lock_contested_by = ? WHERE id = ?`,
      [place.queue, place.lot_id, contestedJson, remote.id]
    );
  } else {
    db.run("UPDATE roadmap_items SET queue = ?, lot_id = ?, lock_contested_by = ? WHERE id = ?", [
      place.queue,
      place.lot_id,
      contestedJson,
      remote.id,
    ]);
  }
  return queueReplaced && !queuePending && !setAside && !movedHere && !foreignRank && !keptHere;
}

// --- What a replica with offline lots keeps of the places the upstream gives cards ---

interface CardPlace {
  lot_id: string | null;
  queue: number | null;
}

const OUTSIDE_LOTS: CardPlace = { lot_id: null, queue: null };

const namedLotOf = (lotId: string | null): string | null => (isNamedRoadmapLot(lotId) ? lotId : null);

const lotRefKey = (projectKey: string, lotId: string): string => JSON.stringify([projectKey, lotId]);

/**
 * The lots the pull leaves as they stand here: a pending proposal or a conflict
 * holds them. Empty with offline lots off.
 */
let heldLots: ReadonlySet<string> = new Set();

/** The held lots an execution of this broker has not closed: the pull writes nothing of their cards. */
let runningHereLots: ReadonlySet<string> = new Set();

function loadHeldLots(): void {
  const keys = (statement: string): Set<string> =>
    new Set(
      LOT_OFFLINE_REPLICA
        ? (db.query(statement).all() as { project_key: string; lot_id: string }[]).map((row) =>
            lotRefKey(row.project_key, row.lot_id)
          )
        : []
    );
  runningHereLots = keys("SELECT project_key, lot_id FROM roadmap_lot_executions WHERE state <> 'closed'");
  heldLots = new Set([
    ...keys(
      "SELECT project_key, lot_id FROM roadmap_lot_sync_state WHERE local_state IS NOT NULL OR conflict_id IS NOT NULL"
    ),
    ...runningHereLots,
  ]);
}

/**
 * The place a pulled card takes, `pulled` being where the pull would put it with
 * offline lots off. `here` is null for a card not held yet, `kind` is the one
 * the row is left with, `pending` says its content waits to be pushed or
 * arbitrated. A card of a held lot stays, none enters one, a pending card keeps
 * its named lot, and a directive is in a named lot only where this database and
 * the upstream both had it. A card refused a lot is put outside every lot:
 * keeping its former one would leave that lot apart from the upstream.
 */
function guardedPlace(
  projectKey: string,
  here: RoadmapRow | null,
  pulled: CardPlace,
  kind: string,
  pending: boolean
): CardPlace {
  if (!LOT_OFFLINE_REPLICA) return pulled;
  const held = (lotId: string | null): boolean => lotId !== null && heldLots.has(lotRefKey(projectKey, lotId));
  let place = pulled;
  if (here && (held(here.lot_id) || (pending && namedLotOf(here.lot_id) !== namedLotOf(pulled.lot_id)))) {
    place = { lot_id: here.lot_id, queue: here.queue };
  } else if (held(pulled.lot_id)) {
    place = OUTSIDE_LOTS;
  }
  const named = namedLotOf(place.lot_id);
  const alreadyThere = here?.kind === "directive" && here.lot_id === named && pulled.lot_id === named;
  return kind === "directive" && named !== null && !alreadyThere ? OUTSIDE_LOTS : place;
}

/** Records where the upstream holds a pulled card, whatever this database does with the row. */
function storeUpstreamPlace(remote: RoadmapSyncRow): void {
  // A row without lot_id says nothing about lots.
  if (remote.lot_id === undefined || typeof remote.id !== "string") return;
  if (typeof remote.project_key !== "string" || projectKeyCaseRefusal(remote.project_key)) return;
  // A card is in one place: a row under another project is a former one.
  db.run("DELETE FROM roadmap_lot_upstream_places WHERE card_id = ?", [remote.id]);
  const lotId = storedNullableText(remote.lot_id);
  if (!isNamedRoadmapLot(lotId)) return;
  db.run(
    "INSERT INTO roadmap_lot_upstream_places (card_id, project_key, lot_id, wave_rank) VALUES (?, ?, ?, ?)",
    [remote.id, remote.project_key, lotId, isTerminalStatus(remote.status) ? null : upstreamRank(remote)]
  );
}

/** Rows grouped by the lot they name. */
function byLotRef<T extends { project_key: string; lot_id: string }>(rows: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = lotRefKey(row.project_key, row.lot_id);
    const held = grouped.get(key);
    if (held) held.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

/**
 * Takes the lots of a complete reading into their state rows: the base of a
 * clean lot, the upstream state set aside of a held one. Their content comes
 * from the lots listed, the upstream card places and the start facts. A lot
 * already taken in at this revision is left as it is.
 */
function adoptUpstreamLotStates(states: readonly RoadmapLotUpstreamRev[], lots: ReadonlyMap<string, RoadmapLot>): void {
  const taken = new Map(
    (
      db.query("SELECT project_key, lot_id, upstream_rev FROM roadmap_lot_sync_state").all() as {
        project_key: string;
        lot_id: string;
        upstream_rev: number | null;
      }[]
    ).map((row) => [lotRefKey(row.project_key, row.lot_id), row.upstream_rev])
  );
  const moved = states.filter((state) => {
    const key = lotRefKey(state.project_key, state.lot_id);
    return lots.has(key) && taken.get(key) !== state.upstream_rev;
  });
  for (let from = 0; from < moved.length; from += LOT_STATE_PAGE) {
    adoptLotStateBatch(moved.slice(from, from + LOT_STATE_PAGE), lots);
  }
}

// CROSS JOIN keeps the asked lots outermost, so that each is one index search and no other row is read.
const ASKED_LOT = (alias: string): string =>
  `${alias}.project_key = json_extract(asked.value, '$[0]') AND ${alias}.lot_id = json_extract(asked.value, '$[1]')`;

/** Takes these listed lots into their state rows, reading the places and facts of these lots alone. */
function adoptLotStateBatch(batch: readonly RoadmapLotUpstreamRev[], lots: ReadonlyMap<string, RoadmapLot>): void {
  const asked = JSON.stringify(batch.map((state) => [state.project_key, state.lot_id]));
  const cards = byLotRef(
    db
      .query(
        `SELECT p.project_key, p.lot_id, p.card_id, p.wave_rank FROM json_each(?1) asked
           CROSS JOIN roadmap_lot_upstream_places p ON ${ASKED_LOT("p")}
          ORDER BY p.card_id`
      )
      .all(asked) as { card_id: string; project_key: string; lot_id: string; wave_rank: number | null }[]
  );
  const executions = byLotRef(
    db
      .query(
        `SELECT DISTINCT f.project_key, f.lot_id, f.execution_ref FROM json_each(?1) asked
           CROSS JOIN roadmap_lot_facts f ON ${ASKED_LOT("f")} AND f.kind = 'start' AND ${sharedLotFact("f")}
          ORDER BY f.execution_ref`
      )
      .all(asked) as { project_key: string; lot_id: string; execution_ref: string }[]
  );
  for (const { project_key, lot_id, upstream_rev } of batch) {
    const key = lotRefKey(project_key, lot_id);
    const lot = lots.get(key)!;
    const members = cards.get(key) ?? [];
    const snapshot: LotSnapshot = {
      name: lot.name,
      color: lot.color,
      closed_at: lot.closed_at,
      created_by: lot.created_by,
      created_at: lot.created_at,
      members: members.map((card) => card.card_id),
      waves: queueToWaves(
        members.flatMap((card) => (card.wave_rank === null ? [] : [{ id: card.card_id, queue: card.wave_rank }]))
      ),
      execution_refs: (executions.get(key) ?? []).map((row) => row.execution_ref),
    };
    const next = adoptPull(readLotSyncState(project_key, lot_id), { upstream_rev, snapshot });
    db.run(
      `UPDATE roadmap_lot_sync_state SET upstream_rev = ?, base = ?, remote_state = ?
        WHERE project_key = ? AND lot_id = ?`,
      [
        upstream_rev,
        next.base && JSON.stringify(next.base),
        next.remote && JSON.stringify(next.remote),
        project_key,
        lot_id,
      ]
    );
  }
}

/**
 * Drops each clean lot read from the upstream that it has since purged, cards
 * released first. A lot the reading still lists is not purged, whatever an older
 * tombstone says, and one with an execution here not closed waits for its close.
 */
function dropPurgedUpstreamLots(listed: ReadonlyMap<string, RoadmapLot>): void {
  const purged = db
    .query(
      `SELECT t.project_key, t.lot_id, t.closed_at, t.final_queue_rev FROM roadmap_lot_tombstones t
         JOIN roadmap_lots l ON l.project_key = t.project_key AND l.id = t.lot_id
         JOIN roadmap_lot_sync_state s ON s.project_key = t.project_key AND s.lot_id = t.lot_id
        WHERE s.upstream_rev IS NOT NULL AND s.local_state IS NULL AND s.conflict_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM roadmap_lot_executions e
                           WHERE e.project_key = t.project_key AND e.lot_id = t.lot_id AND e.state <> 'closed')`
    )
    .all() as RoadmapLotTombstone[];
  for (const { project_key, lot_id, closed_at, final_queue_rev } of purged) {
    if (listed.has(lotRefKey(project_key, lot_id))) continue;
    db.run("UPDATE roadmap_items SET lot_id = NULL, queue = NULL WHERE project_key = ? AND lot_id = ?", [
      project_key,
      lot_id,
    ]);
    db.run("DELETE FROM roadmap_lots WHERE project_key = ? AND id = ?", [project_key, lot_id]);
    db.run("DELETE FROM roadmap_lot_sync_state WHERE project_key = ? AND lot_id = ?", [project_key, lot_id]);
    // The delete trigger wrote this database's own figures over the upstream's.
    db.run(
      "UPDATE roadmap_lot_tombstones SET closed_at = ?, final_queue_rev = ? WHERE project_key = ? AND lot_id = ?",
      [closed_at, final_queue_rev, project_key, lot_id]
    );
    log.info(`roadmap sync: lot ${lot_id} of ${project_key} was purged upstream, dropped here`);
  }
}

function warnForeignRank(id: string): void {
  log.warn(`roadmap sync: rank from an upstream without lots ignored for card ${id}, it is in a named lot here`);
}

/** Said once per run of refused pages and re-armed by the next adoption: a pass every few seconds would log all day. */
let queueRevsRefusalLogged = false;

function refuseQueueRevs(why: string): void {
  queueRevsDoubt = why;
  if (queueRevsRefusalLogged) return;
  queueRevsRefusalLogged = true;
  log.warn(`roadmap sync: pull queue_revs refused (${why}), upstream queue revisions left as they were`);
}

/** The revisions a pull page carries: by project and lot from an upstream that takes lots, by project otherwise. */
function announcedQueueRevs(page: RoadmapSyncPullResponse): unknown {
  return page.lot_protocol === 2 ? page.lot_queue_revs : page.queue_revs;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Replaces the stored upstream queue revisions by the ones a FINAL pull page
 * carried: an earlier page would announce a revision whose ranks this replica
 * has not received yet. A lot the upstream does not list has revision 0,
 * which `upstream_queue_revs_adopted` makes distinguishable from "never
 * adopted". Refused whole, not trimmed, on any malformed entry: a partial
 * table would read a missing lot as 0.
 */
function adoptUpstreamQueueRevs(queueRevs: unknown, byLot: boolean): void {
  if (!isJsonObject(queueRevs)) {
    refuseQueueRevs("it is not an object");
    return;
  }
  const adopted: [string, string, number][] = [];
  for (const [projectKey, value] of Object.entries(queueRevs)) {
    const keyCheck = validateProjectKey(projectKey);
    const keyRefusal = keyCheck.ok ? projectKeyCaseRefusal(projectKey) : `project_key is invalid (${keyCheck.reason})`;
    const entry = `entry ${JSON.stringify(projectKey).slice(0, 200)}`;
    const lots = byLot ? value : { [DEFAULT_ROADMAP_LOT_ID]: value };
    if (keyRefusal || !isJsonObject(lots)) {
      refuseQueueRevs(`${entry}: ${keyRefusal ?? "its revisions by lot are not an object"}`);
      return;
    }
    for (const [lotId, rev] of Object.entries(lots)) {
      if (!ROADMAP_ID_REGEX.test(lotId) || typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0) {
        refuseQueueRevs(`${entry}: the revision is not a non-negative integer under a lot id`);
        return;
      }
      adopted.push([projectKey, lotId, rev]);
    }
  }
  db.run("DELETE FROM roadmap_queue_upstream");
  for (const row of adopted) {
    db.run("INSERT INTO roadmap_queue_upstream (project_key, lot_id, rev) VALUES (?, ?, ?)", row);
  }
  syncMetaSet("upstream_queue_revs_adopted", "1");
  queueRevsRefusalLogged = false;
  queueRevStaleProjects.clear();
}

/** One lot of a pull page, rebuilt field by field; null when a field is not what a lot holds. */
function readUpstreamLot(raw: unknown): RoadmapLot | null {
  if (!isJsonObject(raw)) return null;
  const { project_key, id, name, created_by, created_at, closed_at, color } = raw;
  if (typeof project_key !== "string" || !validateProjectKey(project_key).ok || projectKeyCaseRefusal(project_key)) {
    return null;
  }
  if (typeof id !== "string" || !ROADMAP_ID_REGEX.test(id)) return null;
  if (typeof name !== "string" || !name || name.length > ROADMAP_LOT_NAME_MAX) return null;
  if (typeof created_by !== "string" || typeof created_at !== "string") return null;
  if (closed_at !== null && typeof closed_at !== "string") return null;
  if (
    color !== null &&
    (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color >= ROADMAP_LOT_COLOR_COUNT)
  ) {
    return null;
  }
  return { project_key, id, name, created_by, created_at, closed_at, color };
}

/** Said once per run of refused lists, as for the queue revisions. */
let lotsRefusalLogged = false;

function refuseLots(why: string): void {
  if (lotsRefusalLogged) return;
  lotsRefusalLogged = true;
  log.warn(`roadmap sync: pull lots refused (${why}), the lots stored here are left as they were`);
}

/** Lots kept here that the upstream does not list, already named in the log. */
const reportedLocalLots = new Set<string>();

/**
 * Adds or updates the upstream's lots, the upstream winning on a lot both hold,
 * a held one aside. A lot it does not list stays: this database wrote it before
 * being a replica. Refused whole on any malformed entry, else returns the lots
 * listed, by `lotRefKey`.
 */
function adoptUpstreamLots(lots: unknown): ReadonlyMap<string, RoadmapLot> | null {
  if (!Array.isArray(lots)) {
    refuseLots("it is not an array");
    return null;
  }
  const adopted = new Map<string, RoadmapLot>();
  for (const raw of lots) {
    const lot = readUpstreamLot(raw);
    const key = lot && lotRefKey(lot.project_key, lot.id);
    if (!lot || !key || adopted.has(key)) {
      refuseLots(`entry ${JSON.stringify(raw).slice(0, 200)} is ${lot ? "listed twice" : "not a lot"}`);
      return null;
    }
    // With offline lots on, a creator relayed back is named as this database names it, row and base alike.
    adopted.set(key, LOT_OFFLINE_REPLICA ? { ...lot, created_by: localAuthor(lot.created_by) } : lot);
  }
  for (const [key, lot] of adopted) {
    if (LOT_OFFLINE_REPLICA) {
      db.run("INSERT OR IGNORE INTO roadmap_lot_sync_state (project_key, lot_id) VALUES (?, ?)", [
        lot.project_key,
        lot.id,
      ]);
    }
    if (heldLots.has(key)) continue;
    db.run(
      `INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_key, id) DO UPDATE SET name = excluded.name, created_by = excluded.created_by,
           created_at = excluded.created_at, closed_at = excluded.closed_at, color = excluded.color`,
      [lot.project_key, lot.id, lot.name, lot.created_by, lot.created_at, lot.closed_at, lot.color]
    );
  }
  const held = db.query("SELECT project_key, id FROM roadmap_lots").all() as Pick<RoadmapLot, "project_key" | "id">[];
  for (const { project_key, id } of held) {
    const key = JSON.stringify([project_key, id]);
    if (adopted.has(key) || reportedLocalLots.has(key)) continue;
    reportedLocalLots.add(key);
    log.warn(`roadmap sync: lot ${id} of ${project_key} is not listed by the upstream, it is kept here`);
  }
  lotsRefusalLogged = false;
  return adopted;
}

/** Final pull pages that announced the lot protocol since this broker started. */
let lotAnnouncements = 0;

/**
 * What a final pull page says about the upstream beside its rows. Run in the
 * transaction that moves the cursor. Returns the lots it adopted from the page,
 * null when it adopted none.
 */
function adoptUpstreamAnnouncement(page: RoadmapSyncPullResponse): ReadonlyMap<string, RoadmapLot> | null {
  const takesLots = page.lot_protocol === 2;
  const queueRevs = announcedQueueRevs(page);
  if (queueRevs !== undefined) adoptUpstreamQueueRevs(queueRevs, takesLots);
  const lots = takesLots && page.lots !== undefined ? adoptUpstreamLots(page.lots) : null;
  if (takesLots) lotAnnouncements += 1;
  // A row pulled before the upstream sent named ranks carries none here.
  if (takesLots && syncMetaGet("upstream_lot_protocol") !== "2") restartUpstreamPull("the upstream takes lots");
  syncMetaSet("upstream_lot_protocol", takesLots ? "2" : "1");
  return lots;
}

/**
 * `upstream_lot_cursor` is the pull cursor as a broker that reads lot ranks last
 * left it, `lot_places_cursor` as one that records the upstream card places did.
 */
function setUpstreamCursor(value: string): void {
  syncMetaSet("upstream_cursor", value);
  syncMetaSet("upstream_lot_cursor", value);
  if (LOT_OFFLINE_REPLICA) syncMetaSet("lot_places_cursor", value);
}

/** An unchanged row is served again only to a pull that starts over. */
function restartUpstreamPull(why: string): void {
  setUpstreamCursor("0");
  log.info(`roadmap sync: ${why}, pulling every card again`);
}

// --- What a replica reads of lots processed offline: observations, which grant nothing here ---

function lotPullCursors(reading: LotReading): LotPullCursors {
  const stored = (key: string): number => parseInt(syncMetaGet(key) ?? "0", 10);
  return {
    facts_since: stored("lot_facts_cursor"),
    conflicts_since: stored("lot_conflicts_cursor"),
    tombstones_since: stored("lot_tombstones_cursor"),
    ...reading.next,
  };
}

/** The last foreign upstream named in the log: a pass every few seconds would log it all day. */
let foreignUpstreamLogged: string | null | undefined;

/**
 * The cursors, the observations and the places of cards and lots here belong to
 * the first upstream the lots were read from. `brokerId` is null for a page
 * that announces no offline lots.
 */
function fromBoundUpstream(brokerId: string | null): boolean {
  const bound = syncMetaGet("lot_upstream_broker_id");
  if (bound === null || bound === brokerId) {
    foreignUpstreamLogged = undefined;
    return true;
  }
  if (foreignUpstreamLogged !== brokerId) {
    const seen = brokerId === null ? "announces no offline lots" : `is broker ${brokerId}`;
    log.error(
      `roadmap sync: the upstream ${seen}, the lots here were read from ${bound}: nothing of its lots is taken`
    );
    foreignUpstreamLogged = brokerId;
  }
  return false;
}

/** True while the last page applied came from another upstream than the bound one. */
const lotPlacesWithheld = (): boolean => syncMetaGet("lot_places_withheld") === "1";

/**
 * The broker a request of this replica is meant for: the one its lots were read from. Empty with the
 * flag off or before any binding, which leaves the request as any replica sends it.
 */
function expectedUpstream(): { expected_broker_id?: string } {
  const bound = LOT_OFFLINE_REPLICA ? syncMetaGet("lot_upstream_broker_id") : null;
  return bound === null ? {} : { expected_broker_id: bound };
}

/** False for an answer another broker may have given, which consumes nothing here. */
function answersFor(request: { expected_broker_id?: string }, answer: unknown): boolean {
  const { expected_broker_id } = request;
  return expected_broker_id === undefined || (Object(answer) as { broker_id?: unknown }).broker_id === expected_broker_id;
}

/** Run in the transaction that applies the page, so that no cursor moves apart from what it covers. */
function storeLotObservations(page: LotPullPage): void {
  for (const { fact, text } of page.facts) {
    const fingerprint = lotFactFingerprint(text);
    const held = db.query("SELECT fingerprint FROM roadmap_lot_facts WHERE fact_id = ?").get(fact.fact_id) as {
      fingerprint: string;
    } | null;
    const verdict = judgeFact(held?.fingerprint ?? null, fingerprint);
    // This broker writes its own facts here: one it does not hold already is another's claim to its identity.
    if (verdict === "new" && fact.origin_broker_id.toLowerCase() === BROKER_ID.toLowerCase()) {
      log.warn(`roadmap sync: lot fact ${fact.fact_id} claims this broker, which never wrote it, set aside`);
    } else if (verdict === "new") insertLotFact(fact, fingerprint, null);
    // The upstream alone opens conflicts.
    else if (verdict === "diverged") {
      log.warn(`roadmap sync: lot fact ${fact.fact_id} came with another content, the held copy stands`);
    }
  }
  for (const conflict of page.lot_conflicts) {
    db.run(
      `INSERT OR REPLACE INTO roadmap_lot_upstream_conflicts
         (conflict_id, project_key, revision, lot_ids, card_ids, reasons, state, merged_into, resolution_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        conflict.conflict_id, conflict.project_key, conflict.revision, JSON.stringify(conflict.lot_ids),
        JSON.stringify(conflict.card_ids), JSON.stringify(conflict.reasons), conflict.state, conflict.merged_into,
        conflict.resolution_id,
      ]
    );
  }
  for (const tombstone of page.tombstones) {
    db.run(
      `INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at, seq)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM roadmap_lot_tombstones))
         ON CONFLICT(project_key, lot_id) DO UPDATE SET closed_at = excluded.closed_at,
           final_queue_rev = excluded.final_queue_rev, deleted_at = excluded.deleted_at, seq = excluded.seq`,
      [
        tombstone.project_key, tombstone.lot_id, tombstone.closed_at, tombstone.final_queue_rev,
        new Date().toISOString(),
      ]
    );
  }
  syncMetaSet("lot_upstream_broker_id", page.broker_id);
  syncMetaSet("lot_facts_cursor", String(page.facts_next));
  syncMetaSet("lot_conflicts_cursor", String(page.conflicts_next));
  syncMetaSet("lot_tombstones_cursor", String(page.tombstones_next));
}

/**
 * Lets go of the lots whose conflict a stored summary closes: a merged one hands them to the surviving
 * conflict, a resolved one leaves them to their pending entries, or clean on the upstream state set aside
 * while they were held. True when a lot came out clean, whose cards the pull has passed by.
 */
function releaseClosedConflictLots(): boolean {
  const closed = db
    .query(
      `SELECT s.project_key, s.lot_id, c.state, c.merged_into FROM roadmap_lot_sync_state s
         JOIN roadmap_lot_upstream_conflicts c ON c.conflict_id = s.conflict_id AND c.project_key = s.project_key
        WHERE c.state <> 'open'`
    )
    .all() as { project_key: string; lot_id: string; state: "merged" | "resolved"; merged_into: string | null }[];
  let freed = false;
  for (const { project_key, lot_id, state, merged_into } of closed) {
    if (state === "merged") {
      db.run(
        "UPDATE roadmap_lot_sync_state SET conflict_id = COALESCE(?, conflict_id) WHERE project_key = ? AND lot_id = ?",
        [merged_into, project_key, lot_id]
      );
      continue;
    }
    const waiting = queueEntries(project_key).some((entry) => entryLots(entry).includes(lot_id));
    const held: LotSyncState = { ...readLotSyncState(project_key, lot_id), conflict_id: null };
    const clean: LotSyncState = { ...held, local: null };
    const next = waiting ? held : held.remote ? adoptPull(clean, held.remote) : clean;
    db.run(
      `UPDATE roadmap_lot_sync_state SET conflict_id = NULL, base = ?, local_state = ?, remote_state = ?
        WHERE project_key = ? AND lot_id = ?`,
      [
        next.base && JSON.stringify(next.base),
        next.local && JSON.stringify(next.local),
        next.remote && JSON.stringify(next.remote),
        project_key,
        lot_id,
      ]
    );
    freed ||= !waiting;
  }
  return freed;
}

/** A lot the upstream lists in a complete reading outlives its tombstone. A lot it does not list says nothing. */
function dropListedTombstones(states: readonly RoadmapLotUpstreamRev[]): void {
  for (const { project_key, lot_id } of states) {
    db.run("DELETE FROM roadmap_lot_tombstones WHERE project_key = ? AND lot_id = ?", [project_key, lot_id]);
  }
}

/** Said once per run of refused pull pages and re-armed by the next readable one. */
let pageRefusalLogged = false;

/**
 * Returns whether the page ends the pull: the last page of cards, or, from an
 * upstream whose lot pages are read, the one completing its snapshot.
 */
function applyPulledPage(
  page: RoadmapSyncPullResponse,
  nextRev: number,
  cardsFinal: boolean,
  offline: { reading: LotReading; asked: LotPullCursors } | null
): boolean {
  const { items } = page;
  const offered =
    offline && page.lot_offline_protocol === 1 ? readLotPullPage(page, offline.asked, offline.reading.items) : null;
  const refusal =
    lotFieldsRefusal(items, page.lot_protocol === 2) ?? (offered && !offered.ok ? offered.error : null);
  if (refusal !== null) {
    if (!pageRefusalLogged) log.warn(`roadmap sync: pull page refused, ${refusal}`);
    pageRefusalLogged = true;
    throw new Error(refusal);
  }
  pageRefusalLogged = false;
  const read = offered?.ok ? offered.page : null;
  // With the flag off every page places cards and lots.
  const takesPlaces = offline === null || fromBoundUpstream(read?.broker_id ?? null);
  const lots = takesPlaces ? read : null;
  let isFinal = lots ? lots.snapshot_complete : cardsFinal;
  withApplying(() => {
    drainLotPendingFacts();
    loadQueueFreeze();
    loadHeldLots();
    let queueReplaced = 0;
    for (const remote of items) {
      if (LOT_OFFLINE_REPLICA && takesPlaces) storeUpstreamPlace(remote);
      if (applyPulledRow(remote, takesPlaces)) queueReplaced += 1;
    }
    // The cursor advances in the same transaction as the rows it covers: a
    // crash between the two would otherwise skip a page for good.
    setUpstreamCursor(String(nextRev));
    if (offline && !takesPlaces) {
      syncMetaSet("lot_places_withheld", "1");
      syncMetaSet("lot_foreign_rows", "1");
    } else if (offline && lotPlacesWithheld()) {
      syncMetaSet("lot_places_withheld", "0");
      // The cards pulled meanwhile are behind the cursor without their places.
      restartUpstreamPull("the upstream the lots here were read from is back");
      isFinal = false;
    }
    if (lots) {
      storeLotObservations(lots);
      takeLotPage(offline!.reading, lots);
      if (releaseClosedConflictLots()) {
        restartUpstreamPull("a lot left its conflict");
        isFinal = false;
      }
    }
    if (isFinal) {
      if (lots) {
        dropListedTombstones(offline!.reading.states);
        syncMetaSet("lot_foreign_rows", "0");
      }
      const listed = takesPlaces ? adoptUpstreamAnnouncement(page) : null;
      // Bases and purges are judged on a whole reading alone.
      if (lots && listed) {
        // A lot moved past the mark would pair its listed revision with newer cards: the next reading takes the bases.
        if (lots.lot_states_latest === lots.lot_states_high_water) {
          adoptUpstreamLotStates(offline!.reading.states, listed);
        }
        dropPurgedUpstreamLots(listed);
      }
    }
    if (queueReplaced > 0) {
      syncQueueReplacedTotal += queueReplaced;
      log.info(
        `roadmap sync: ${queueReplaced} local queue position(s) replaced by the upstream order`
      );
    }
  });
  return isFinal;
}

/** Stored upstream rows (by card id and content) whose refusal was already logged. */
const unreadableSyncRemotes = new Set<string>();

/**
 * Re-reads every parked conflict against its STORED upstream row, which the
 * pull keeps current: an upstream card that stops moving is never pulled
 * again, so a conflict it left behind would otherwise wait forever. Untouched
 * upstream since the base resolves 'local', the operator's own answer.
 */
function resolveStaleConflicts(): void {
  // A stored upstream row may carry another broker's lock holder until a whole reading of the bound one.
  if (LOT_OFFLINE_REPLICA && syncMetaGet("lot_foreign_rows") === "1") return;
  const rows = db
    .query(
      `SELECT * FROM roadmap_items
        WHERE sync_state = 'conflict' AND sync_base_rev IS NOT NULL
          AND sync_remote IS NOT NULL AND json_valid(sync_remote)`
    )
    .all() as RoadmapRow[];
  for (const row of rows) {
    // One failing card must not abort the pass before its push, where it would
    // read as an unreachable upstream.
    try {
      // parseSyncRemote logs its refusal: once per stored row, not every pass.
      const seenKey = `${row.id}\u0000${row.sync_remote}`;
      if (unreadableSyncRemotes.has(seenKey)) continue;
      const remote = parseSyncRemote(row.id, row.sync_remote);
      if (!remote) {
        unreadableSyncRemotes.add(seenKey);
        continue;
      }
      if (row.sync_base_rev !== remote.content_rev) continue;
      // A third party's lock upstream would refuse the push again and bring the
      // conflict straight back; this replica's own relayed claim would not. The
      // claim relays `locked_by` as its owner, so the upstream holder is ours
      // only under that name.
      const ownClaim =
        row.locked === 1 && readLockScope(row.lock_scope) === "global" && remote.locked_by === row.locked_by;
      if (remote.locked && remote.locked_by !== null && !ownClaim) continue;
      withApplying(() => clearSyncConflict(row.id, remote, true));
      log.info(`roadmap sync: stale conflict on card ${row.id} resolved 'local', the upstream is unchanged since the base`);
    } catch (e) {
      log.error(`roadmap sync: stale conflict check failed for card ${row.id}`, e);
    }
  }
}

async function syncPullPass(): Promise<void> {
  // A broker that does not read lot ranks pulled on this database in between.
  if (
    syncMetaGet("upstream_lot_protocol") === "2" &&
    syncMetaGet("upstream_cursor") !== syncMetaGet("upstream_lot_cursor")
  ) {
    restartUpstreamPull("another broker moved the pull cursor");
  }
  // A card pulled with no record of its upstream place would be missing from the bases.
  if (LOT_OFFLINE_REPLICA && syncMetaGet("upstream_cursor") !== (syncMetaGet("lot_places_cursor") ?? "0")) {
    restartUpstreamPull("the pull cursor moved without the upstream card places");
  }
  const reading: LotReading | null = LOT_OFFLINE_REPLICA ? { next: {}, states: [], items: 0 } : null;
  // Bounded so one pass cannot loop forever on a broker whose cursor never
  // advances; the next pass simply continues where this one stopped.
  for (let page = 0; page < 100; page++) {
    const cursor = syncMetaGet("upstream_cursor");
    const since = parseInt(cursor ?? "0", 10);
    const offline = reading ? { reading, asked: lotPullCursors(reading) } : null;
    const res = await upstreamPost<RoadmapSyncPullResponse>("/roadmap/sync/pull", {
      replica_id: REPLICA_ID,
      since_rev: Number.isFinite(since) ? since : 0,
      limit: SYNC_PULL_LIMIT_MAX,
      ...(offline ? { lot_offline_protocol: 1, ...offline.asked } : {}),
    });
    if (res.status !== 200 || !res.body || !Array.isArray(res.body.items)) {
      const message = `pull refused (${res.status}): ${upstreamErrorText(res.body)}`;
      const reason = classifyUpstreamStatus(res.status);
      if (reason) throw new RoadmapSyncOfflineError(message, reason);
      throw new Error(message);
    }
    // A pull started over while the page travelled: applying it would move the cursor past that restart.
    // The pass ends here, so that the next one opens a new reading from the restarted cursor.
    if (syncMetaGet("upstream_cursor") !== cursor) {
      queueRevsDoubt = "the pull was started over while a page was on its way";
      log.info("roadmap sync: pulled page dropped, the pull was started over while it was on its way");
      return;
    }
    const nextRev = typeof res.body.next_rev === "number" ? res.body.next_rev : since;
    const finalPage = applyPulledPage(res.body, nextRev, res.body.items.length < SYNC_PULL_LIMIT_MAX, offline);
    if (finalPage) {
      if (announcedQueueRevs(res.body) === undefined) refuseQueueRevs("it is absent: the upstream predates queue-delta");
      return;
    }
    // A page that brings nothing and moves no cursor would be answered again as it was: the next pass reads on.
    const brought = [res.body.items, res.body.lot_states, res.body.facts, res.body.lot_conflicts, res.body.tombstones];
    if (
      reading &&
      brought.every((list) => (list?.length ?? 0) === 0) &&
      JSON.stringify([syncMetaGet("upstream_cursor"), lotPullCursors(reading)]) === JSON.stringify([cursor, offline!.asked])
    ) {
      queueRevsDoubt = "the pull made no progress before its lot snapshot completed";
      return;
    }
  }
  queueRevsDoubt = "the pull stopped at its page cap";
  log.warn("roadmap sync: pull stopped at the page cap, continuing on the next pass");
}

function applyPulledContextDocument(remote: RoadmapContextDocumentSyncRow): void {
  const validated = validateContextDocumentSync(remote);
  if ("error" in validated) throw new Error(`context document pull contains an invalid document: ${validated.error}`);
  const document = { ...validated.document, created_by: localAuthor(validated.document.created_by) };
  const result = insertOrVerifyImmutableContextDocument(document);
  if (!result.ok) throw new Error(`context document pull refused: ${result.error}`);
  db.run("UPDATE roadmap_context_documents SET sync_dirty = 0 WHERE id = ?", [document.id]);
}

function applyPulledContextDocumentPage(
  documents: RoadmapContextDocumentSyncRow[],
  nextRev: number,
): void {
  withApplying(() => {
    for (const document of documents) {
      try {
        applyPulledContextDocument(document);
      } catch (error) {
        log.error("roadmap sync: context document pull skipped an invalid document", error);
      }
    }
    syncMetaSet("upstream_context_document_cursor", String(nextRev));
  });
}

async function syncContextDocumentPullPass(): Promise<void> {
  for (let page = 0; page < 100; page++) {
    const stored = parseInt(syncMetaGet("upstream_context_document_cursor") ?? "0", 10);
    const since = Number.isFinite(stored) ? stored : 0;
    const res = await upstreamPost<RoadmapContextDocumentSyncPullResponse>("/roadmap/context-document/sync/pull", {
      replica_id: REPLICA_ID,
      since_rev: since,
      limit: SYNC_PULL_LIMIT_MAX,
    });
    if (res.status !== 200 || !res.body || !Array.isArray(res.body.documents)) {
      const message = `context document pull refused (${res.status}): ${upstreamErrorText(res.body)}`;
      const reason = classifyUpstreamStatus(res.status);
      if (reason) throw new RoadmapSyncOfflineError(message, reason);
      throw new Error(message);
    }
    const nextRev = typeof res.body.next_rev === "number" ? res.body.next_rev : since;
    applyPulledContextDocumentPage(res.body.documents, nextRev);
    if (res.body.documents.length < SYNC_PULL_LIMIT_MAX) return;
  }
  log.warn("roadmap sync: context document pull stopped at the page cap, continuing on the next pass");
}

/**
 * Cards the upstream refused with a 4xx that is NOT a conflict: a validation
 * refusal, which retrying cannot settle and which says nothing about the
 * network. The pass records them and moves on -- one row the upstream will
 * never accept must not hold back every other card, nor report an outage that
 * is not happening. Keyed by card and carrying the `content_rev` the refusal
 * was measured on, so the log carries one line per (card, message) instead of
 * one per pass, and an edited -- or finally accepted -- card speaks again.
 */
const syncRefusedPushes = new Map<string, { contentRev: number; message: string }>();
/**
 * Passes between two attempts at a card the upstream already refused. Skipping
 * them keeps the batch moving; retrying them on a slow cadence keeps a refusal
 * from becoming permanent when its cause is gone.
 */
const SYNC_REFUSED_RETRY_PASSES = 20;
let syncPassNumber = 0;
/** Same discipline for a refused lock claim or release; not counted as a pending push. */
const syncRefusedLocks = new Map<string, string>();
let syncLastRefusal: string | null = null;

function noteRefusedPush(id: string, contentRev: number, message: string): void {
  const known = syncRefusedPushes.get(id);
  if (!known || known.contentRev !== contentRev || known.message !== message) {
    log.error(`roadmap sync: ${message} -- the card stays here and the pass continues`);
  }
  syncRefusedPushes.set(id, { contentRev, message });
  syncLastRefusal = message;
}

function clearRefusedPush(id: string): void {
  if (!syncRefusedPushes.delete(id)) return;
  const remaining = [...syncRefusedPushes.values()];
  syncLastRefusal = remaining.length > 0 ? remaining[remaining.length - 1]!.message : null;
}

function noteRefusedLock(id: string, message: string): void {
  if (syncRefusedLocks.get(id) !== message) {
    log.error(`roadmap sync: ${message} -- the lock stays as it is and the pass continues`);
  }
  syncRefusedLocks.set(id, message);
}

interface QueueOutboxRow {
  seq: number;
  project_key: string;
  mutation_id: string;
  ops: string;
  expected_queue_rev: number | null;
  sent_at: string | null;
  withheld: string;
  version: number;
  lots: string | null;
  expected_lot_revs: string | null;
  /** Of a version 3 entry: its named lots with their bases, and its metadata changes. */
  bases: string | null;
  meta: string | null;
  /** Set on an entry held back for good, which the later entries of its lots wait behind. */
  blocked: RoadmapQueueBlockCode | null;
}

/** The ranks the upstream is believed to hold for the cards a version 1 mutation covers: the default queue's. */
type WithheldRanks = Record<string, number | null>;

/**
 * Where the upstream is believed to hold a card. An undefined lot is a version 1
 * entry's knowledge: the rank in the default queue, null for "not in it".
 */
interface UpstreamPlace {
  lot: string | null | undefined;
  queue: number | null;
}
type UpstreamPlaces = Map<string, UpstreamPlace>;

function parseWithheld(text: string): WithheldRanks {
  const parsed: unknown = JSON.parse(text);
  return isJsonObject(parsed) ? (parsed as WithheldRanks) : {};
}

function readPlaces(entry: Pick<QueueOutboxRow, "version" | "withheld">): UpstreamPlaces {
  return new Map(
    Object.entries(parseWithheld(entry.withheld) as Record<string, unknown>).map(([id, value]) => [
      id,
      entry.version === 1 ? { lot: undefined, queue: value as number | null } : (value as UpstreamPlace),
    ])
  );
}

function storePlaces(entry: Pick<QueueOutboxRow, "seq" | "version" | "withheld">, places: UpstreamPlaces): void {
  const withheld = JSON.stringify(
    Object.fromEntries(
      [...places].map(([id, place]) => [
        id,
        entry.version === 1 ? (isNamedRoadmapLot(place.lot) ? null : place.queue) : place,
      ])
    )
  );
  if (withheld === entry.withheld) return;
  db.run("UPDATE roadmap_queue_outbox SET withheld = ? WHERE seq = ?", [withheld, entry.seq]);
}

/** The lots an entry writes to: two entries of a project depend on each other when theirs intersect. */
function entryLots(entry: Pick<QueueOutboxRow, "lots">): string[] {
  return entry.lots === null ? [DEFAULT_ROADMAP_LOT_ID] : (JSON.parse(entry.lots) as string[]);
}

function sharesLot(entry: Pick<QueueOutboxRow, "lots">, lots: ReadonlySet<string>): boolean {
  return entryLots(entry).some((lot) => lots.has(lot));
}

function queueEntries(projectKey: string): QueueOutboxRow[] {
  return db
    .query("SELECT * FROM roadmap_queue_outbox WHERE project_key = ? ORDER BY seq")
    .all(projectKey) as QueueOutboxRow[];
}

function allQueueEntries(): QueueOutboxRow[] {
  return db.query("SELECT * FROM roadmap_queue_outbox ORDER BY seq").all() as QueueOutboxRow[];
}

function latestDefaultEntry(projectKey: string): QueueOutboxRow | undefined {
  return queueEntries(projectKey)
    .reverse()
    .find((entry) => entryLots(entry).includes(DEFAULT_ROADMAP_LOT_ID));
}

/** The later entries written on top of `entry`: those sharing a lot with it, or with one that does. */
function dependentEntries(entry: QueueOutboxRow): QueueOutboxRow[] {
  const reached = new Set(entryLots(entry));
  return queueEntries(entry.project_key).filter((later) => {
    if (later.seq <= entry.seq || !sharesLot(later, reached)) return false;
    for (const lot of entryLots(later)) reached.add(lot);
    return true;
  });
}

/**
 * What the pending mutations freeze: the lots they write to, whose ranks the
 * pull sets aside in the entries instead of writing them, because a rank the
 * replica numbered itself would otherwise meet the upstream's numbering and show
 * two cards at one rank, which is a wave; and the cards they move between lots.
 */
let queueFreeze = new Map<string, { lots: Set<string>; moved: Set<string> }>();
/**
 * Projects whose revision a terminal card's content push just moved upstream
 * (it clears the rank); the next final pull page clears the mark. Sending an
 * entry before would quote the revision that push moved.
 */
const queueRevStaleProjects = new Set<string>();
/**
 * Why the running pass could not bring the upstream's revisions up to date, or
 * null: the revisions of its final pull page were refused or absent, or the pull
 * stopped at its page cap. The stored ones may then be behind the upstream's,
 * and an entry not sent yet would quote them.
 */
let queueRevsDoubt: string | null = null;
const QUEUE_REFUSALS_KEPT = 20;
const syncQueueRefusals: RoadmapQueueOutboxRefusal[] = [];

function loadQueueFreeze(): void {
  queueFreeze = new Map();
  for (const entry of allQueueEntries()) {
    const freeze = queueFreeze.get(entry.project_key) ?? { lots: new Set<string>(), moved: new Set<string>() };
    for (const lot of entryLots(entry)) freeze.lots.add(lot);
    if (entry.version !== 1) {
      for (const op of JSON.parse(entry.ops) as LotQueueDeltaOp[]) {
        if (op.op === "move_members") for (const id of op.ids) freeze.moved.add(id);
      }
    }
    queueFreeze.set(entry.project_key, freeze);
  }
}

/** Records where the upstream just served a card in the pending entries it concerns; false when none does. */
function withholdPulledPlace(projectKey: string, remote: RoadmapSyncRow, lot: string | null): boolean {
  // A row without lot_id says nothing about lots, which a version 2 entry needs.
  const lotAware = remote.lot_id !== undefined;
  let taken = false;
  for (const entry of queueEntries(projectKey)) {
    if (entry.version !== 1 && !lotAware) continue;
    const places = readPlaces(entry);
    if (!places.has(remote.id) && !entryLots(entry).includes(lot ?? DEFAULT_ROADMAP_LOT_ID)) continue;
    places.set(remote.id, { lot: lotAware ? lot : undefined, queue: upstreamRank(remote) });
    storePlaces(entry, places);
    taken = true;
  }
  return taken;
}

/** Cards a pending mutation covers: their rank travels by the mutation, never by the content push. */
function queueCoveredCards(): Set<string> {
  const covered = new Set<string>();
  for (const row of db.query("SELECT withheld FROM roadmap_queue_outbox").all() as { withheld: string }[]) {
    for (const id of Object.keys(parseWithheld(row.withheld))) covered.add(id);
  }
  return covered;
}

/**
 * Whether the pause of the lots frees the cards of an entry, on the conditions its send waits on. Only a
 * version 3 one: at worst it ends in a conflict that keeps its gestures, where an earlier one, refused on a
 * revision a closure moved, would lose them.
 */
const pausedLotEntry = (entry: QueueOutboxRow): boolean =>
  LOT_OFFLINE_REPLICA &&
  entry.version === 3 &&
  (lotPlacesWithheld() || syncMetaGet("lot_upstream_broker_id") === null);

/**
 * An entry that holds no card back: a blocked one waits for no answer, one in a full conflict has its lots
 * in conflict already, where one more difference costs nothing, and card content goes on during a pause.
 */
const letsCardsGo = (entry: QueueOutboxRow): boolean =>
  entry.blocked !== null || fullConflictEntries.has(entry.mutation_id) || pausedLotEntry(entry);

/** Cards covered by an entry writing to a lot a sent and unanswered mutation of the project writes to. */
function cardsBehindSentMutations(): Set<string> {
  const entries = allQueueEntries();
  const sent = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.sent_at === null || letsCardsGo(entry)) continue;
    sent.set(entry.project_key, new Set([...(sent.get(entry.project_key) ?? []), ...entryLots(entry)]));
  }
  return new Set(
    entries
      .filter((entry) => sharesLot(entry, sent.get(entry.project_key) ?? new Set()))
      .flatMap((entry) => [...readPlaces(entry).keys()])
  );
}

/** What decides whether a pending card takes its place in the content push of a pass. */
type PushCandidate = Pick<RoadmapRow, "id" | "project_key" | "status" | "lot_id" | "sync_base_rev" | "content_rev">;

/** The reading position of the push candidates that precedes every card. */
const PUSH_START = { content_rev: -1, id: "" };
/** With offline lots, where the next pass goes on reading its candidates, until they run out. */
let pushCursor: Pick<PushCandidate, "content_rev" | "id"> = PUSH_START;
/** The same for the refused cards, which retry passes read. */
let refusedCursor = pushCursor;

/** What one version 3 entry the upstream has yet to take asks of the terminal cards of its project. */
interface LotEntryHold {
  project_key: string;
  /** Those its operations name or its bases rank. */
  cards: Set<string>;
  /** The lots it closes, which the upstream takes only once their cards are terminal there. */
  closes: Set<string>;
  /** Set when it quotes the default revision, which the closure of any card outside a named lot moves. */
  quotesDefault: boolean;
}

/**
 * Whether the content push of a terminal card waits for a version 3 entry: arriving first, it would change
 * what the entry was written over, and the upstream would find the two sides apart. Nothing waits for an
 * entry that lets cards go or stands behind one.
 */
function terminalsAheadOfLotEntries(): (row: PushCandidate) => boolean {
  const holds: LotEntryHold[] = [];
  // Per project, the lots of the entries that let cards go and of those behind them.
  const passed = new Map<string, Set<string>>();
  for (const entry of LOT_OFFLINE_REPLICA ? allQueueEntries() : []) {
    const behind = passed.get(entry.project_key) ?? new Set<string>();
    if (letsCardsGo(entry) || sharesLot(entry, behind)) {
      passed.set(entry.project_key, new Set([...behind, ...entryLots(entry)]));
      continue;
    }
    if (entry.version !== 3) continue;
    const { lots, default_queue, meta, ops } = pendingLotDelta(entry);
    holds.push({
      project_key: entry.project_key,
      cards: new Set([
        ...lotQueueDeltaCardIds(ops),
        ...lots.flatMap(({ base }) => (base?.kind === "known" ? base.snapshot.waves.flat() : [])),
      ]),
      closes: new Set(meta.flatMap((change) => (change.op === "close" ? [change.lot_id] : []))),
      quotesDefault: default_queue?.expected_queue_rev !== undefined,
    });
  }
  return (row) =>
    holds.some(
      (hold) =>
        hold.project_key === row.project_key &&
        !(row.lot_id !== null && hold.closes.has(row.lot_id)) &&
        (hold.cards.has(row.id) || (hold.quotesDefault && !isNamedRoadmapLot(row.lot_id)))
    );
}

/**
 * The operations that take the queue the upstream will hold when the entry
 * `entrySeq` applies to the local one: the ranks it is believed to hold
 * (`known`), after the operations of the entries ahead of it. Only the cards
 * queued here or named by `named` take part, so a card another operator queued
 * meanwhile is neither removed nor moved, and a terminal card (the upstream
 * refuses an operation on it, see `terminalForQueue`) is left out.
 */
function compactQueueOps(
  projectKey: string,
  entrySeq: number,
  known: WithheldRanks,
  named: readonly QueueDeltaOp[]
): QueueDeltaOp[] {
  const live = (id: string): boolean => {
    const row = getRoadmapRow(id);
    return row !== null && !terminalForQueue(row);
  };
  const local = queueRowsOf(projectKey).filter((row) => !terminalForQueue(row));
  const relevant = new Set([...local.map((row) => row.id), ...queueDeltaCardIds(named)]);
  let waves = queueToWaves(
    Object.entries(known)
      .filter(([id, rank]) => rank !== null && live(id))
      .map(([id, rank]) => ({ id, queue: rank as number }))
  );
  for (const ahead of queueEntries(projectKey)) {
    if (ahead.seq >= entrySeq || !entryLots(ahead).includes(DEFAULT_ROADMAP_LOT_ID)) continue;
    let ops = JSON.parse(ahead.ops) as QueueDeltaOp[];
    if (ahead.version !== 1) {
      // Of a mutation across lots, the part that changes the default queue.
      ops = [];
      for (const op of JSON.parse(ahead.ops) as LotQueueDeltaOp[]) {
        if (op.op !== "move_members") {
          const { lot_id, ...queueOp } = op;
          if (lot_id === DEFAULT_ROADMAP_LOT_ID) ops.push(queueOp as QueueDeltaOp);
        } else if (op.from === DEFAULT_ROADMAP_LOT_ID) {
          const queued = new Set(waves.flat());
          const leaving = op.ids.filter((id) => queued.has(id));
          if (leaving.length > 0) ops.push({ op: "remove", ids: leaving });
        }
      }
    }
    const applied = applyQueueDelta(waves, ops);
    if (applied.ok) waves = applied.waves;
    else log.warn(`roadmap sync: queue mutation ${ahead.mutation_id} of ${projectKey} does not apply to the ranks it was written on: ${applied.error}`);
  }
  const base = waves.map((wave) => wave.filter((id) => relevant.has(id) && live(id))).filter((wave) => wave.length > 0);
  return diffToDeltaOps(base, queueToWaves(local));
}

/**
 * The upstream refuses a terminal card as the target of an operation, and the
 * refusal takes the whole entry with it: the entry not sent yet that names the
 * card is rewritten from the ranks the upstream holds, and goes when nothing is
 * left.
 */
function unnameTerminalCard(projectKey: string, id: string): void {
  const latest = latestDefaultEntry(projectKey);
  if (latest === undefined || latest.version !== 1 || latest.sent_at !== null || latest.blocked !== null) return;
  const ops = JSON.parse(latest.ops) as QueueDeltaOp[];
  if (!queueDeltaCardIds(ops).includes(id)) return;
  const rewritten = compactQueueOps(projectKey, latest.seq, parseWithheld(latest.withheld), ops);
  if (rewritten.length === 0) db.run("DELETE FROM roadmap_queue_outbox WHERE seq = ?", [latest.seq]);
  else db.run("UPDATE roadmap_queue_outbox SET ops = ? WHERE seq = ?", [JSON.stringify(rewritten), latest.seq]);
}

/** What an entry knows of the default queue, in the shape a version 1 entry stores. */
function defaultRanksOf(entry: QueueOutboxRow): WithheldRanks {
  if (entry.version === 1) return parseWithheld(entry.withheld);
  return Object.fromEntries(
    [...readPlaces(entry)]
      .filter(([, place]) => !isNamedRoadmapLot(place.lot))
      .map(([id, place]) => [id, place.queue])
  );
}

/**
 * Journals the queue move just written locally, in the transaction that wrote
 * it: the gesture is durable before anything leaves for the upstream. `before`
 * is the rank each card held when the gesture started, which is the upstream's
 * order as far as this replica knows, except where an entry of the project
 * already holds a rank: the local ranks then are the order of that entry's
 * gesture, and the entry's own map is the upstream's. The operations of a
 * mutation not sent yet are followed by the new ones, each written against the
 * queue the previous left; past the limits of one delta the entry is rewritten
 * as the whole difference from the upstream's ranks. A sent one is kept, for its
 * retry must carry the same payload.
 */
function journalQueueMutation(projectKey: string, ops: QueueDeltaOp[], before: Map<string, number>): void {
  if (ops.length === 0) return;
  const base: WithheldRanks = {};
  for (const [id, rank] of before) base[id] = rank;
  for (const id of queueDeltaCardIds(ops)) if (!(id in base)) base[id] = null;
  const latest = latestDefaultEntry(projectKey);
  const merged: WithheldRanks = { ...base, ...(latest ? defaultRanksOf(latest) : {}) };
  const withheld = JSON.stringify(merged);
  if (latest && latest.version === 1 && latest.sent_at === null && latest.blocked === null) {
    const joined = [...(JSON.parse(latest.ops) as QueueDeltaOp[]), ...ops];
    const kept = fitsQueueDeltaLimits(joined) ? joined : compactQueueOps(projectKey, latest.seq, merged, joined);
    db.run("UPDATE roadmap_queue_outbox SET ops = ?, withheld = ? WHERE seq = ?", [JSON.stringify(kept), withheld, latest.seq]);
    return;
  }
  db.run("INSERT INTO roadmap_queue_outbox (project_key, mutation_id, ops, withheld) VALUES (?, ?, ?, ?)", [
    projectKey,
    randomUUID(),
    JSON.stringify(ops),
    withheld,
  ]);
}

/** Refuses a write that would leave a directive in a default-lot wave of several cards. */
function directiveWaveRefusal(projectKey: string, id: string, kind: string, rank: number | null): string | null {
  if (rank === null) return null;
  const mates = db
    .query(
      "SELECT id, kind FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue = ? AND id != ? AND status NOT IN ('done', 'archived')"
    )
    .all(projectKey, DEFAULT_ROADMAP_LOT_ID, rank, id) as { id: string; kind: string }[];
  if (mates.length === 0) return null;
  const directive = kind === "directive" ? id : mates.find((mate) => mate.kind === "directive")?.id;
  return directive === undefined ? null : `directive item '${directive}' must be in a singleton wave`;
}

interface QueueStateRow {
  id: string;
  queue: number;
  status: string;
  sync_state: string | null;
  sync_remote: string | null;
}

/**
 * A card the upstream refuses in a queue operation: terminal here, or waiting in
 * conflict against an upstream row that is terminal (its local status still
 * reads live and its local rank stays).
 */
function terminalForQueue(row: Pick<QueueStateRow, "id" | "status" | "sync_state" | "sync_remote"> | null): boolean {
  if (row === null) return false;
  if (isTerminalStatus(row.status as RoadmapStatus)) return true;
  if (readSyncState(row.sync_state) !== "conflict") return false;
  const remote = parseSyncRemote(row.id, row.sync_remote);
  return remote !== null && isTerminalStatus(remote.status);
}

/** The queued rows of a project's default lot as they stand, to be read before a write that moves one rank. */
function queueRowsOf(projectKey: string): QueueStateRow[] {
  return db
    .query(
      "SELECT id, queue, status, sync_state, sync_remote FROM roadmap_items WHERE project_key = ? AND lot_id = ? AND queue IS NOT NULL"
    )
    .all(projectKey, DEFAULT_ROADMAP_LOT_ID) as QueueStateRow[];
}

/** Journals the rank one card was just written with, against the queue `queueBefore` as it stood before the write. */
function journalRankMove(projectKey: string, queueBefore: QueueStateRow[], id: string, rank: number | null): void {
  const live = queueBefore.filter((row) => !terminalForQueue(row));
  journalQueueMutation(
    projectKey,
    rankMoveToDeltaOps(live, id, rank),
    new Map(queueBefore.map((row) => [row.id, row.queue]))
  );
  clearRankOnlyDirty(projectKey);
}

/**
 * A rank-only move leaves the content equal to its merge base, so the mutation
 * carries it and the content push has nothing to say: left dirty, the card
 * would be pushed again for nothing on every pass until the acknowledgement.
 */
function clearRankOnlyDirty(projectKey: string): void {
  const rows = db
    .query(
      "SELECT * FROM roadmap_items WHERE project_key = ? AND sync_dirty = 1 AND sync_state = 'clean' AND sync_base IS NOT NULL"
    )
    .all(projectKey) as RoadmapRow[];
  for (const row of rows) {
    const base = parseSyncContent(row.sync_base!);
    if (base !== null && contentEquals(pickSyncContent(rowToRoadmapItem(row)), base)) {
      db.run("UPDATE roadmap_items SET sync_dirty = 0 WHERE id = ?", [row.id]);
    }
  }
}

// --- Lot gestures of a replica with offline lots, journaled where they are made ---

/** The reconciliation state of one lot, empty for a lot with no row. */
function readLotSyncState(projectKey: string, lotId: string): LotSyncState {
  const row = db
    .query(
      `SELECT base, local_state, remote_state, conflict_id FROM roadmap_lot_sync_state
        WHERE project_key = ? AND lot_id = ?`
    )
    .get(projectKey, lotId) as {
    base: string | null;
    local_state: string | null;
    remote_state: string | null;
    conflict_id: string | null;
  } | null;
  const stored = <T>(text: string | null | undefined): T | null => (text ? (JSON.parse(text) as T) : null);
  return {
    ref: { project_key: projectKey, lot_id: lotId },
    base: stored<LotBase>(row?.base),
    local: stored<LotSnapshot>(row?.local_state),
    remote: stored<UpstreamLotSnapshot>(row?.remote_state),
    conflict_id: row?.conflict_id ?? null,
  };
}

function cardPlaces(ids: readonly string[]): Map<string, CardPlace> {
  return new Map(
    ids.flatMap((id) => {
      const row = getRoadmapRow(id);
      return row ? [[id, { lot_id: row.lot_id, queue: row.queue }] as const] : [];
    })
  );
}

/**
 * Runs a write of lots and of the cards `cardIds` and, on a replica with offline
 * lots, journals what it changed. Called inside the gesture's transaction, so
 * that neither the write nor its entry stands without the other.
 */
function journaledLotWrite(
  projectKey: string,
  lotIds: readonly string[],
  cardIds: readonly string[],
  write: () => void
): void {
  if (!LOT_OFFLINE_REPLICA) return write();
  const rowsBefore = storedLotSnapshots(projectKey, lotIds);
  const placesBefore = cardPlaces(cardIds);
  write();
  journalLotGesture(projectKey, lotIds, rowsBefore, placesBefore);
  clearRankOnlyDirty(projectKey);
}

interface GestureLotWritten {
  state: LotSyncState;
  /** The pending proposal, else the base held, else the rows as they stood; null for a lot the gesture made. */
  before: LotSnapshot | null;
  after: LotSnapshot;
}

/**
 * Journals a gesture as the difference between each lot as the replica proposed
 * or last adopted it and its rows now. A card the earlier side showed in a lot
 * and another named lot now holds brings that lot in, so that no transfer is
 * halved. A `measured` gesture whose entry could not travel journals nothing
 * and says why, for the caller to undo its write.
 */
function journalLotGesture(
  projectKey: string,
  lotIds: readonly string[],
  rowsBefore: ReadonlyMap<string, LotSnapshot>,
  placesBefore: ReadonlyMap<string, CardPlace>,
  measured = false
): LotBoundRefusal | null {
  const written = new Map<string, GestureLotWritten>();
  const elsewhere = new Map<string, { from: string | null; to: string | null }>();
  const pending = [...lotIds];
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    if (written.has(next)) continue;
    const after = storedLotSnapshots(projectKey, [next]).get(next)!;
    const state = readLotSyncState(projectKey, next);
    const made = lotIds.includes(next) && !rowsBefore.has(next);
    const adopted = state.base?.kind === "known" ? state.base.snapshot : null;
    const before = made ? null : state.local ?? adopted ?? rowsBefore.get(next) ?? after;
    written.set(next, { state, before, after: { ...after, execution_refs: before?.execution_refs ?? [] } });
    for (const id of before?.members ?? []) {
      if (after.members.includes(id)) continue;
      const lot = getRoadmapRow(id)?.lot_id ?? null;
      elsewhere.set(id, { from: next, to: lot });
      if (lot !== null && isNamedRoadmapLot(lot)) pending.push(lot);
    }
  }
  for (const [id, place] of placesBefore) {
    elsewhere.set(id, { from: place.lot_id, to: getRoadmapRow(id)?.lot_id ?? null });
  }
  const { meta, ops } = lotGestureDelta(
    [...written].map(([lot_id, { before, after }]) => ({ lot_id, before, after })),
    elsewhere
  );
  if (meta.length === 0 && ops.length === 0) return null;
  const touched = new Set([...lotQueueDeltaLots(ops), ...meta.map((change) => change.lot_id)]);
  const named = [...touched].filter((lot) => isNamedRoadmapLot(lot)).sort();
  // The default revision is quoted only by a gesture that moves one of its ranks.
  const leavesRank = ops.some(
    (op) =>
      op.op === "move_members" &&
      op.from === DEFAULT_ROADMAP_LOT_ID &&
      op.ids.some((id) => (placesBefore.get(id)?.queue ?? null) !== null)
  );
  const rev = leavesRank ? adoptedUpstreamQueueRev(projectKey, DEFAULT_ROADMAP_LOT_ID) : null;
  const unfit = appendLotMutation(
    projectKey,
    {
      lots: named.map((lot_id) => {
        const { state, before } = written.get(lot_id)!;
        return { lot_id, base: writtenOver(state, before), execution_refs: [] };
      }),
      default_queue: touched.has(DEFAULT_ROADMAP_LOT_ID) ? (rev === null ? {} : { expected_queue_rev: rev }) : null,
      meta,
      ops,
    },
    upstreamPlacesOf(projectKey, lotQueueDeltaCardIds(ops), placesBefore),
    measured
  );
  if (unfit !== null) return unfit;
  for (const lot_id of named) {
    const { state, before, after } = written.get(lot_id)!;
    const held = freezeBase(state, before === null ? { kind: "new" } : state.base, after);
    db.run(
      `INSERT INTO roadmap_lot_sync_state (project_key, lot_id, base, local_state) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_key, lot_id) DO UPDATE SET base = excluded.base, local_state = excluded.local_state`,
      [projectKey, lot_id, held.base && JSON.stringify(held.base), JSON.stringify(held.local)]
    );
  }
  return null;
}

/** What a new entry says a lot was written over: the proposal already pending when one is, else the base held. */
function writtenOver(state: LotSyncState, before: LotSnapshot | null): LotBase | null {
  if (before === null) return { kind: "new" };
  if (state.local === null) return state.base;
  const upstream_rev = state.base?.kind === "known" ? state.base.upstream_rev : 0;
  return { kind: "known", upstream_rev, snapshot: state.local };
}

/** Where the upstream is believed to hold each card: as last pulled in a named lot, else as it stood here. */
function upstreamPlacesOf(
  projectKey: string,
  ids: readonly string[],
  placesBefore: ReadonlyMap<string, CardPlace>
): UpstreamPlaces {
  const pulled = db.query(
    "SELECT lot_id, wave_rank FROM roadmap_lot_upstream_places WHERE card_id = ? AND project_key = ?"
  );
  const here = cardPlaces(ids);
  return new Map(
    ids.flatMap((id): [string, UpstreamPlace][] => {
      const named = pulled.get(id, projectKey) as { lot_id: string; wave_rank: number | null } | null;
      if (named) return [[id, { lot: named.lot_id, queue: named.wave_rank }]];
      const place = placesBefore.get(id) ?? here.get(id);
      return place ? [[id, { lot: place.lot_id, queue: place.queue }]] : [];
    })
  );
}

/** A pending entry of either version as a mutation across lots. */
function pendingLotDelta(entry: QueueOutboxRow): AutonomousDelta {
  if (entry.version === 1) {
    const unqueued = Object.entries(parseWithheld(entry.withheld)).filter(([, rank]) => rank === null);
    return defaultQueueDelta(
      JSON.parse(entry.ops) as QueueDeltaOp[],
      new Set(unqueued.map(([id]) => id)),
      adoptedUpstreamQueueRev(entry.project_key, DEFAULT_ROADMAP_LOT_ID)
    );
  }
  const rev = entry.expected_queue_rev;
  return {
    lots: JSON.parse(entry.bases!) as AutonomousDelta["lots"],
    default_queue: entryLots(entry).includes(DEFAULT_ROADMAP_LOT_ID)
      ? rev === null
        ? {}
        : { expected_queue_rev: rev }
      : null,
    meta: JSON.parse(entry.meta!) as AutonomousDelta["meta"],
    ops: JSON.parse(entry.ops) as LotQueueDeltaOp[],
  };
}

/**
 * Adds a mutation to the journal, one entry per chain of linked lots: it joins
 * the entries not sent yet that share a lot with it, directly or through one
 * another, a default queue one included, and takes the last place. Past the
 * bounds of one envelope the oldest stay as they are. A sent or blocked entry is
 * never joined, and a mutation waiting behind a blocked one joins only entries
 * already waiting there: joined, a free one would wait too. For a `measured`
 * mutation the bytes bound a join too, and one past a bound on its own changes
 * nothing and is refused.
 */
function appendLotMutation(
  projectKey: string,
  delta: AutonomousDelta,
  places: UpstreamPlaces,
  measured: boolean
): LotBoundRefusal | null {
  const entries = queueEntries(projectKey);
  const stuck = new Set<string>();
  for (const entry of entries) {
    if (entry.blocked === null && !sharesLot(entry, stuck)) continue;
    for (const lot of entryLots(entry)) stuck.add(lot);
  }
  const touched = [...delta.lots.map((lot) => lot.lot_id), ...(delta.default_queue ? [DEFAULT_ROADMAP_LOT_ID] : [])];
  const waits = touched.some((lot) => stuck.has(lot));
  const unsent = entries.filter(
    (entry) =>
      entry.sent_at === null &&
      entry.blocked === null &&
      (entry.version === 1 || entry.version === 3) &&
      (!waits || sharesLot(entry, stuck))
  );
  const linked = new Set(linkedLots(unsent.map((entry) => ({ lot_ids: entryLots(entry) })), touched));
  const chain = unsent.filter((entry) => sharesLot(entry, linked));
  const mutationId = randomUUID();
  const unfit = (candidate: AutonomousDelta): LotBoundRefusal | null => {
    if (!measured) return null;
    const envelope = queueEnvelope(projectKey, mutationId, expectedUpstream());
    return queueBoundRefusal(projectKey, lotMutationBody(envelope, candidate), candidate);
  };
  let from = 0;
  let merged: AutonomousDelta | null = null;
  for (; from < chain.length; from++) {
    const candidate = mergeLotDeltas([...chain.slice(from).map(pendingLotDelta), delta]);
    if (candidate && unfit(candidate) === null) {
      merged = candidate;
      break;
    }
  }
  const refusal = merged === null ? unfit(delta) : null;
  if (refusal !== null) return refusal;
  const joined = chain.slice(from);
  // What the oldest entry knew of the upstream stands.
  const known: UpstreamPlaces = new Map();
  for (const source of [...joined.map(readPlaces), places]) {
    for (const [id, place] of source) if (!known.has(id)) known.set(id, place);
  }
  for (const entry of joined) db.run("DELETE FROM roadmap_queue_outbox WHERE seq = ?", [entry.seq]);
  const written = merged ?? delta;
  const lots = [...written.lots.map((lot) => lot.lot_id), ...(written.default_queue ? [DEFAULT_ROADMAP_LOT_ID] : [])];
  db.run(
    `INSERT INTO roadmap_queue_outbox
       (project_key, mutation_id, version, lots, bases, meta, ops, expected_queue_rev, withheld)
     VALUES (?, ?, 3, ?, ?, ?, ?, ?, ?)`,
    [
      projectKey,
      mutationId,
      JSON.stringify(lots),
      JSON.stringify(written.lots),
      JSON.stringify(written.meta),
      JSON.stringify(written.ops),
      written.default_queue?.expected_queue_rev ?? null,
      JSON.stringify(Object.fromEntries(known)),
    ]
  );
  return null;
}

/** Writes places back without marking anything dirty; returns how many cards changed. Run inside withApplying. */
function restorePlaces(places: UpstreamPlaces, skip: ReadonlySet<string>): number {
  loadHeldLots();
  let changed = 0;
  for (const [id, { lot, queue }] of places) {
    if (skip.has(id)) continue;
    const row = getRoadmapRow(id);
    if (!row || (row.queue === queue && (lot === undefined || row.lot_id === lot))) continue;
    // A rank known without its lot is a default-queue rank: a card now in a named lot takes none of them.
    if (lot === undefined && isNamedRoadmapLot(row.lot_id)) {
      log.warn(`roadmap sync: journaled rank ${queue} not restored on card ${id}, it is in a named lot here`);
      continue;
    }
    const restored = lotForRank(lot === undefined ? row.lot_id : lot, queue);
    if (placeAnsweredCard(row, { lot_id: restored, queue })) changed += 1;
  }
  return changed;
}

/**
 * Gives a card the place an answer of the upstream leaves it, held lots standing as for a pulled card.
 * True when the row changed. Run inside withApplying, once the held lots are loaded.
 */
function placeAnsweredCard(row: RoadmapRow, answered: CardPlace): boolean {
  const place = guardedPlace(row.project_key, row, answered, row.kind, false);
  if (place.queue === row.queue && place.lot_id === row.lot_id) return false;
  db.run("UPDATE roadmap_items SET queue = ?, lot_id = ? WHERE id = ?", [place.queue, place.lot_id, row.id]);
  return true;
}

/** Copies into a dependent entry what an acknowledgement made of the upstream, for the cards it holds and those of its lots. */
function inheritPlaces(later: QueueOutboxRow, known: UpstreamPlaces): void {
  const places = readPlaces(later);
  const lots = new Set(entryLots(later));
  for (const [id, place] of known) {
    const held = places.get(id);
    if (held === undefined && !lots.has(place.lot ?? DEFAULT_ROADMAP_LOT_ID)) continue;
    if (later.version === 1 || place.lot !== undefined) places.set(id, place);
    else if (place.queue !== null) places.set(id, { lot: DEFAULT_ROADMAP_LOT_ID, queue: place.queue });
    else if (held?.lot === DEFAULT_ROADMAP_LOT_ID) places.set(id, { lot: held.lot, queue: null });
  }
  storePlaces(later, places);
}

/**
 * The upstream applied the mutation: the cards it moved take its ranks, the
 * others the rank set aside. The reply's own `queue_rev` is never read as the
 * current revision (on a replay it is the one after the FIRST attempt).
 */
function applyQueueDeltaAck(entry: QueueOutboxRow, response: RoadmapQueueDeltaResponse): void {
  const refusal = lotFieldsRefusal(response.items, syncMetaGet("upstream_lot_protocol") === "2");
  if (refusal !== null) throw new QueueDeliveryError(`queue-delta for mutation ${entry.mutation_id}: ${refusal}`, 200);
  withApplying(() => {
    loadHeldLots();
    const moved = new Set<string>();
    const upstreamAfter = readPlaces(entry);
    for (const item of response.items) {
      const rank = upstreamRank(item);
      if (typeof item.id !== "string" || (rank !== null && !isValidQueueRank(rank))) {
        log.warn(`roadmap sync: queue-delta ${entry.mutation_id} answered a card with an unreadable rank, skipped`);
        continue;
      }
      const row = getRoadmapRow(item.id);
      if (!row || row.project_key !== entry.project_key) continue;
      if (item.lot_id === undefined && isNamedRoadmapLot(row.lot_id)) {
        if (row.queue !== rank) warnForeignRank(item.id);
        continue;
      }
      moved.add(item.id);
      const upstreamLot = item.lot_id === undefined ? row.lot_id : storedNullableText(item.lot_id);
      upstreamAfter.set(item.id, { lot: item.lot_id === undefined ? undefined : upstreamLot, queue: rank });
      placeAnsweredCard(row, { lot_id: lotForRank(upstreamLot, rank), queue: rank });
    }
    restorePlaces(readPlaces(entry), moved);
    db.run("DELETE FROM roadmap_queue_outbox WHERE seq = ?", [entry.seq]);
    // A later entry's places are the upstream's as of ITS predecessor: what the
    // acknowledgement just made them is what a refusal of that entry restores.
    for (const later of queueEntries(entry.project_key)) {
      if (later.seq > entry.seq) inheritPlaces(later, upstreamAfter);
    }
  });
}

/** The upstream refused the mutation: its cards go back to the upstream's places, the entry goes, the refusal stays visible. */
function applyQueueDeltaRefusal(
  entry: QueueOutboxRow,
  refusal: Pick<RoadmapQueueOutboxRefusal, "reason" | "status" | "message" | "item_id" | "code">
): void {
  let restored = 0;
  let dropped = 0;
  withApplying(() => {
    // A dependent entry is written against the queue this one was to leave, so
    // it goes with it; its map holds the same upstream places plus the cards it
    // was first to name. A version 3 entry holds lot gestures that no refusal
    // drops: it stays, with what was written on top of it and the cards both cover.
    const later: QueueOutboxRow[] = [];
    const staying: QueueOutboxRow[] = [];
    const stayingLots = new Set<string>();
    for (const row of dependentEntries(entry)) {
      if (row.version !== 3 && !sharesLot(row, stayingLots)) {
        later.push(row);
        continue;
      }
      staying.push(row);
      for (const lot of entryLots(row)) stayingLots.add(lot);
    }
    const upstream: UpstreamPlaces = new Map();
    for (const row of [...later].reverse().concat(entry)) {
      for (const [id, place] of readPlaces(row)) {
        const known = upstream.get(id)?.lot;
        // A version 1 place says only where a card stands in the default queue: it keeps a lot another entry knows.
        if (place.lot !== undefined || known === undefined) upstream.set(id, place);
        else if (place.queue !== null) upstream.set(id, { lot: DEFAULT_ROADMAP_LOT_ID, queue: place.queue });
        else if (known === DEFAULT_ROADMAP_LOT_ID) upstream.set(id, { lot: known, queue: null });
      }
    }
    restored = restorePlaces(upstream, new Set(staying.flatMap((row) => [...readPlaces(row).keys()])));
    for (const row of [entry, ...later]) db.run("DELETE FROM roadmap_queue_outbox WHERE seq = ?", [row.seq]);
    dropped = later.length;
  });
  syncQueueReplacedTotal += restored;
  syncQueueRefusals.push({
    project_key: entry.project_key,
    mutation_id: entry.mutation_id,
    ...refusal,
    at: new Date().toISOString(),
  });
  if (syncQueueRefusals.length > QUEUE_REFUSALS_KEPT) syncQueueRefusals.shift();
  log.error(
    `roadmap sync: queue mutation ${entry.mutation_id} of ${entry.project_key} refused (${refusal.status} ${refusal.reason}${refusal.code ? ` ${refusal.code}` : ""}): ${refusal.message} -- ${restored} rank(s) restored to the upstream's, ${dropped} later mutation(s) of the project dropped, the local order is gone`
  );
}

/** Revision to quote for a lot of a project: 0 for one the upstream does not list, null before any pull page adopted a revision. */
function adoptedUpstreamQueueRev(projectKey: string, lotId: string): number | null {
  const row = db
    .query("SELECT rev FROM roadmap_queue_upstream WHERE project_key = ? AND lot_id = ?")
    .get(projectKey, lotId) as { rev: number } | null;
  if (row) return row.rev;
  return syncMetaGet("upstream_queue_revs_adopted") === "1" ? 0 : null;
}

const QUEUE_REFUSAL_REASONS = new Set([
  "queue_rev",
  "locked_upstream",
  "mutation_reused",
  "lot_mismatch",
  "lot_closed",
]);
/** Answers that say "not now", whatever the body: the gesture is kept and sent again. */
const QUEUE_DELTA_RETRY_STATUSES = new Set([408, 425, 429]);
/** Answers that concern the route or the replica's standing when no card is named, not the mutation. */
const QUEUE_DELTA_ROUTE_STATUSES = new Set([401, 403, 404]);

/** A failure to deliver a mutation that came with an HTTP answer. */
class QueueDeliveryError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * Last failure to deliver each project's mutation, with the cause it was
 * logged for: the status and the mutation id, never the message, whose body can
 * carry a timestamp or a request id that would make every pass a new line.
 */
const syncQueueDeltaFailures = new Map<string, { cause: string; message: string }>();
/** Terminal cards the content push of the running pass held back, per project, for a mutation sent and not answered. */
const syncQueueHeldTerminals = new Map<string, string[]>();
/**
 * Version 2 mutations answered a 400 that names neither a card nor an operation,
 * with the lot announcements counted then: an upstream that lost the lot
 * protocol answers the same way, so only a later announcement makes it final.
 */
const syncUnnamedRefusals = new Map<string, number>();

/** Version 3 entries last answered lot_conflict_full by the bound upstream. */
const fullConflictEntries = new Set<string>();
/** Version 3 entries by the refusals nothing here knows that they met in a row, and the pass their next send waits for. */
const lotSendDelays = new Map<string, { refusals: number; resumesAt: number }>();

/**
 * Takes in what an answer says about sending a version 3 entry again. A 4xx of unknown meaning blocks
 * nothing, yet repeating up to a whole envelope at every pass buys nothing: the delay grows to a cap. Any
 * other answer, and a restart, start it over. `named` is false for an answer that another broker may have
 * given.
 */
function noteLotAnswer(mutationId: string, status: number, body: unknown, named: boolean): void {
  const { code } = Object(body) as { code?: unknown };
  const full = named && code === "lot_conflict_full";
  if (full) fullConflictEntries.add(mutationId);
  else fullConflictEntries.delete(mutationId);
  // Another broker answering is the pause of the lots, which ends by itself.
  if (full || status < 400 || status >= 500 || code === "lot_broker_mismatch") {
    lotSendDelays.delete(mutationId);
    return;
  }
  const refusals = (lotSendDelays.get(mutationId)?.refusals ?? 0) + 1;
  lotSendDelays.set(mutationId, { refusals, resumesAt: syncPassNumber + lotSendDelayPasses(refusals) });
}

function noteQueueDeltaFailure(entry: QueueOutboxRow, error: unknown): void {
  const covered = readPlaces(entry);
  const held = (syncQueueHeldTerminals.get(entry.project_key) ?? []).filter((id) => covered.has(id));
  const message =
    (error instanceof Error ? error.message : String(error)) +
    (held.length > 0 ? `; terminal card(s) ${held.join(", ")} wait for it` : "");
  const cause = String(error instanceof QueueDeliveryError ? error.status : "transport");
  if (syncQueueDeltaFailures.get(entry.mutation_id)?.cause !== cause) {
    log.error(
      `roadmap sync: queue mutation of ${entry.project_key} not delivered, it stays in the journal: ${message}`,
      error
    );
  }
  syncQueueDeltaFailures.set(entry.mutation_id, { cause, message });
}

/** The entries no earlier entry of their project shares a lot with: only those can be sent. */
function queueHeads(entries: readonly QueueOutboxRow[]): QueueOutboxRow[] {
  const taken = new Map<string, Set<string>>();
  return entries.filter((entry) => {
    const lots = taken.get(entry.project_key) ?? new Set<string>();
    const free = !sharesLot(entry, lots);
    for (const lot of entryLots(entry)) lots.add(lot);
    taken.set(entry.project_key, lots);
    return free;
  });
}

/** The turn of each chain head: taken when first seen, and anew once sent. The lowest goes first. */
const queueTurns = new Map<string, number>();
let lastQueueTurn = 0;
let queueDeltasSent = 0;

/** The heads by turn, the projects taking one each in rotation: no chain and no project waits for ever. */
function headsByTurn(heads: readonly QueueOutboxRow[]): QueueOutboxRow[] {
  for (const { mutation_id } of heads) {
    if (!queueTurns.has(mutation_id)) queueTurns.set(mutation_id, ++lastQueueTurn);
  }
  const rounds = new Map<string, number>();
  return [...heads]
    .sort((a, b) => queueTurns.get(a.mutation_id)! - queueTurns.get(b.mutation_id)!)
    .map((entry) => {
      const round = rounds.get(entry.project_key) ?? 0;
      rounds.set(entry.project_key, round + 1);
      return { entry, round };
    })
    .sort((a, b) => a.round - b.round)
    .map(({ entry }) => entry);
}

/**
 * Sends the oldest pending mutation of each chain of dependent lots, after the
 * content push so that every card it names exists upstream. It never throws: a
 * failure to deliver one mutation (transport, 5xx, a refusal about the route or
 * a retry-later status) leaves its entry and its mutation id for the next pass
 * and must not take the lock relay, the context documents or the federation
 * down with it. A refusal about the mutation or a card removes the entry.
 */
async function syncQueueDeltaPass(): Promise<void> {
  const entries = allQueueEntries();
  const pending = new Set(entries.map((entry) => entry.mutation_id));
  for (const kept of [syncQueueDeltaFailures, syncUnnamedRefusals, lotSendDelays, fullConflictEntries, queueTurns]) {
    for (const mutationId of [...kept.keys()]) if (!pending.has(mutationId)) kept.delete(mutationId);
  }
  const heads = queueHeads(entries);
  const sentBefore = queueDeltasSent;
  for (const entry of LOT_OFFLINE_REPLICA ? headsByTurn(heads) : heads) {
    // An entry held back before any request costs the pass nothing and keeps its turn.
    if (LOT_OFFLINE_REPLICA && queueDeltasSent - sentBefore >= SYNC_QUEUE_DELTAS_MAX) break;
    // Waiting out its delay, the entry keeps the failure shown for it.
    if ((lotSendDelays.get(entry.mutation_id)?.resumesAt ?? 0) > syncPassNumber) continue;
    try {
      await sendQueueMutation(entry);
      syncQueueDeltaFailures.delete(entry.mutation_id);
    } catch (error) {
      noteQueueDeltaFailure(entry, error);
    }
  }
}

// --- The resolutions a replica relays: the upstream alone settles a lot conflict ---

/** The upstream refusals a decision cannot outlive: sending it again would bring the same answer. */
const LOT_RESOLUTION_FINAL_REFUSALS: ReadonlySet<unknown> = new Set<RoadmapLotResolutionRefusalCode>([
  "lot_resolution_too_large",
  "lot_resolution_invalid",
  "lot_resolution_reused",
  "lot_resolution_stale",
  "lot_resolution_blocked",
  "lot_directive",
  "lot_conflict_unknown",
  "lot_conflict_merged",
  "lot_conflict_stale",
  "lot_conflict_too_wide",
]);

/** The pending resolutions already logged as undelivered: a pass every few seconds would log them all day. */
const undeliveredResolutions = new Set<string>();

interface PendingResolutionRow {
  resolution_id: string;
  conflict_id: string;
  decision: string;
}

/**
 * Relays each decision recorded here to the bound upstream. A settled one leaves, the pull then showing its
 * conflict closed; one the upstream neither takes nor refuses for good stays, to leave again unchanged.
 */
async function syncLotResolutionPass(): Promise<void> {
  if (!LOT_OFFLINE_REPLICA || lotPlacesWithheld()) return;
  const target = expectedUpstream();
  if (target.expected_broker_id === undefined) return;
  const pending = db
    .query(
      `SELECT resolution_id, conflict_id, decision FROM roadmap_lot_pending_resolutions
        WHERE refused IS NULL ORDER BY rowid`
    )
    .all() as PendingResolutionRow[];
  for (const row of pending) {
    try {
      await sendLotResolution(row, target);
      undeliveredResolutions.delete(row.resolution_id);
    } catch (error) {
      if (undeliveredResolutions.has(row.resolution_id)) continue;
      undeliveredResolutions.add(row.resolution_id);
      log.warn(`roadmap sync: lot resolution ${row.resolution_id} not delivered, it stays pending`, error);
    }
  }
}

/** Throws when the decision stays pending. */
async function sendLotResolution(row: PendingResolutionRow, target: { expected_broker_id?: string }): Promise<void> {
  const request = { replica_id: REPLICA_ID, ...target, lot_resolution: JSON.parse(row.decision) as object };
  const res = await upstreamPost<unknown>("/roadmap/sync/resolve-relayed", request);
  const answer = Object(res.body) as Partial<Record<"resolution_id" | "conflict_id" | "outcome" | "code", unknown>>;
  const refuse = (code: unknown): void => {
    db.run("UPDATE roadmap_lot_pending_resolutions SET refused = ? WHERE resolution_id = ?", [
      code as RoadmapLotResolutionRefusalCode,
      row.resolution_id,
    ]);
    log.warn(`roadmap sync: lot resolution ${row.resolution_id} refused by the upstream (${res.status} ${code})`);
  };
  // A 413 is answered before the body is read, so it names no broker.
  if (res.status === 413) return refuse("lot_resolution_too_large");
  if (answersFor(request, res.body)) {
    const settled =
      answer.outcome === "resolved" &&
      answer.resolution_id === row.resolution_id &&
      answer.conflict_id === row.conflict_id;
    if (res.status === 200 && settled) {
      db.run("DELETE FROM roadmap_lot_pending_resolutions WHERE resolution_id = ?", [row.resolution_id]);
      log.info(`roadmap sync: lot resolution ${row.resolution_id} settled by the upstream`);
      return;
    }
    if (res.status < 500 && LOT_RESOLUTION_FINAL_REFUSALS.has(answer.code)) return refuse(answer.code);
  }
  throw new Error(`resolve-relayed answered ${res.status}`);
}

// --- The facts this replica wrote, handed to the upstream in the order it wrote them ---

/** What a batch of own facts weighs at most; a fact past it still travels, alone. */
const LOT_FACTS_SENT_BYTES = 2 * 1024 * 1024;

/** The lots whose facts the upstream did not take at the last attempt, said once each until a batch is taken. */
const stuckLotFacts = new Set<string>();

function noteLotFactsStuck(lotId: string, why: string, error?: unknown): void {
  if (stuckLotFacts.has(lotId)) return;
  stuckLotFacts.add(lotId);
  log.warn(`roadmap sync: lot facts of lot ${lotId} not taken by the upstream (${why}), they go again`, error);
}

const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Sends the facts written here, oldest first, to the bound upstream. The sent cursor passes a batch only on a
 * receipt of the bound broker that places each of its facts: accepted, replayed, or held there with another
 * content, which the upstream settles as a conflict. A fact refused for good holds the cursor in front of it.
 */
async function syncLotFactPass(): Promise<void> {
  if (!LOT_OFFLINE_REPLICA || lotPlacesWithheld()) return;
  const target = expectedUpstream();
  if (target.expected_broker_id === undefined) return;
  drainLotPendingFacts();
  const since = parseInt(syncMetaGet("lot_facts_sent_seq") ?? "0", 10);
  const waiting = db
    .query("SELECT * FROM roadmap_lot_facts WHERE written_here = 1 AND seq > ? ORDER BY seq LIMIT ?")
    .all(since, LOT_FACT_BATCH_MAX) as LotFactRow[];
  const held = new Set(waiting.map((row) => row.fact_id));
  for (const id of refusedLotFacts.keys()) if (!held.has(id)) refusedLotFacts.delete(id);
  const batch: { seq: number; fact: LotFact }[] = [];
  let bytes = 0;
  for (const row of waiting) {
    const fact = refusedLotFacts.has(row.fact_id) ? null : storedLotFact(row);
    if (fact === null) break;
    const size = Buffer.byteLength(JSON.stringify(fact), "utf8");
    if (batch.length > 0 && bytes + size > LOT_FACTS_SENT_BYTES) break;
    batch.push({ seq: row.seq, fact });
    bytes += size;
  }
  if (batch.length === 0) return;
  const request = { replica_id: REPLICA_ID, ...target, facts: batch.map((sent) => sent.fact) };
  let res: { status: number; body: unknown };
  try {
    res = await upstreamPost<unknown>("/roadmap/sync/push", request);
  } catch (error) {
    return noteLotFactsStuck(batch[0]!.fact.lot_id, "no answer", error);
  }
  const answer = Object(res.body) as Record<"accepted" | "replayed" | "diverged" | "code" | "fact_index", unknown>;
  if (res.status === 200 && answersFor(request, answer)) {
    const diverged = listed(answer.diverged).map((entry) => Object(entry).fact_id as unknown);
    const placed = new Set([...listed(answer.accepted), ...listed(answer.replayed), ...diverged]);
    if (!batch.every(({ fact }) => placed.has(fact.fact_id))) {
      return noteLotFactsStuck(batch[0]!.fact.lot_id, "its receipt leaves a fact out");
    }
    for (const id of diverged) log.warn(`roadmap sync: lot fact ${String(id)} is held upstream with another content, the upstream settles it`);
    syncMetaSet("lot_facts_sent_seq", String(batch.at(-1)!.seq));
    stuckLotFacts.clear();
    return;
  }
  const refused = typeof answer.fact_index === "number" ? batch[answer.fact_index] : undefined;
  if (
    res.status === 400 &&
    refused !== undefined &&
    answersFor(request, answer) &&
    (answer.code === "lot_fact_invalid" || answer.code === "lot_fact_origin")
  ) {
    refusedLotFacts.set(refused.fact.fact_id, answer.code);
    log.error(`roadmap sync: the upstream refused lot fact ${refused.fact.fact_id} (${answer.code}), it and the facts behind it stay here`);
    return;
  }
  noteLotFactsStuck((refused ?? batch[0]!).fact.lot_id, `answered ${res.status} ${String(answer.code ?? "")}`.trim());
}

// --- Bounds and answers of the entries of a replica with offline lots ---

const blockedEntryMessage = (entry: QueueOutboxRow, code: RoadmapQueueBlockCode): string =>
  `queue mutation ${entry.mutation_id} is blocked (${code}), it stays in the journal with what waits behind it`;

/** Holds an entry back for good: its gestures, its proposal and the rows stay as they are. */
function blockQueueEntry(entry: QueueOutboxRow, code: RoadmapQueueBlockCode): never {
  db.run("UPDATE roadmap_queue_outbox SET blocked = ? WHERE seq = ?", [code, entry.seq]);
  log.error(`roadmap sync: ${blockedEntryMessage(entry, code)}`);
  throw new QueueDeliveryError(blockedEntryMessage(entry, code), 0);
}

/** What every queue mutation carries to the upstream, whatever its version. */
const queueEnvelope = (projectKey: string, mutationId: string, target: object) => ({
  replica_id: REPLICA_ID,
  project_key: projectKey,
  mutation_id: mutationId,
  ...target,
});

/** The body of a version 3 mutation, as it is sent and as it is measured. */
const lotMutationBody = (envelope: object, delta: AutonomousDelta) => ({
  ...envelope,
  version: 3,
  lots: wireDeltaLots(delta),
  meta: delta.meta,
  ops: delta.ops,
});

/** Why an entry cannot travel as it stands: past a bound, the upstream would refuse it at every pass. */
function queueBoundRefusal(
  projectKey: string,
  body: object,
  delta: AutonomousDelta | null
): LotBoundRefusal | null {
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > LOT_DELTA_BODY_MAX) return "lot_delta_too_large";
  if (delta === null) return null;
  const parsed = parseAutonomousDelta(wireDeltaLots(delta), delta.meta, delta.ops);
  if (!parsed.ok) return parsed.code === "too_large" ? "lot_delta_too_large" : "lot_delta_invalid";
  const text = canonicalAutonomousDelta(projectKey, parsed.delta);
  return Buffer.byteLength(text, "utf8") > LOT_DELTA_TEXT_MAX ? "lot_delta_too_large" : null;
}

/** The refusals of a version 3 envelope that sending it again would only repeat. */
const LOT_BLOCKING_REFUSALS: ReadonlySet<unknown> = new Set<RoadmapQueueBlockCode>([
  "lot_delta_invalid",
  "lot_delta_too_large",
  "lot_directive",
  "lot_unknown_card",
  "lot_conflict_too_wide",
]);

/** Settles the answer to a version 3 entry. No answer drops a gesture: it is taken upstream, or stays here. */
function settleLotAnswer(entry: QueueOutboxRow, delta: AutonomousDelta, res: { status: number; body: unknown }): void {
  const named = delta.lots.map((lot) => lot.lot_id);
  if (res.status === 200) {
    if ((Object(res.body) as { mutation_id?: unknown }).mutation_id !== entry.mutation_id) {
      throw new QueueDeliveryError(`queue-delta for mutation ${entry.mutation_id} answered another mutation`, res.status);
    }
    const read = readLotMutationReceipt(res.body, entry.mutation_id, named, delta.default_queue !== null);
    const refusal = read.ok ? lotFieldsRefusal(read.receipt.items, true) : read.error;
    if (!read.ok || refusal !== null) {
      // The upstream replays the receipt it stored, so sending again would only bring the same one.
      log.warn(`roadmap sync: receipt of mutation ${entry.mutation_id} cannot be read: ${refusal}`);
      blockQueueEntry(entry, "receipt_unreadable");
    }
    if (read.receipt.conflict_id !== null) holdLotsInConflict(entry, named, read.receipt.conflict_id);
    else applyLotMutationAck(entry, read.receipt);
    return;
  }
  const { code, reason } = Object(res.body) as { code?: unknown; reason?: unknown };
  if (res.status === 409 && reason === "mutation_reused") blockQueueEntry(entry, reason);
  if ((res.status === 400 || res.status === 404) && LOT_BLOCKING_REFUSALS.has(code)) {
    blockQueueEntry(entry, code as RoadmapQueueBlockCode);
  }
  const full = code === "lot_conflict_full" ? " lot_conflict_full" : "";
  throw new QueueDeliveryError(
    `queue-delta for mutation ${entry.mutation_id} answered ${res.status}${full}, it stays in the journal`,
    res.status
  );
}

/** The upstream took the mutation into a conflict: the proposals stay, held by it, and the entry leaves. */
function holdLotsInConflict(entry: QueueOutboxRow, lotIds: readonly string[], conflictId: string): void {
  withApplying(() => {
    for (const lotId of lotIds) {
      db.run("UPDATE roadmap_lot_sync_state SET conflict_id = ? WHERE project_key = ? AND lot_id = ?", [
        conflictId,
        entry.project_key,
        lotId,
      ]);
    }
    db.run("DELETE FROM roadmap_queue_outbox WHERE seq = ?", [entry.seq]);
    // The ranks the pull set aside in the entry leave with it.
    restartUpstreamPull(`mutation ${entry.mutation_id} joined lot conflict ${conflictId}`);
  });
}

/**
 * The upstream took the mutation: each lot it wrote takes the accepted state as base, the entries written
 * on top are rewritten over it, and the rows show what those leave pending. A lot nothing waits on is clean
 * again. An entry that does not replay is blocked, and its lots and those behind it keep their proposals
 * and rows. The pull starts over for what was set aside while the lots were held.
 */
function applyLotMutationAck(entry: QueueOutboxRow, receipt: LotMutationReceipt): void {
  const projectKey = entry.project_key;
  withApplying(() => {
    const accepted = new Map(
      [...receipt.accepted].map(([lot_id, { upstream_rev, snapshot }]) => [
        lot_id,
        { upstream_rev, snapshot: { ...snapshot, created_by: localAuthor(snapshot.created_by) } },
      ])
    );
    const later = dependentEntries(entry).filter((row) => row.version === 3);
    const { rebased, failed, stuck, proposals } = rebaseLotDeltas(
      accepted,
      later.map((row) => ({ delta: pendingLotDelta(row), blocked: row.blocked !== null })),
      receipt.default_queue_rev
    );
    rebased.forEach((delta, index) => {
      if (delta === null) return;
      db.run("UPDATE roadmap_queue_outbox SET bases = ?, expected_queue_rev = ? WHERE seq = ?", [
        JSON.stringify(delta.lots),
        delta.default_queue?.expected_queue_rev ?? null,
        later[index]!.seq,
      ]);
    });
    for (const row of failed.map((index) => later[index]!)) {
      db.run("UPDATE roadmap_queue_outbox SET blocked = 'replay_failed' WHERE seq = ?", [row.seq]);
      log.error(`roadmap sync: ${blockedEntryMessage(row, "replay_failed")}`);
    }
    db.run("DELETE FROM roadmap_queue_outbox WHERE seq = ?", [entry.seq]);

    const shown: [string, LotSnapshot][] = [];
    for (const lotId of new Set([...accepted.keys(), ...proposals.keys()])) {
      const state = readLotSyncState(projectKey, lotId);
      const taken = accepted.get(lotId);
      const pending = stuck.has(lotId) ? state.local : proposals.get(lotId) ?? null;
      const next = taken ? adoptAck(state, taken, pending) : { ...state, local: pending };
      const base = next.base?.kind === "known" ? next.base : null;
      if (taken && base) advanceCardLotBases(projectKey, lotId, state.base, base);
      db.run(
        `UPDATE roadmap_lot_sync_state SET upstream_rev = COALESCE(?, upstream_rev), base = ?, local_state = ?,
           remote_state = ? WHERE project_key = ? AND lot_id = ?`,
        [
          taken ? base!.upstream_rev : null,
          next.base && JSON.stringify(next.base),
          next.local && JSON.stringify(next.local),
          next.remote && JSON.stringify(next.remote),
          projectKey,
          lotId,
        ]
      );
      const rows = next.local ?? base?.snapshot;
      if (!stuck.has(lotId) && rows) shown.push([lotId, rows]);
    }

    loadHeldLots();
    const upstreamAfter = readPlaces(entry);
    for (const item of receipt.items) {
      const row = getRoadmapRow(item.id);
      const rank = upstreamRank(item);
      if (!row || row.project_key !== projectKey || (rank !== null && !isValidQueueRank(rank))) continue;
      const lot = storedNullableText(item.lot_id);
      upstreamAfter.set(item.id, { lot, queue: rank });
      // A card closed here, whose closure is still on its way, takes no rank back.
      const here = queueForStatus(row.status as RoadmapStatus, rank);
      placeAnsweredCard(row, { lot_id: lotForRank(lot, here), queue: here });
    }
    writeLotRows(projectKey, shown);
    for (const row of queueEntries(projectKey)) if (row.seq > entry.seq) inheritPlaces(row, upstreamAfter);
    restartUpstreamPull(`mutation ${entry.mutation_id} was acknowledged`);
  });
}

/** Writes lots and the places of their cards as given; a card another lot holds stays there, no directive enters one. */
function writeLotRows(projectKey: string, lots: readonly [string, LotSnapshot][]): void {
  // Every departure first, so that a card passing between two of these lots is held by neither.
  for (const [lotId, snapshot] of lots) {
    db.run("UPDATE roadmap_lots SET name = ?, color = ?, closed_at = ? WHERE project_key = ? AND id = ?", [
      snapshot.name,
      snapshot.color,
      snapshot.closed_at,
      projectKey,
      lotId,
    ]);
    const members = new Set(snapshot.members);
    const held = db
      .query("SELECT id FROM roadmap_items WHERE project_key = ? AND lot_id = ?")
      .all(projectKey, lotId) as { id: string }[];
    for (const { id } of held) {
      if (!members.has(id)) db.run("UPDATE roadmap_items SET lot_id = NULL, queue = NULL WHERE id = ?", [id]);
    }
  }
  for (const [lotId, snapshot] of lots) {
    const ranks = wavesToRanks(snapshot.waves.map((wave) => [...wave]));
    for (const id of snapshot.members) {
      const row = getRoadmapRow(id);
      if (!row || row.project_key !== projectKey || (row.kind === "directive" && row.lot_id !== lotId)) continue;
      if (row.lot_id !== null && row.lot_id !== lotId && heldLots.has(lotRefKey(projectKey, row.lot_id))) continue;
      const rank = queueForStatus(row.status as RoadmapStatus, ranks.get(id) ?? null);
      db.run("UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", [lotId, rank, id]);
    }
  }
}

// Throws for retryable non-delivery or a visible hold; returns after an ack, a handled refusal, or a transient local wait.
async function sendQueueMutation(head: QueueOutboxRow): Promise<void> {
  // The pass read its heads before sending another one: a gesture journaled
  // since is in the row, not in the copy.
  const entry = db.query("SELECT * FROM roadmap_queue_outbox WHERE seq = ?").get(head.seq) as QueueOutboxRow | null;
  if (entry === null) return;
  if (entry.blocked !== null) throw new QueueDeliveryError(blockedEntryMessage(entry, entry.blocked), 0);
  // Without offline lots a version 3 entry stays: sent or refused as a version 2 envelope, its gestures would be lost.
  if (entry.version === 3 && !LOT_OFFLINE_REPLICA) return;
  // Its acknowledgement writes places, and a refusal restores them.
  if (LOT_OFFLINE_REPLICA && lotPlacesWithheld()) {
    throw new QueueDeliveryError("held: the upstream is not the one the lots here were read from", 0);
  }
  if (entry.version === 3 && syncMetaGet("lot_upstream_broker_id") === null) {
    throw new QueueDeliveryError("held: the upstream does not take offline lots", 0);
  }
  const byLot = entry.version !== 1;
  // Sent or not: an upstream without the protocol would answer 400 to it, and a
  // sent envelope is never rewritten as version 1.
  if (byLot && syncMetaGet("upstream_lot_protocol") !== "2") {
    throw new QueueDeliveryError("held: the upstream does not announce the multi-lot queue", 0);
  }
  const delta = entry.version === 3 ? pendingLotDelta(entry) : null;
  const ops = JSON.parse(entry.ops) as QueueDeltaOp[] | LotQueueDeltaOp[];
  let expected = entry.expected_queue_rev;
  let expectedByLot = entry.expected_lot_revs;
  if (entry.sent_at === null) {
    const named = byLot ? lotQueueDeltaCardIds(ops as LotQueueDeltaOp[]) : queueDeltaCardIds(ops as QueueDeltaOp[]);
    const unpushed = named.find((id) => getRoadmapRow(id)?.sync_base_rev === null);
    const refused = unpushed === undefined ? undefined : syncRefusedPushes.get(unpushed);
    if (unpushed !== undefined && refused) {
      const said = delta === null ? `: ${refused.message}` : "";
      throw new QueueDeliveryError(`the mutation waits for card ${unpushed}, which the upstream refuses to take${said}`, 0);
    }
    // A version 3 entry quotes the revision of its gesture, so it waits for none of this pull.
    if (delta === null && queueRevsDoubt !== null) {
      throw new QueueDeliveryError(`held: upstream queue revisions not adopted this pass (${queueRevsDoubt})`, 0);
    }
    if (unpushed !== undefined) return;
    if (delta === null) {
      if (queueRevStaleProjects.has(entry.project_key)) return;
      const revs: [string, number][] = [];
      for (const lot of entryLots(entry)) {
        const rev = adoptedUpstreamQueueRev(entry.project_key, lot);
        if (rev === null) return;
        revs.push([lot, rev]);
      }
      if (byLot) expectedByLot = JSON.stringify(Object.fromEntries(revs));
      else expected = revs[0]![1];
    }
  }
  const target = expectedUpstream();
  const envelope = queueEnvelope(entry.project_key, entry.mutation_id, target);
  const lotRevs = byLot && delta === null ? (JSON.parse(expectedByLot!) as Record<string, number>) : {};
  const body =
    delta !== null
      ? lotMutationBody(envelope, delta)
      : byLot
        ? {
            ...envelope,
            version: 2,
            lots: entryLots(entry).map((lot_id) => ({ lot_id, expected_queue_rev: lotRevs[lot_id] })),
            ops,
          }
        : { ...envelope, expected_queue_rev: expected, ops };
  if (LOT_OFFLINE_REPLICA) {
    const refusal = queueBoundRefusal(entry.project_key, body, delta);
    if (refusal !== null) blockQueueEntry(entry, refusal);
  }
  if (entry.sent_at === null) {
    db.run(
      "UPDATE roadmap_queue_outbox SET expected_queue_rev = ?, expected_lot_revs = ?, sent_at = datetime('now') WHERE seq = ?",
      [expected, expectedByLot, entry.seq]
    );
  }
  queueDeltasSent += 1;
  queueTurns.set(entry.mutation_id, ++lastQueueTurn);
  const res = await upstreamPost<
    RoadmapQueueDeltaResponse | (Partial<RoadmapLotQueueDeltaConflict> & { error?: string; op_index?: number }) | null
  >("/roadmap/sync/queue-delta", body);
  if (delta !== null) noteLotAnswer(entry.mutation_id, res.status, res.body, answersFor(target, res.body));
  // The upstream refuses an oversize body unread, so that answer names no broker.
  if (LOT_OFFLINE_REPLICA && res.status === 413) blockQueueEntry(entry, "lot_delta_too_large");
  if (res.status < 500 && !answersFor(target, res.body)) {
    // A version 3 failure shows in the status, which quotes no upstream text.
    const said = delta === null ? `: ${upstreamErrorText(res.body)}` : "";
    throw new QueueDeliveryError(
      `queue-delta for mutation ${entry.mutation_id}: held, the answer (${res.status}) does not name the upstream the lots here were read from${said}`,
      res.status
    );
  }
  if (delta !== null) return settleLotAnswer(entry, delta, res);
  if (res.status === 200) {
    const answer = res.body as RoadmapQueueDeltaResponse | null;
    if (!answer || !Array.isArray(answer.items) || answer.mutation_id !== entry.mutation_id) {
      throw new QueueDeliveryError(
        `queue-delta for mutation ${entry.mutation_id} answered 200 with a body that is not its receipt`,
        res.status
      );
    }
    applyQueueDeltaAck(entry, answer);
    return;
  }
  const failure = res.body as
    | { error?: string; reason?: string; item_id?: string; op_index?: number; code?: unknown }
    | null;
  const itemId = typeof failure?.item_id === "string" ? failure.item_id : undefined;
  const message = `queue-delta refused (${res.status}) for mutation ${entry.mutation_id}: ${upstreamErrorText(res.body)}`;
  if (
    res.status >= 500 ||
    res.status < 400 ||
    QUEUE_DELTA_RETRY_STATUSES.has(res.status) ||
    (itemId === undefined && QUEUE_DELTA_ROUTE_STATUSES.has(res.status))
  ) {
    throw new QueueDeliveryError(message, res.status);
  }
  if (byLot && res.status === 400 && itemId === undefined && failure?.op_index === undefined) {
    const announced = syncUnnamedRefusals.get(entry.mutation_id);
    if (announced === undefined || announced >= lotAnnouncements) {
      syncUnnamedRefusals.set(entry.mutation_id, announced ?? lotAnnouncements);
      throw new QueueDeliveryError(message, res.status);
    }
  }
  const reason: RoadmapQueueOutboxRefusal["reason"] =
    res.status === 409
      ? QUEUE_REFUSAL_REASONS.has(failure?.reason ?? "")
        ? (failure!.reason as RoadmapLotQueueDeltaConflict["reason"])
        : "invalid"
      : res.status === 404
        ? "not_found"
        : res.status === 403
          ? "forbidden"
          : "invalid";
  applyQueueDeltaRefusal(entry, {
    reason,
    status: res.status,
    message: upstreamErrorText(res.body),
    ...(itemId === undefined ? {} : { item_id: itemId }),
    ...(failure?.code === "lot_directive" ? { code: failure.code } : {}),
  });
}

async function syncPushPass(): Promise<void> {
  // A refusal is measured on a card in a given state: a card that stopped being
  // pending -- resolved, deleted, overwritten by the upstream -- or that has
  // been edited since is not refused any more, and goes back in the queue.
  for (const [id, refusal] of [...syncRefusedPushes]) {
    const current = db
      .query(`SELECT content_rev FROM roadmap_items WHERE id = ? AND ${SYNC_PENDING_PUSH_WHERE}`)
      .get(id) as { content_rev: number } | null;
    if (!current || current.content_rev !== refusal.contentRev) clearRefusedPush(id);
  }
  // The batch is ordered by content_rev and capped, so rows the upstream keeps
  // refusing sit at its head for good: a batch's worth of them would be a wall
  // nothing written afterwards ever gets past. They are skipped by id, and
  // re-offered every SYNC_REFUSED_RETRY_PASSES passes -- a refusal can outlive
  // its cause (a validation the upstream loosened, a card the operator fixed
  // through another route), so it must never become permanent silence.
  syncPassNumber += 1;
  const retryRefused = syncRefusedPushes.size > 0 && syncPassNumber % SYNC_REFUSED_RETRY_PASSES === 0;
  const refused = [...syncRefusedPushes.keys()];
  // With offline lots the paged read never meets a refused card: a retry pass reads those apart.
  const skipped = retryRefused && !LOT_OFFLINE_REPLICA ? [] : refused;
  const skipClause =
    skipped.length > 0 ? ` AND id NOT IN (${skipped.map(() => "?").join(", ")})` : "";
  syncQueueHeldTerminals.clear();
  const coveredByQueueMutation = queueCoveredCards();
  const projectsWithQueueMutation = new Set(
    (db.query("SELECT DISTINCT project_key FROM roadmap_queue_outbox").all() as { project_key: string }[]).map(
      (entry) => entry.project_key
    )
  );
  const behindSentMutation = cardsBehindSentMutations();
  const aheadOfLotEntry = terminalsAheadOfLotEntries();
  const page = db.query(
    `SELECT id, project_key, status, lot_id, sync_base_rev, content_rev FROM roadmap_items
      WHERE ${SYNC_PENDING_PUSH_WHERE}${skipClause} AND (content_rev, id) > (?, ?) ORDER BY content_rev, id LIMIT ?`
  );
  const pages = LOT_OFFLINE_REPLICA ? SYNC_PUSH_PAGES_MAX : 1;
  const leaving: string[] = [];
  const take = (card: PushCandidate): void => {
    const terminal = isTerminalStatus(card.status as RoadmapStatus);
    // The upstream clears the rank of a terminal card, which moves the revision a
    // sent mutation quotes: its retry would meet a 409 and lose the gesture. A lot
    // entry not sent yet would likewise find its waves changed on both sides. A
    // card the upstream has never seen goes anyway, the mutation waits for it.
    if (terminal && card.sync_base_rev !== null && (behindSentMutation.has(card.id) || aheadOfLotEntry(card))) {
      syncQueueHeldTerminals.set(card.project_key, [...(syncQueueHeldTerminals.get(card.project_key) ?? []), card.id]);
    } else leaving.push(card.id);
  };
  // Out of the room of this batch, and through a position of their own when more wait than it holds.
  if (LOT_OFFLINE_REPLICA && retryRefused) {
    const retried = db
      .query(
        `SELECT id, project_key, status, lot_id, sync_base_rev, content_rev FROM roadmap_items
          WHERE ${SYNC_PENDING_PUSH_WHERE} AND id IN (SELECT value FROM json_each(?)) AND (content_rev, id) > (?, ?)
          ORDER BY content_rev, id LIMIT ?`
      )
      .all(JSON.stringify(refused), refusedCursor.content_rev, refusedCursor.id, SYNC_PUSH_BATCH + 1) as PushCandidate[];
    refusedCursor = retried.length > SYNC_PUSH_BATCH ? retried[SYNC_PUSH_BATCH - 1]! : PUSH_START;
    retried.slice(0, SYNC_PUSH_BATCH).forEach(take);
  }
  let after = pushCursor;
  let exhausted = false;
  for (let read = 0; read < pages && !exhausted && leaving.length < SYNC_PUSH_BATCH; read++) {
    const candidates = page.all(...skipped, after.content_rev, after.id, SYNC_PUSH_PAGE) as PushCandidate[];
    exhausted = candidates.length < SYNC_PUSH_PAGE;
    for (const card of candidates) {
      // The cards past a full batch are for the next pass to read.
      if (leaving.length === SYNC_PUSH_BATCH) {
        exhausted = false;
        break;
      }
      after = card;
      take(card);
    }
  }
  const rows = db
    .query("SELECT * FROM roadmap_items WHERE id IN (SELECT value FROM json_each(?)) ORDER BY content_rev, id")
    .all(JSON.stringify(leaving)) as RoadmapRow[];
  for (const row of rows) {
    const terminal = isTerminalStatus(row.status as RoadmapStatus);
    const content = pickSyncContent(rowToRoadmapItem(row));
    // Read BEFORE the round-trip: a local edit landing while the request is in
    // flight must leave the card dirty, so it departs again on the next pass.
    // The rank is read with the content because a rank move never versions it.
    const sentContentRev = row.content_rev;
    const sentQueue = row.queue;
    const item: RoadmapSyncPushItem = {
      id: row.id,
      project_key: row.project_key,
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      // Named explicitly, never by the spread below: `queue` is outside the
      // content pick-list on purpose (see RoadmapSyncPushItem). A rank travels by
      // a queue mutation, so only a terminal card (its rank is cleared) carries
      // the key, unless a pending mutation covers it.
      ...(!terminal || coveredByQueueMutation.has(row.id) ? {} : { queue: row.queue }),
      content_updated_at: row.content_updated_at,
      // Spread of a pick-list result, whose type is exactly the fifteen
      // content fields -- no table column can ride along.
      ...content,
    };
    const lotBase = frozenCardLotBase(row.id);
    const res = await upstreamPost<RoadmapSyncPushResponse | RoadmapSyncPushConflict>(
      "/roadmap/sync/push",
      { replica_id: REPLICA_ID, item, expected_content_rev: row.sync_base_rev, ...(lotBase ? { lot_base: lotBase } : {}) }
    );
    if (res.status === 200) {
      clearRefusedPush(row.id);
      // A terminal card has its rank cleared upstream, covered by a mutation or
      // not, which moves the revision that mutation was to quote; the next pull
      // adopts the new one.
      if (terminal && projectsWithQueueMutation.has(row.project_key)) {
        queueRevStaleProjects.add(row.project_key);
      }
      const rankSent = item.queue !== undefined;
      const accepted = res.body as RoadmapSyncPushResponse;
      withApplying(() => {
        db.run(
          `UPDATE roadmap_items SET sync_base_rev = ?, sync_base = ?,
             sync_dirty = CASE WHEN content_rev = ?${rankSent ? " AND queue IS ?" : ""} THEN 0 ELSE sync_dirty END
           WHERE id = ?`,
          [accepted.content_rev, JSON.stringify(content), sentContentRev, ...(rankSent ? [sentQueue] : []), row.id]
        );
        const current = getRoadmapRow(row.id);
        if (rankSent && current !== null && current.queue !== sentQueue) pushedQueueEcho.set(row.id, sentQueue);
        else pushedQueueEcho.delete(row.id);
        if (lotBase) settleCardLotBases(row.project_key, row.id, lotBase, accepted.lot_base);
      });
      continue;
    }
    if (res.status === 409) {
      clearRefusedPush(row.id);
      const conflict = res.body as RoadmapSyncPushConflict;
      // An upstream that does not send a reason says nothing beyond the 409;
      // 'content' is the safest reading of it, since it never widens the
      // auto-resolution.
      recordPushDivergence(row, conflict?.item ?? null, conflict?.reason ?? "content");
      continue;
    }
    const message = `push refused (${res.status}) for card ${row.id}: ${upstreamErrorText(res.body)}`;
    // 4xx: the upstream understood and said no. Only a 5xx or a transport
    // failure means "ask again later", and only those may fail the pass and
    // move the online state.
    if (res.status >= 400 && res.status < 500) {
      noteRefusedPush(row.id, sentContentRev, message);
      continue;
    }
    throw new Error(message);
  }
  // Moved once the pass went through, so that what a failed one did not send is read again.
  if (LOT_OFFLINE_REPLICA) pushCursor = exhausted ? PUSH_START : after;
}

async function syncContextDocumentPushPass(): Promise<void> {
  const rows = db
    .query(
      "SELECT id FROM roadmap_context_documents WHERE sync_dirty = 1 ORDER BY sync_rev LIMIT ?",
    )
    .all(SYNC_PUSH_BATCH) as { id: string }[];
  for (const row of rows) {
    const document = getRoadmapContextDocumentSyncRow(row.id);
    if (!document) continue;
    const sentRev = document.sync_rev;
    const res = await upstreamPost<RoadmapContextDocumentSyncPushResponse>(
      "/roadmap/context-document/sync/push",
      { replica_id: REPLICA_ID, document },
    );
    if (res.status === 200) {
      db.run(
        "UPDATE roadmap_context_documents SET sync_dirty = CASE WHEN sync_rev = ? THEN 0 ELSE sync_dirty END WHERE id = ?",
        [sentRev, document.id],
      );
      continue;
    }
    const message = `context document push refused (${res.status}) for document ${document.id}: ${upstreamErrorText(res.body)}`;
    if (res.status >= 400 && res.status < 500) {
      log.error(message);
      continue;
    }
    throw new Error(message);
  }
}

/** The lot base a card's pending change of work goes with, under offline lots. */
function frozenCardLotBase(cardId: string): RoadmapSyncLotBase | undefined {
  if (!LOT_OFFLINE_REPLICA) return undefined;
  const frozen = db.query("SELECT lot_id, base FROM roadmap_card_lot_bases WHERE card_id = ?").get(cardId) as
    | { lot_id: string; base: string | null }
    | null;
  return frozen ? { lot_id: frozen.lot_id, base: frozen.base === null ? null : (JSON.parse(frozen.base) as LotBase) } : undefined;
}

/** Bases a frozen card base may be carried across: the same structure, or both a lot the upstream does not know yet. */
function sameLotBase(lotId: string, a: LotBase | null, b: LotBase | null): boolean {
  if (a?.kind === "new" || b?.kind === "new") return a?.kind === b?.kind;
  return b?.kind === "known" && lotStructureHolds(lotId, a, lotId, b.snapshot);
}

/**
 * The upstream took a gesture of this replica on a lot: the cards still pending over the base it held before
 * now stand over the one it holds after, so that this replica's own changes never conflict with each other.
 */
function advanceCardLotBases(projectKey: string, lotId: string, before: LotBase | null, after: LotBase): void {
  const rows = db
    .query("SELECT card_id, base FROM roadmap_card_lot_bases WHERE project_key = ? AND lot_id = ?")
    .all(projectKey, lotId) as { card_id: string; base: string | null }[];
  for (const row of rows) {
    const frozen = row.base === null ? null : (JSON.parse(row.base) as LotBase);
    if (sameLotBase(lotId, frozen, before)) {
      db.run("UPDATE roadmap_card_lot_bases SET base = ? WHERE card_id = ?", [JSON.stringify(after), row.card_id]);
    }
  }
}

/** After an accepted push: the lot it answered with carries the other pending cards, and a clean card keeps no base. */
function settleCardLotBases(projectKey: string, cardId: string, sent: RoadmapSyncLotBase, answered: unknown): void {
  const lot = Object(answered) as { lot_id?: unknown; base?: unknown };
  if (lot.lot_id === sent.lot_id && !lotPlacesWithheld()) {
    try {
      const after = canonicalLotBase(lot.base);
      if (after?.kind === "known") advanceCardLotBases(projectKey, sent.lot_id, sent.base, after);
    } catch (e) {
      log.warn(`roadmap sync: the upstream answered card ${cardId} with an unreadable lot base, none carried`, e);
    }
  }
  db.run(
    "DELETE FROM roadmap_card_lot_bases WHERE card_id = ? AND EXISTS (SELECT 1 FROM roadmap_items WHERE id = ? AND sync_dirty = 0)",
    [cardId, cardId]
  );
}

/**
 * `item: null` drops the base rather than retrying a fast-forward without an
 * upstream row. A work-lock refusal is never auto-resolved because the
 * upstream cannot write until its holder releases it.
 */
function recordPushDivergence(
  row: RoadmapRow,
  remote: RoadmapSyncRow | null,
  reason: RoadmapSyncPushConflict["reason"]
): void {
  if (!remote) {
    log.warn(
      `roadmap sync: the upstream no longer has card ${row.id}, it will be pushed again as a new card`
    );
    withApplying(() => {
      db.run("UPDATE roadmap_items SET sync_base_rev = NULL, sync_base = NULL WHERE id = ?", [row.id]);
    });
    return;
  }
  const pushedBase = row.sync_base === null ? null : parseSyncContent(row.sync_base);
  if (
    reason === "content" &&
    pushedBase !== null &&
    contentEquals(pickSyncContent(rowToRoadmapItem(row)), pushedBase)
  ) {
    log.info(
      `roadmap sync: card ${row.id} carried only a rank move refused by moved upstream content -- the next pull will overwrite the local rank with the upstream's`
    );
    return;
  }
  if (
    reason === "content" &&
    remote.updated_by === SWEEP_AUTHOR &&
    isSweepOnlyStatusChange(parseSyncContent(row.sync_base), pickSyncContent(remote))
  ) {
    withApplying(() => {
      db.run("UPDATE roadmap_items SET sync_base_rev = ?, sync_base = ? WHERE id = ?", [
        remote.content_rev,
        JSON.stringify(pickSyncContent(remote)),
        row.id,
      ]);
    });
    log.info(`roadmap sync: card ${row.id} kept local, the upstream change came from the lock sweep`);
    return;
  }
  withApplying(() => {
    db.run("UPDATE roadmap_items SET sync_state = 'conflict', sync_remote = ? WHERE id = ?", [
      JSON.stringify(remote),
      row.id,
    ]);
  });
  log.info(
    `roadmap sync: card ${row.id} was refused by the upstream (${reason}), operator arbitration needed`
  );
}

function setLockScope(id: string, scope: RoadmapLockScope | null): void {
  withApplying(() => {
    db.run("UPDATE roadmap_items SET lock_scope = ?, lock_release_owner = NULL WHERE id = ?", [
      scope,
      id,
    ]);
  });
}

/** The row still holds the claim as it was sent: a release or a new holder since makes its answer stale. */
function claimStands(claim: { id: string; locked_by: string | null; locked_group: string | null }): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM roadmap_items WHERE id = ? AND locked = 1 AND locked_by IS ? AND locked_group IS ?
            AND lock_scope IN ('local', 'global', 'contested')`
      )
      .get(claim.id, claim.locked_by, claim.locked_group) !== null
  );
}

/** The row still awaits the release as it was sent. */
function releaseStands(release: { id: string; lock_release_owner: string | null }): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM roadmap_items WHERE id = ? AND locked = 0 AND lock_scope = 'release_pending' AND lock_release_owner IS ?"
      )
      .get(release.id, release.lock_release_owner) !== null
  );
}

async function syncLockPass(): Promise<void> {
  const claims = db
    .query(
      `SELECT id, locked_by, locked_group FROM roadmap_items
        WHERE locked = 1 AND lock_scope IN ('local', 'global', 'contested')`
    )
    .all() as { id: string; locked_by: string | null; locked_group: string | null }[];
  const releases = db
    .query("SELECT id, lock_release_owner FROM roadmap_items WHERE lock_scope = 'release_pending'")
    .all() as { id: string; lock_release_owner: string | null }[];
  // A card this pass no longer claims or releases -- the agent let it go, the
  // upstream took it -- is not a refused lock any more, whatever the last
  // answer was.
  const asserted = new Set([...claims.map((c) => c.id), ...releases.map((r) => r.id)]);
  for (const id of [...syncRefusedLocks.keys()]) {
    if (!asserted.has(id)) syncRefusedLocks.delete(id);
  }
  const target = expectedUpstream();
  // A 5xx consumes nothing and fails the pass, whoever sent it.
  const heldAnswer = (id: string, action: RoadmapSyncLockAction, res: { status: number; body: unknown }): boolean => {
    if (res.status >= 500 || answersFor(target, res.body)) return false;
    noteRefusedLock(
      id,
      `lock ${action} on card ${id} held, the answer (${res.status}) does not name the upstream the lots here were read from`
    );
    return true;
  };
  for (const claim of claims) {
    if (!claim.locked_by) {
      log.warn(`roadmap sync: card ${claim.id} is locked with no owner, no upstream claim sent`);
      continue;
    }
    const res = await upstreamPost<RoadmapSyncLockClaimResponse>("/roadmap/sync/lock", {
      replica_id: REPLICA_ID,
      id: claim.id,
      action: "claim",
      owner: { peer_id: claim.locked_by, group_id: claim.locked_group },
      ...target,
    });
    if (heldAnswer(claim.id, "claim", res)) continue;
    if (res.status === 200) {
      syncRefusedLocks.delete(claim.id);
      if (claimStands(claim)) setLockScope(claim.id, "global");
    } else if (res.status === 409) {
      // Two different refusals share this status: a card held by someone else
      // (the body names the contested scope) and a card the operator set aside
      // upstream (no scope at all). Only the first is a lock conflict; the
      // second leaves this replica's own scope exactly as it was.
      const refusal = res.body as Partial<RoadmapSyncLockClaimResponse & { error?: string }> | null;
      if (refusal?.scope === "contested") {
        syncRefusedLocks.delete(claim.id);
        if (claimStands(claim)) setLockScope(claim.id, "contested");
      } else {
        noteRefusedLock(
          claim.id,
          `lock claim on card ${claim.id} refused by the upstream: ${upstreamErrorText(res.body)}`
        );
      }
    } else if (res.status === 404) {
      // The card has not reached the upstream yet (it is pushed by the step
      // above only once it is dirty): claim it on a later pass.
      log.warn(`roadmap sync: the upstream does not know card ${claim.id} yet, lock claim deferred`);
    } else if (res.status >= 400 && res.status < 500) {
      // Same rule as a refused push: the upstream said no to THIS claim, which
      // is no reason to leave the other locks unasserted.
      noteRefusedLock(
        claim.id,
        `lock claim refused (${res.status}) for card ${claim.id}: ${upstreamErrorText(res.body)}`
      );
    } else {
      throw new Error(
        `lock claim refused (${res.status}) for card ${claim.id}: ${upstreamErrorText(res.body)}`
      );
    }
  }

  for (const pending of releases) {
    if (!pending.lock_release_owner) {
      // Nothing to name upstream, so nothing it would accept: clear the local
      // marker rather than retry an unaddressable release every pass.
      log.warn(
        `roadmap sync: card ${pending.id} awaits an upstream release with no recorded owner, cleared locally`
      );
      setLockScope(pending.id, null);
      continue;
    }
    const res = await upstreamPost<RoadmapSyncLockReleaseResponse>("/roadmap/sync/lock", {
      replica_id: REPLICA_ID,
      id: pending.id,
      action: "release",
      owner: { peer_id: pending.lock_release_owner, group_id: null },
      ...target,
    });
    if (heldAnswer(pending.id, "release", res)) continue;
    if (res.status === 200 || res.status === 404) {
      syncRefusedLocks.delete(pending.id);
      if (releaseStands(pending)) setLockScope(pending.id, null);
    } else if (res.status >= 400 && res.status < 500) {
      noteRefusedLock(
        pending.id,
        `lock release refused (${res.status}) for card ${pending.id}: ${upstreamErrorText(res.body)}`
      );
    } else {
      throw new Error(
        `lock release refused (${res.status}) for card ${pending.id}: ${upstreamErrorText(res.body)}`
      );
    }
  }
}

// --- Peer federation: the pass a replica runs, and its outbound relay ---

/** A local peer's reference upstream: its token digested, never the token itself. */
function relayRef(token: InstanceToken): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

/**
 * true while the LAST /federation/sync answered 404: an upstream that does
 * not serve the route. Asked again every pass (an upstream can be upgraded
 * under a running replica), the line logged once per process; while it holds,
 * no mirror is listed and nothing is queued. Roadmap replication is unaffected.
 */
let federationUnsupported = false;
let federationUnsupportedLogged = false;
/** Upstream ids of the messages present locally after the last pass, acked on the next one. */
let federationPendingAck: number[] = [];
let federationRelayedCount = 0;
let federationRefusedGroupsCount = 0;
let federationLastError: string | null = null;
/** Set when the offline grace ran out, cleared by the next successful pass: expiry acts once per outage. */
let federationGraceExpired = false;
const federationWarned = new Set<string>();
let federationLastSnapshot: FederationStatus = {
  active: true,
  relayed: 0,
  remote: 0,
  queued: 0,
  refused_groups: 0,
  last_error: null,
};

/** Transitions and per-object oddities are logged once, not every tick. */
function federationWarnOnce(key: string, message: string, ctx?: Record<string, unknown>): void {
  if (federationWarned.has(key)) return;
  federationWarned.add(key);
  log.warn(message, ctx);
}

function federationLinkUp(): boolean {
  return !federationUnsupported && syncOnlineState === "online";
}

function unfederatedPeerError(peerId: string): string {
  return `peer '${peerId}' is on another machine and the upstream broker does not federate peers`;
}

/** Seconds a queued message can still wait: the full grace while the link is up, what is left of it once it fell. */
function federationGraceLeftSec(): number {
  if (syncOnlineState !== "offline") return FEDERATION_GRACE_SEC;
  const downSec = Math.floor((Date.now() - new Date(syncStateSince).getTime()) / 1000);
  return Math.max(0, FEDERATION_GRACE_SEC - downSec);
}

function ageSec(sentAt: string, now: string): number {
  return Math.max(0, Math.round((new Date(now).getTime() - new Date(sentAt).getTime()) / 1000));
}

/** Counters read by the status route, taken at the end of a pass only. */
function federationSnapshot(): FederationStatus {
  try {
    const remote = (
      db.query("SELECT COUNT(*) AS n FROM peers WHERE via IS NOT NULL AND status = 'active'").get() as { n: number }
    ).n;
    const queued = (
      db
        .query(
          `SELECT COUNT(*) AS n FROM messages m JOIN peers p ON p.instance_token = m.to_token
            WHERE m.delivered = 0 AND p.via IS NOT NULL`
        )
        .get() as { n: number }
    ).n;
    federationLastSnapshot = {
      active: !federationUnsupported,
      relayed: federationRelayedCount,
      remote,
      queued,
      refused_groups: federationRefusedGroupsCount,
      last_error: federationLastError,
    };
  } catch (e) {
    log.error("federation: could not count mirrors and queued messages, status keeps the previous counts", e);
  }
  return federationLastSnapshot;
}

/**
 * The local name of a mirror. A local peer registered while offline may hold
 * the upstream name already: the mirror is then suffixed and keeps the true
 * name in upstream_peer_id, which is what the relay always translates to.
 */
function mirrorDisplayName(upstreamName: string, groupId: GroupId): string {
  const taken = (name: string): boolean =>
    db.query("SELECT 1 FROM peers WHERE peer_id = ? AND group_id = ?").get(name, groupId) !== null;
  if (!taken(upstreamName)) return upstreamName;
  for (let suffix = 2; suffix <= 1000; suffix++) {
    const candidate = `${upstreamName}-${suffix}`;
    if (!taken(candidate)) {
      federationWarnOnce(
        `collision:${groupId}:${upstreamName}`,
        `federation: a local peer already holds '${upstreamName}', the remote one is listed as '${candidate}'`
      );
      return candidate;
    }
  }
  return `${upstreamName}-${Date.now().toString(36)}`;
}

type LocalRelayRow = {
  instance_token: InstanceToken;
  peer_id: string;
  group_id: GroupId;
  host: string;
  cwd: string;
  git_root: string | null;
  project_key: string | null;
  summary: string;
  role: string | null;
  last_activity_at: string | null;
  upstream_peer_id: string | null;
};

type SenderMeta = { instance_token: InstanceToken; peer_id: string; summary: string; host: string; cwd: string };

/** Creates or refreshes the mirror of one remote peer; returns its local token. */
function upsertMirror(
  fp: FederatedPeer,
  status: "active" | "dormant",
  now: string
): InstanceToken {
  const existing = db
    .query("SELECT instance_token FROM peers WHERE group_id = ? AND upstream_peer_id = ? AND via IS NOT NULL")
    .get(fp.group_id, fp.peer_id) as { instance_token: InstanceToken } | null;
  const host = boundedText(fp.host, "");
  const cwd = boundedText(fp.cwd, "");
  const gitRoot = boundedNullable(fp.git_root);
  const projectKey = normalizeIncomingProjectKey(fp.project_key, { host, client_pid: 0 });
  const summary = boundedText(fp.summary, "");
  const role = normalizeRole(fp.role);
  const lastActivityAt = boundedNullable(fp.last_activity_at);
  const via = boundedText(fp.via, "upstream").slice(0, 32) || "upstream";
  if (existing) {
    db.run(
      `UPDATE peers
         SET status = ?, last_seen = ?, host = ?, cwd = ?, git_root = ?, project_key = ?,
             summary = ?, role = ?, last_activity_at = ?, via = ?
       WHERE instance_token = ?`,
      [status, now, host, cwd, gitRoot, projectKey, summary, role, lastActivityAt, via, existing.instance_token]
    );
    return existing.instance_token;
  }
  // Minted locally, known to nobody: no client can ever present it.
  const token = randomUUID();
  db.run(
    `INSERT INTO peers
       (instance_token, peer_id, group_id, pid, cwd, git_root, tty, summary, registered_at, last_seen,
        last_activity_at, host, client_pid, project_key, claude_cli_pid, role, status, via, upstream_peer_id)
     VALUES (?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?)`,
    [
      token,
      mirrorDisplayName(fp.peer_id, fp.group_id),
      fp.group_id,
      cwd,
      gitRoot,
      summary,
      now,
      now,
      lastActivityAt,
      host,
      projectKey,
      role,
      status,
      via,
      fp.peer_id,
    ]
  );
  return token;
}

/**
 * Applies one sync response in ONE transaction: aliases on the local rows,
 * mirrors upserted (absent ones dormant), inbound messages inserted by
 * federation_id through insertMessage's shape and never recordMessageTx --
 * whose mechanic A would mark the queue to that very mirror delivered without
 * sending it. Returns what to ack and what to push, once committed.
 */
const applyFederationTx = db.transaction(
  (
    body: FederationSyncResponse,
    upstreamId: string,
    byRef: Map<string, LocalRelayRow>,
    now: string
  ): {
    acked: number[];
    pushes: { token: InstanceToken; id: number; sender: SenderMeta; text: string; sent_at: string }[];
    telemetry: TelemetryImportAction[];
  } => {
    const directory = new Map<string, unknown>();
    for (const a of Array.isArray(body.assigned) ? body.assigned : []) {
      if (!a || typeof a !== "object" || typeof a.relay_ref !== "string" || typeof a.peer_id !== "string") continue;
      const local = byRef.get(a.relay_ref);
      if (!local) continue;
      if (local.upstream_peer_id !== a.peer_id) {
        db.run("UPDATE peers SET upstream_peer_id = ? WHERE instance_token = ?", [a.peer_id, local.instance_token]);
      }
      if (a.peer_id !== local.peer_id) {
        federationWarnOnce(
          `alias:${local.instance_token}:${a.peer_id}`,
          `federation: local peer '${local.peer_id}' is known upstream as '${a.peer_id}' (its name is taken there)`
        );
      }
    }

    const present: InstanceToken[] = [];
    for (const fp of body.peers) {
      if (!fp || typeof fp !== "object") continue;
      if (typeof fp.peer_id !== "string" || !PEER_ID_REGEX.test(fp.peer_id) || RESERVED_PEER_IDS.includes(fp.peer_id)) {
        federationWarnOnce(`badpeer:${String(fp.peer_id).slice(0, 64)}`, "federation: upstream sent a peer with an invalid name, ignored", {
          peer_id: String(fp.peer_id).slice(0, 64),
        });
        continue;
      }
      if (typeof fp.group_id !== "string" || !groupExists(fp.group_id)) {
        federationWarnOnce(`badgroup:${String(fp.group_id).slice(0, 64)}`, "federation: upstream sent a peer of a group unknown here, ignored", {
          group_id: String(fp.group_id).slice(0, 64),
        });
        continue;
      }
      const mirrorToken = upsertMirror(fp, fp.status === "dormant" ? "dormant" : "active", now);
      present.push(mirrorToken);
      if (fp.status !== "dormant" && fp.telemetry !== undefined) directory.set(mirrorToken, fp.telemetry);
    }
    const notPresent = present.length ? `AND instance_token NOT IN (${present.map(() => "?").join(", ")})` : "";
    db.run(`UPDATE peers SET status = 'dormant', last_seen = ? WHERE via IS NOT NULL AND status = 'active' ${notPresent}`, [
      now,
      ...present,
    ]);

    const acked: number[] = [];
    const pushes: { token: InstanceToken; id: number; sender: SenderMeta; text: string; sent_at: string }[] = [];
    for (const m of Array.isArray(body.messages) ? body.messages : []) {
      if (
        !m ||
        typeof m !== "object" ||
        typeof m.id !== "number" ||
        !Number.isInteger(m.id) ||
        typeof m.to_ref !== "string" ||
        typeof m.text !== "string" ||
        typeof m.group_id !== "string" ||
        typeof m.from_peer_id !== "string"
      ) {
        federationWarnOnce("badmsg", "federation: upstream sent a malformed message, ignored");
        continue;
      }
      const to = byRef.get(m.to_ref);
      if (!to) {
        federationWarnOnce(`noref:${m.to_ref}`, "federation: a message is addressed to a local peer no longer here, left upstream", {
          to_ref: m.to_ref,
        });
        continue;
      }
      if (!groupExists(m.group_id)) {
        federationWarnOnce(`msggroup:${m.group_id.slice(0, 64)}`, "federation: a message belongs to a group unknown here, left upstream", {
          group_id: m.group_id.slice(0, 64),
        });
        continue;
      }
      if (!PEER_ID_REGEX.test(m.from_peer_id) || RESERVED_PEER_IDS.includes(m.from_peer_id)) {
        // The upstream no longer knows the sender (or it is a sentinel, which
        // never crosses): nothing to attribute it to, so it is acked away
        // rather than pulled forever.
        federationWarnOnce(
          `nosender:${m.group_id.slice(0, 64)}:${m.from_peer_id.slice(0, 64)}`,
          "federation: a message has no attributable sender upstream, dropped",
          { from_peer_id: m.from_peer_id.slice(0, 64) }
        );
        acked.push(m.id);
        continue;
      }
      let from = db
        .query("SELECT instance_token, peer_id, summary, host, cwd FROM peers WHERE group_id = ? AND upstream_peer_id = ? AND via IS NOT NULL")
        .get(m.group_id, m.from_peer_id) as SenderMeta | null;
      if (!from) {
        // A sender not in the directory (gone between two passes): a dormant
        // mirror so the FK and the sender resolution hold.
        const token = upsertMirror(
          {
            peer_id: m.from_peer_id,
            group_id: m.group_id,
            host: boundedText(m.from_host, ""),
            cwd: boundedText(m.from_cwd, ""),
            git_root: null,
            project_key: null,
            summary: boundedText(m.from_summary, ""),
            role: null,
            status: "dormant",
            last_seen: now,
            last_activity_at: null,
            via: "upstream",
          },
          "dormant",
          now
        );
        from = db
          .query("SELECT instance_token, peer_id, summary, host, cwd FROM peers WHERE instance_token = ?")
          .get(token) as SenderMeta;
      }
      const sentAt = boundedNullable(m.sent_at) ?? now;
      // Keyed by the answering broker AND its id: after an upstream database
      // reset a reused id is a different message, inserted and acked anew.
      const federationId = `${upstreamId}:${m.id}`;
      const context = federatedContextPair(m, "pull", upstreamId);
      const inserted = db.run(
        `INSERT OR IGNORE INTO messages (from_token, to_token, group_id, text, sent_at, delivered, federation_id,
           from_context_pct, from_context_observed_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          from.instance_token,
          to.instance_token,
          m.group_id,
          m.text,
          sentAt,
          federationId,
          context?.contextPct ?? null,
          context?.observedAt ?? null,
        ]
      );
      const held =
        inserted.changes > 0 ||
        db.query("SELECT 1 FROM messages WHERE federation_id = ?").get(federationId) !== null;
      if (held) acked.push(m.id);
      if (inserted.changes > 0) {
        updateLastActivity.run(sentAt, to.instance_token);
        pushes.push({ token: to.instance_token, id: Number(inserted.lastInsertRowid), sender: from, text: m.text, sent_at: sentAt });
      }
    }
    return { acked, pushes, telemetry: [{ kind: "replace", namespace: upstreamId, directory }] };
  }
);

type QueuedRow = {
  id: number;
  from_token: InstanceToken;
  group_id: GroupId;
  text: string;
  sent_at: string;
  from_context_pct: number | null;
  from_context_observed_at: number | null;
  mirror_peer_id: string;
  upstream_peer_id: string | null;
};

/** Removes a queued row and tells its sender why, from the Deck sentinel like the lock sweep does. */
const dropQueuedMessageTx = db.transaction((row: QueuedRow, text: string, now: string): number => {
  db.run("DELETE FROM messages WHERE id = ?", [row.id]);
  const res = insertMessage.run(DECK_INSTANCE_TOKEN, row.from_token, row.group_id, text, now);
  updateLastActivity.run(now, row.from_token);
  return Number(res.lastInsertRowid);
});

/**
 * The grace queue leaves in order, one relay per row. 200 ok -> delivered;
 * 200 with a refusal or any 4xx -> dropped and the sender told (retrying
 * cannot settle it); anything else stops the pass so the row waits.
 */
async function federationFlushQueue(): Promise<void> {
  const rows = db
    .query(
      `SELECT m.id, m.from_token, m.group_id, m.text, m.sent_at, m.from_context_pct, m.from_context_observed_at,
              p.peer_id AS mirror_peer_id, p.upstream_peer_id
         FROM messages m JOIN peers p ON p.instance_token = m.to_token
        WHERE m.delivered = 0 AND p.via IS NOT NULL
        ORDER BY m.id ASC`
    )
    .all() as QueuedRow[];
  for (const row of rows) {
    const res = await upstreamPost<SendMessageResponse>("/federation/send", {
      replica_id: REPLICA_ID,
      from_ref: relayRef(row.from_token),
      to_peer_id: row.upstream_peer_id ?? row.mirror_peer_id,
      text: row.text,
      ...persistedContextFields(row),
    });
    if (res.status === 200 && res.body && res.body.ok) {
      markDelivered.run(row.id);
      continue;
    }
    if (res.status === 200 || (res.status >= 400 && res.status < 500)) {
      const now = new Date().toISOString();
      const reason = res.status === 200 ? (res.body?.error ?? "refused") : upstreamErrorText(res.body);
      const text = `Your message to '${row.mirror_peer_id}' (sent ${ageSec(row.sent_at, now)}s ago) was refused by the upstream broker: ${reason}`;
      log.warn(`federation: queued message ${row.id} refused by the upstream, dropped and the sender told`, { reason });
      const noticeId = dropQueuedMessageTx(row, text, now);
      pushDeckMessage(row.from_token, noticeId, text, now);
      continue;
    }
    throw new Error(`federation send refused (${res.status}) for queued message ${row.id}: ${upstreamErrorText(res.body)}`);
  }
}

/**
 * One sync (peers up, directory and inbound down), then the queue, then the
 * response applied. A failure here fails the pass like a failed pull: same
 * upstream, same hysteresis. Its own error is kept apart for the status.
 */
async function federationPass(): Promise<void> {
  try {
    const now = new Date().toISOString();
    const sentinelsIn = SENTINEL_INSTANCE_TOKENS.map(() => "?").join(", ");
    const locals = db
      .query(
        `SELECT instance_token, peer_id, group_id, host, cwd, git_root, project_key, summary, role,
                last_activity_at, upstream_peer_id
           FROM peers
          WHERE status = 'active' AND via IS NULL AND instance_token NOT IN (${sentinelsIn})
          ORDER BY peer_id`
      )
      .all(...SENTINEL_INSTANCE_TOKENS) as LocalRelayRow[];
    const byRef = new Map<string, LocalRelayRow>();
    const peers: FederationRelayPeer[] = locals.map((row) => {
      const ref = relayRef(row.instance_token);
      byRef.set(ref, row);
      const telemetry = resolvePeerTelemetry({ instance_token: row.instance_token, via: null });
      return {
        relay_ref: ref,
        peer_id: row.peer_id,
        group_id: row.group_id,
        host: row.host,
        cwd: row.cwd,
        git_root: row.git_root,
        project_key: row.project_key,
        summary: row.summary,
        role: row.role,
        last_activity_at: row.last_activity_at,
        ...(telemetry ? { telemetry: telemetryFields(telemetry) } : {}),
      };
    });
    const groups = [...new Set(locals.map((r) => r.group_id))].map((gid) => ({
      group_id: gid,
      group_secret_hash:
        (db.query("SELECT secret_hash FROM groups WHERE group_id = ?").get(gid) as { secret_hash: string | null } | null)
          ?.secret_hash ?? null,
    }));
    const res = await upstreamPost<FederationSyncResponse>("/federation/sync", {
      replica_id: REPLICA_ID,
      groups,
      peers,
      ack: federationPendingAck,
    });
    if (res.status === 404) {
      if (!federationUnsupportedLogged) {
        federationUnsupportedLogged = true;
        log.warn(
          `federation: upstream ${UPSTREAM_URL} does not federate peers (older version): remote peers stay unlisted, roadmap replication continues`
        );
      }
      if (!federationUnsupported) {
        // Nothing can reach a remote peer through this upstream: what was
        // mirrored or queued from an earlier, federating answer is settled now.
        federationUnsupported = true;
        const { dropped, telemetry } = dropFederationTx(now, "the upstream broker does not federate peers.");
        applyTelemetryImports(telemetry);
        for (const d of dropped) pushDeckMessage(d.token, d.id, d.text, now);
        if (dropped.length > 0) {
          log.warn(`federation: ${dropped.length} queued message(s) dropped, the upstream does not federate peers`);
        }
      }
      federationLastError = null;
      return;
    }
    if (res.status !== 200 || !res.body || !Array.isArray(res.body.peers)) {
      throw new Error(`federation sync refused (${res.status}): ${upstreamErrorText(res.body)}`);
    }
    if (typeof res.body.upstream_id !== "string" || !BROKER_ID_REGEX.test(res.body.upstream_id)) {
      throw new Error("federation sync answered without a valid upstream_id");
    }
    federationUnsupported = false;
    // The upstream applied the ack inside its transaction: nothing to resend.
    federationPendingAck = [];
    federationRelayedCount = peers.length;
    await federationFlushQueue();
    const applied = applyFederationTx(res.body, res.body.upstream_id, byRef, now);
    const imports: TelemetryImportAction[] = [];
    if (federationImportNamespace !== null && federationImportNamespace !== res.body.upstream_id) {
      imports.push({ kind: "drop", namespace: federationImportNamespace });
    }
    imports.push(...applied.telemetry);
    applyTelemetryImports(imports);
    federationImportNamespace = res.body.upstream_id;
    federationPendingAck = applied.acked;
    federationRefusedGroupsCount = Array.isArray(res.body.refused_groups) ? res.body.refused_groups.length : 0;
    for (const g of Array.isArray(res.body.refused_groups) ? res.body.refused_groups : []) {
      federationWarnOnce(`refused:${g.group_id}:${g.reason}`, `federation: upstream refused a group, its peers are not relayed`, {
        group_id: g.group_id,
        reason: g.reason,
      });
    }
    for (const p of applied.pushes) pushPeerMessage(p.token, p.id, p.sender, p.text, p.sent_at);
    federationGraceExpired = false;
    federationLastError = null;
  } catch (e) {
    federationLastError = e instanceof Error ? e.message : String(e);
    throw e;
  }
}

/**
 * Hides every mirror and drops every queued row, telling each sender why:
 * what a failed pass does once the outage has outlived the grace, and what a
 * 404 does when the upstream turns out not to federate.
 */
const dropFederationTx = db.transaction(
  (
    now: string,
    reason: string
  ): { dropped: { token: InstanceToken; id: number; text: string }[]; telemetry: TelemetryImportAction[] } => {
    db.run("UPDATE peers SET status = 'dormant', last_seen = ? WHERE via IS NOT NULL AND status = 'active'", [now]);
    const queued = db
      .query(
        `SELECT m.id, m.from_token, m.group_id, m.text, m.sent_at, p.peer_id AS mirror_peer_id, p.upstream_peer_id
           FROM messages m JOIN peers p ON p.instance_token = m.to_token
          WHERE m.delivered = 0 AND p.via IS NOT NULL
          ORDER BY m.id ASC`
      )
      .all() as QueuedRow[];
    const dropped: { token: InstanceToken; id: number; text: string }[] = [];
    for (const row of queued) {
      const text = `Your message to '${row.mirror_peer_id}' (sent ${ageSec(row.sent_at, now)}s ago) was dropped: ${reason}`;
      dropped.push({ token: row.from_token, id: dropQueuedMessageTx(row, text, now), text });
    }
    return {
      dropped,
      telemetry: federationImportNamespace === null ? [] : [{ kind: "drop", namespace: federationImportNamespace }],
    };
  }
);

/**
 * After a failed pass: within the grace the mirrors are kept alive against
 * the local sweep (their last_seen is the link's, not theirs); at the first
 * failed pass beyond it the grace expires, once per outage.
 */
function federationAfterFailedPass(): void {
  if (federationUnsupported) return;
  const now = new Date().toISOString();
  const downMs = syncOnlineState === "offline" ? Date.now() - new Date(syncStateSince).getTime() : 0;
  if (downMs < FEDERATION_GRACE_SEC * 1000) {
    db.run("UPDATE peers SET last_seen = ? WHERE via IS NOT NULL AND status = 'active'", [now]);
    return;
  }
  if (federationGraceExpired) return;
  federationGraceExpired = true;
  const minutes = Math.max(1, Math.round(downMs / 60_000));
  const { dropped, telemetry } = dropFederationTx(now, `the upstream broker stayed unreachable for ${minutes} min.`);
  applyTelemetryImports(telemetry);
  for (const d of dropped) pushDeckMessage(d.token, d.id, d.text, now);
  log.warn(
    `federation: upstream unreachable beyond the ${FEDERATION_GRACE_SEC}s grace: remote peers hidden, ${dropped.length} queued message(s) dropped and their senders told`
  );
}

/**
 * A local agent writing to a mirror. Relayed synchronously while the link is
 * up, the upstream's verdict returned as is; queued for the grace when the
 * link is down, or when the relay itself fails (network, 5xx, or a 404 on a
 * sender the next pass will only then have relayed). Only the sender's own
 * bookkeeping is local: no messages row is written for a relayed message.
 */
async function relayOutboundMessage(
  sender: SenderMeta & { group_id: GroupId },
  target: { instance_token: InstanceToken; peer_id: string; upstream_peer_id: string },
  text: string,
  context: MessageContextSnapshot | null
): Promise<SendMessageResponse> {
  const sentAt = new Date().toISOString();
  if (federationUnsupported) return { ok: false, error: unfederatedPeerError(target.peer_id) };
  if (federationLinkUp()) {
    try {
      const res = await upstreamPost<SendMessageResponse>("/federation/send", {
        replica_id: REPLICA_ID,
        from_ref: relayRef(sender.instance_token),
        to_peer_id: target.upstream_peer_id,
        text,
        ...messageContextWireFields(context),
      });
      if (res.status === 200 && res.body && typeof res.body.ok === "boolean") {
        updateLastActivity.run(sentAt, sender.instance_token);
        ackPriorMessagesForSender.run(sender.instance_token, sender.group_id, Number.MAX_SAFE_INTEGER);
        return res.body.ok ? { ok: true } : { ok: false, error: res.body.error ?? "refused by the upstream broker" };
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 404) {
        return { ok: false, error: `refused by the upstream broker (${res.status}): ${upstreamErrorText(res.body)}` };
      }
      log.warn(`federation: relay to '${target.peer_id}' answered ${res.status}, message queued`, {
        error: upstreamErrorText(res.body),
      });
    } catch (e) {
      log.warn(`federation: relay to '${target.peer_id}' failed, message queued`, e);
    }
  }
  const graceLeft = federationGraceLeftSec();
  if (graceLeft <= 0) {
    return {
      ok: false,
      error: `Peer '${target.peer_id}' is unreachable: the upstream broker has been unreachable for longer than the ${FEDERATION_GRACE_SEC}s federation grace`,
    };
  }
  recordMessageTx(sender.instance_token, target.instance_token, sender.group_id, text, sentAt, null, null, context);
  return { ok: true, queued: true, grace_left_sec: graceLeft };
}

async function runSyncPass(): Promise<void> {
  if (syncInFlight) return;
  syncInFlight = true;
  queueRevsDoubt = null;
  try {
    await syncPullPass();
    await syncContextDocumentPullPass();
    resolveStaleConflicts();
    await syncPushPass();
    await syncQueueDeltaPass();
    await syncLotResolutionPass();
    await syncLotFactPass();
    await syncContextDocumentPushPass();
    await syncLockPass();
    await federationPass();
    syncLastSyncAt = new Date().toISOString();
    // A pass that completed still reports the rows the upstream refused inside
    // it: they are the reason a card is not there, and clearing the field would
    // leave the operator with a count and no message.
    syncLastError = syncLastRefusal;
    syncFailures = 0;
    syncBackoffMs = SYNC_TICK_MS;
    if (syncOnlineState !== "online") {
      syncOnlineState = "online";
      syncStateSince = new Date().toISOString();
      log.info(`roadmap sync: upstream ${UPSTREAM_URL} reachable, replication running`);
    }
  } catch (e) {
    syncLastError = e instanceof Error ? e.message : String(e);
    // Read straight off THIS pass's own exception -- nothing to fall out of
    // sync with a later, differently-caused failure.
    syncOfflineReason = e instanceof RoadmapSyncOfflineError ? e.offlineReason : "transport";
    syncFailures += 1;
    syncBackoffMs = Math.min(SYNC_BACKOFF_MAX_MS, syncBackoffMs * 2);
    // Hysteresis: one lost round-trip is not a disconnection, and the
    // transition is logged ONCE -- a line per failed pass would fill the log
    // for as long as the operator works offline, which is the point of the
    // mode.
    if (syncFailures >= SYNC_OFFLINE_AFTER_FAILURES && syncOnlineState !== "offline") {
      syncOnlineState = "offline";
      syncStateSince = new Date().toISOString();
      log.error(`roadmap sync: upstream ${UPSTREAM_URL} unreachable, working offline`, e);
    }
    // Decided after the hysteresis above, since it reads the offline state.
    // Its own failure must not escape this handler: nothing awaits the pass.
    try {
      federationAfterFailedPass();
    } catch (inner) {
      log.error("federation: the offline bookkeeping failed after a failed pass", inner);
    }
  } finally {
    // One assignment, after the pass has decided everything it decides.
    syncPublished = {
      online: syncOnlineState === "online",
      since: syncStateSince,
      // Gated on the SAME state online is, not reset separately on success:
      // syncOfflineReason is overwritten unconditionally by every failed
      // pass's catch, so a stale value behind this gate is never reachable
      // regardless of what the last successful pass left in the variable.
      offline_reason: syncOnlineState === "offline" ? syncOfflineReason : null,
      last_error: syncLastError,
      last_sync_at: syncLastSyncAt,
      refused: syncRefusedPushes.size,
      refused_locks: syncRefusedLocks.size,
      queue_replaced: syncQueueReplacedTotal,
      queue_refusals: [...syncQueueRefusals],
      queue_last_failure: [...syncQueueDeltaFailures.values()].pop()?.message ?? null,
      federation: federationSnapshot(),
    };
    syncInFlight = false;
    armSyncTimer(syncOnlineState === "offline" ? syncBackoffMs : SYNC_TICK_MS);
  }
}

/**
 * setTimeout re-armed at the END of each pass, never setInterval: a pass
 * slower than the cadence must not overlap the next one.
 */
function armSyncTimer(delayMs: number): void {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void runSyncPass();
  }, delayMs);
}

const REPLICA_ID = BROKER_MODE === "replica" ? ensureReplicaId() : "";
if (BROKER_MODE === "replica") {
  // Said once, at startup, rather than left to be inferred from a pass that
  // fails forever: an upstream serves its replication routes to authenticated
  // replicas only, so a replica with no token can never be anything but
  // offline -- a configuration answer, not a network one.
  if (!BROKER_TOKEN) {
    log.error(
      `roadmap sync: no broker_token configured -- ${UPSTREAM_URL} serves its replication routes only to a replica that presents one, so replication will not start`
    );
  }
  // First pass right away rather than one cadence later: on a Deck start the
  // operator expects the roadmap to be current, not current in five seconds.
  armSyncTimer(Math.min(SYNC_TICK_MS, 100));
}

const RUN_DOOR_GATES = {
  "inbox-drain": INBOX_GATES.drain,
  "inbox-purge": INBOX_GATES.purge,
  "inbox-reply": INBOX_GATES.reply,
} as const satisfies Partial<Record<ApprovalOperation, InboxGate>>;

/**
 * A run-scoped read, purge or reply is the Deck main's gesture: an
 * operator-signed v1 proof over the whole body, naming the run, and the run
 * must still hold a live credential. The scope returned is built here from the
 * proof and the stored credential, never from a field of the body.
 */
function admitRunRead(
  body: OperatorInboxRequest | OperatorInboxPurgeRequest | OperatorInboxReplyRequest,
  op: keyof typeof RUN_DOOR_GATES
): { scope: { operator_id: string; run_ref: string } } | { error: string; status: number } {
  if (typeof body.run_ref !== "string" || body.run_ref === "" || body.auth === undefined) {
    return { error: "run_ref and auth are required together", status: 400 };
  }
  if (op !== "inbox-reply" && (!("session_id" in body) || typeof body.session_id !== "string" || body.session_id.length === 0)) {
    return { error: "session_id is required for a run-scoped read", status: 400 };
  }
  const identity = approvalAuth.authenticateInbox(
    body as unknown as { auth?: ApprovalAuthProof } & Record<string, unknown>,
    op,
    RUN_DOOR_GATES[op]
  );
  if (isAuthError(identity)) return identity;
  if (identity.kind !== "operator") return { error: "the operator key is required", status: 403 };
  const runRef = body.run_ref.toLowerCase();
  const live = db
    .query(
      `SELECT 1 FROM approval_session_tokens
        WHERE operator_id = ? AND inbox_purpose = 'run' AND run_ref = ? AND group_id = ?
          AND revoked_at IS NULL AND expires_at > ?
        LIMIT 1`
    )
    .get(identity.operator_id, runRef, body.group_id, new Date().toISOString());
  if (!live) return { error: "no live credential for this run", status: 403 };
  if (!groupExists(body.group_id)) {
    return { error: `The '${body.group_id}' group has never registered a session`, status: 403 };
  }
  return { scope: { operator_id: identity.operator_id, run_ref: runRef } };
}

type RunInboxRow = {
  id: number;
  text: string;
  sent_at: string;
  source_kind: string | null;
  from_peer_id: string;
  author_instance_ref: string | null;
};

// IMMEDIATE takes the write lock at the first statement, so a second broker on
// the same database cannot read the same cursor and deliver the batch twice.
const drainRunInboxTx = db.transaction(
  (
    sessionId: string,
    operatorId: string,
    runRef: string,
    groupId: string,
    now: string
  ): { rows: RunInboxRow[]; entries: InboxEntryStateView[] } => {
    upsertRunInboxSession.run(sessionId, operatorId, runRef, groupId, now, now);
    const lastId =
      (selectRunInboxSession.get(sessionId, operatorId, runRef, groupId) as { last_id: number } | null)?.last_id ?? 0;
    const rows = selectRunInboxByCursor.all(OPERATOR_INSTANCE_TOKEN, groupId, lastId, operatorId, runRef) as RunInboxRow[];
    // A broker notification is shared with the group's legacy reader, which
    // still selects on delivered = 0: only the run's own entries are marked.
    for (const row of rows) if (row.source_kind === "agent") markDelivered.run(row.id);
    if (rows.length > 0) {
      advanceRunInboxCursor.run(rows[rows.length - 1]!.id, sessionId, operatorId, runRef, groupId);
    }
    const entries = (selectRunEntryStates.all(operatorId, runRef, groupId) as MessageEntryRow[]).map(messageEntryStateView);
    return { rows, entries };
  }
);

const purgeRunInboxSessionTx = db.transaction(
  (sessionId: string, operatorId: string, runRef: string, groupId: string, now: string): number => {
    gcDeadRunInboxSessions.run(operatorId, runRef, groupId, `-${OPERATOR_INBOX_SESSION_TTL_MIN} minutes`);
    // A session that never drained is created here, under the same lock, so the
    // floor below always includes the caller's own cursor.
    upsertRunInboxSession.run(sessionId, operatorId, runRef, groupId, now, now);
    bumpRunInboxCursorToMax.run(OPERATOR_INSTANCE_TOKEN, groupId, operatorId, runRef, sessionId, operatorId, runRef, groupId);
    const floor = (minLiveRunInboxCursor.get(operatorId, runRef, groupId) as { floor: number | null } | null)?.floor;
    if (floor === null || floor === undefined) return 0;
    return purgeRunInboxUpToId.run(OPERATOR_INSTANCE_TOKEN, groupId, floor, operatorId, runRef).changes;
  }
);

function handleRunInboxDrain(
  body: OperatorInboxRequest
): OperatorInboxResponse | { error: string; status: number } {
  const admitted = admitRunRead(body, "inbox-drain");
  if ("error" in admitted) return admitted;
  const { operator_id: operatorId, run_ref: runRef } = admitted.scope;
  const { rows, entries } = drainRunInboxTx.immediate(
    body.session_id as string,
    operatorId,
    runRef,
    body.group_id,
    new Date().toISOString()
  );
  return {
    messages: rows.map((r) => ({
      id: r.id,
      from_peer_id: r.from_peer_id,
      text: r.text,
      sent_at: r.sent_at,
      ...(r.author_instance_ref ? { author_instance_hint: instanceHint(r.author_instance_ref) } : {}),
    })),
    entries,
  };
}

function handleRunInboxPurge(
  body: OperatorInboxPurgeRequest
): OperatorInboxPurgeResponse | { error: string; status: number } {
  const admitted = admitRunRead(body, "inbox-purge");
  if ("error" in admitted) return admitted;
  const { operator_id: operatorId, run_ref: runRef } = admitted.scope;
  const groupId = body.group_id;

  if (body.scope === "ids") {
    const rawIds = body.ids ?? [];
    const ids = rawIds.filter((id) => Number.isInteger(id));
    if (rawIds.length > 0 && ids.length === 0) {
      return { error: "ids must contain at least one integer", status: 400 };
    }
    if (ids.length === 0) return { deleted: 0 };
    return { deleted: purgeRunInboxByIds(ids).run(OPERATOR_INSTANCE_TOKEN, groupId, operatorId, runRef, ...ids).changes };
  }
  if (body.scope !== "session") return { error: `unknown scope '${body.scope}'`, status: 400 };

  return { deleted: purgeRunInboxSessionTx.immediate(body.session_id, operatorId, runRef, groupId, new Date().toISOString()) };
}

/**
 * session_id branches the read: absent, or empty/non-string and treated as
 * absent rather than a 400 or used as-is, takes the legacy byte-identical path;
 * a real value takes a non-destructive cursor path scoped to that session.
 * A hard 400 would break a legacy caller, and using an empty value as-is would
 * collide every such caller onto one cursor row.
 * delivered is still set on every row either path reads: it now means 'at least
 * one session has seen it', not 'visible', but it must stay set so the
 * undelivered-message TTL sweep doesn't claim rows nobody asked it to purge.
 */
function handleOperatorInbox(
  body: OperatorInboxRequest
): OperatorInboxResponse | { error: string; status: number } {
  const groupId = body.group_id;
  if (!groupId) return { error: "group_id is required", status: 400 };
  // Card 37a2b8c7 volet 1: the DRAIN half. A TOFU-exempt group skips the secret
  // check below by design, so draining it would hand the human operator's
  // undelivered messages -- and MARK THEM DELIVERED, hiding them from the real
  // Deck -- to any BROKER_TOKEN holder. Refused rather than authenticated (see
  // groupMayCarryOperatorInbox); the deposit half is refused in
  // handleSendMessage.
  if (!groupMayCarryOperatorInbox(groupId)) {
    log.warn(`operator-inbox: refused drain of a secret-less group`, { group_id: groupId });
    return {
      // Review MINOR-2: interpolated for the same reason as the deposit half --
      // the guard is derived, so the message must name the group it refused.
      error: `The operator inbox does not exist in the '${groupId}' group: it pins no secret`,
      status: 403,
    };
  }
  // Card 37a2b8c7 volet 4: shared checkGroupSecret, was its own copy of the
  // TOFU check.
  const inboxSecretError = checkGroupSecret(groupId, body.group_secret_hash ?? null);
  if (inboxSecretError) return inboxSecretError;
  if (body.run_ref !== undefined || body.auth !== undefined) return handleRunInboxDrain(body);

  // Card 1e81ee7b MAJOR 4: absent/'' stays the legacy drain (assumed,
  // documented retro-compat for an old Deck or a bare send_message caller);
  // any OTHER type is refused rather than silently falling back to legacy --
  // a Deck that serialised session_id as a number would otherwise recover
  // the destructive drain this lot exists to replace, with no error at all.
  if (
    body.session_id !== undefined &&
    body.session_id !== null &&
    typeof body.session_id !== "string"
  ) {
    return { error: "session_id must be a string", status: 400 };
  }
  const sessionId = typeof body.session_id === "string" && body.session_id.length > 0
    ? body.session_id
    : null;

  if (!sessionId) {
    // Legacy path, unchanged.
    const rows = db.query(
      `SELECT m.id, m.text, m.sent_at, COALESCE(p.peer_id, '<gone>') AS from_peer_id
       FROM messages m LEFT JOIN peers p ON p.instance_token = m.from_token
       WHERE m.to_token = ? AND m.group_id = ? AND m.delivered = 0 AND m.source_kind IS NOT 'agent'
       ORDER BY m.id`
    ).all(OPERATOR_INSTANCE_TOKEN, groupId) as OperatorInboxMessage[];
    for (const row of rows) markDelivered.run(row.id);
    return { messages: rows };
  }

  // Card 1e81ee7b MAJOR 5 / part 4: the cursor path below INSERTs a row
  // carrying the caller-supplied group_id -- checkGroupSecret above does not
  // attest this group has ever registered (see groupExists doc comment), so
  // an unauthenticated caller naming a fictitious group_id could otherwise
  // grow this table without bound. Refused BEFORE the upsert, not after.
  if (!groupExists(groupId)) {
    log.warn(`operator-inbox: refused cursor session for a never-registered group`, {
      group_id: groupId,
    });
    return {
      error: `The '${groupId}' group has never registered a session`,
      status: 403,
    };
  }

  const now = new Date().toISOString();
  // ON CONFLICT branch only refreshes last_seen_at (keeps the session alive
  // against the purge GC) -- an UNKNOWN session_id (first sight, OR one the
  // purge GC just reaped for being stale) seeds last_id at the box's current
  // MAX(id), so it starts with an EMPTY Courrier per the design doc's rule,
  // rather than replaying everything sent before this Deck ever attached.
  upsertOperatorInboxSession.run(sessionId, groupId, OPERATOR_INSTANCE_TOKEN, groupId, now, now);
  const sessionRow = selectOperatorInboxSession.get(sessionId, groupId) as { last_id: number } | null;
  const lastId = sessionRow?.last_id ?? 0;
  const rows = selectOperatorInboxByCursor.all(
    OPERATOR_INSTANCE_TOKEN,
    groupId,
    lastId
  ) as OperatorInboxMessage[];
  for (const row of rows) markDelivered.run(row.id);
  if (rows.length > 0) {
    // ORDER BY m.id ASC in the statement above guarantees the last row is the
    // batch's MAX(id).
    advanceOperatorInboxCursor.run(rows[rows.length - 1]!.id, sessionId, groupId);
  }
  return { messages: rows };
}

/**
 * scope='session': this session's own cursor first jumps to the box's latest
 * id, then rows at or below the lowest cursor across the group's live sessions
 * are deleted -- dead sessions are garbage-collected first, or one that stopped
 * polling would pin the floor forever and nothing would ever be deleted.
 * scope='ids': an immediate global delete of the named ids, ANDed with group_id
 * so a caller cannot name an id belonging to a different group.
 */
function handleOperatorInboxPurge(
  body: OperatorInboxPurgeRequest
): OperatorInboxPurgeResponse | { error: string; status: number } {
  const groupId = body.group_id;
  if (!groupId) return { error: "group_id is required", status: 400 };
  if (typeof body.session_id !== "string" || body.session_id.length === 0) {
    return { error: "session_id is required", status: 400 };
  }
  if (!groupMayCarryOperatorInbox(groupId)) {
    log.warn(`operator-inbox/purge: refused purge of a secret-less group`, { group_id: groupId });
    return {
      error: `The operator inbox does not exist in the '${groupId}' group: it pins no secret`,
      status: 403,
    };
  }
  const secretError = checkGroupSecret(groupId, body.group_secret_hash ?? null);
  if (secretError) return secretError;
  if (body.run_ref !== undefined || body.auth !== undefined) return handleRunInboxPurge(body);

  // Card 1e81ee7b BLOCKER 2 / MAJOR 5 part 4: checkGroupSecret above does not
  // attest this group has ever registered (see groupExists doc comment).
  // Reachable UNAUTHENTICATED, since a never-seen group has no secret to
  // check against (TOFU accepts the unknown) -- refused here, before either
  // scope branch below can write.
  if (!groupExists(groupId)) {
    log.warn(`operator-inbox/purge: refused purge for a never-registered group`, {
      group_id: groupId,
    });
    return {
      error: `The '${groupId}' group has never registered a session`,
      status: 403,
    };
  }

  if (body.scope === "ids") {
    const rawIds = body.ids ?? [];
    const ids = rawIds.filter((id) => Number.isInteger(id));
    // Card 1e81ee7b MINOR: a caller whose ids serialised as strings ("1") or
    // floats (1.5) got a silent 200 {"deleted":0} -- indistinguishable from
    // "already gone". Non-empty input with nothing usable is now a 400
    // instead of a no-op that looks like success.
    if (rawIds.length > 0 && ids.length === 0) {
      return { error: "ids must contain at least one integer", status: 400 };
    }
    if (ids.length === 0) return { deleted: 0 };
    const result = purgeOperatorInboxByIds(ids).run(OPERATOR_INSTANCE_TOKEN, groupId, ...ids);
    return { deleted: result.changes };
  }

  if (body.scope !== "session") {
    return { error: `unknown scope '${body.scope}'`, status: 400 };
  }

  // GC dead sessions BEFORE computing the floor, so a session that stopped
  // polling cannot pin it forever. Scoped to THIS group (card 1e81ee7b
  // BLOCKER 2): the statement itself now carries `group_id = ?`, and
  // groupExists above additionally guarantees this group is real.
  gcDeadOperatorInboxSessions.run(groupId, `-${OPERATOR_INBOX_SESSION_TTL_MIN} minutes`);

  // Bump the caller's own cursor to MAX(id) first: "purge my session" means
  // "I've seen everything up to now, including what this call deletes". If
  // the session_id is unknown (never drained, or reaped by the GC line
  // above), this bump is a harmless no-op (0 rows affected) rather than an
  // error -- the MIN() below simply does not include it.
  bumpOperatorInboxCursorToMax.run(OPERATOR_INSTANCE_TOKEN, groupId, body.session_id, groupId);

  const floorRow = minLiveOperatorInboxCursor.get(groupId) as { floor: number | null } | null;
  const floor = floorRow?.floor;
  // No live session at all (including the caller's, if it was never
  // registered by a prior drain): nothing is provably read by anyone, so
  // there is no safe floor to delete up to. Decided as a no-op, not an error.
  if (floor === null || floor === undefined) return { deleted: 0 };

  const result = purgeOperatorInboxUpToId.run(OPERATOR_INSTANCE_TOKEN, groupId, floor);
  return { deleted: result.changes };
}

// --- Graph drafts (agent-escalated questions for the Deck's graph view) ---

type GraphDraftRow = {
  id: string;
  project_key: string;
  from_peer: string;
  title: string;
  prompt: string;
  status: GraphDraftStatus;
  created_at: string;
  opened_at: string | null;
};

function rowToGraphDraft(row: GraphDraftRow): GraphDraft {
  return { ...row };
}

// --- Dispatch requests (card bf76d37f) ---

type DispatchRequestRow = {
  id: string;
  project_key: string;
  from_peer: string;
  status: DispatchRequestStatus;
  created_at: string;
  resolved_at: string | null;
  /** JSON of a DispatchRequestOutcome, or NULL while pending. */
  outcome: string | null;
  lot_id: string | null;
  operator_id: string | null;
  group_id: string | null;
  run_ref: string | null;
  epoch: number | null;
};

/** How long /dispatch-request/add may hold its response open. */
const DISPATCH_WAIT_MAX_SEC = envDuration("CLAUDE_PEERS_DISPATCH_WAIT_MAX_SEC", {
  min: 1,
  max: DAY_SEC,
  fallback: 60,
  belowMin: "min",
});
/** Bounds on a Deck-supplied outcome, so a report cannot flood an agent's context. */
const DISPATCH_OUTCOME_MAX_CARDS = 50;
const DISPATCH_OUTCOME_MAX_TARGETS = 50;
const DISPATCH_OUTCOME_MAX_TEXT = 400;

function rowToDispatchRequest(row: DispatchRequestRow): DispatchRequest {
  let outcome: DispatchRequestOutcome | null = null;
  if (row.outcome) {
    try {
      outcome = JSON.parse(row.outcome) as DispatchRequestOutcome;
    } catch (err) {
      // Only reachable if the column was written outside this broker: the
      // insert path serialises a value this module itself validated. Report
      // rather than swallow (CLAUDE.md "no silent errors"), and hand back a
      // request the caller can still read as "resolved, report unreadable"
      // instead of a 500 that loses the row entirely.
      log.error("dispatch-request: stored outcome is not valid JSON", { id: row.id, err });
      outcome = { cards: [], note: "the stored outcome could not be read back" };
    }
  }
  return {
    id: row.id,
    project_key: row.project_key,
    from_peer: row.from_peer,
    status: row.status,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
    outcome,
    // Field by field: the window and the epoch of a lot request never leave the broker.
    ...(row.lot_id === null ? {} : { lot_id: row.lot_id }),
  };
}

function cleanDispatchText(v: unknown, max: number): string {
  return truncate(stripControl(typeof v === "string" ? v : ""), max);
}

function cleanDispatchTargets(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, DISPATCH_OUTCOME_MAX_TARGETS)
    .map((t) => cleanDispatchText(t, DISPATCH_OUTCOME_MAX_TEXT))
    .filter((t) => t.length > 0);
}

const DISPATCH_REFUSAL_REASONS = new Set<DispatchRefusalReason>([
  "refused-modal",
  "screen-unavailable",
  "needs-attention",
  "rate-limited",
  "busy-timeout",
  "no-terminal",
  "error",
]);

const DISPATCH_REFUSAL_LOG_TEXT = 64;

function cleanDispatchRefusals(v: unknown): NonNullable<DispatchedCard["refused"]> {
  if (!Array.isArray(v)) return [];
  const unknownReasons: string[] = [];
  const kept = v.slice(0, DISPATCH_OUTCOME_MAX_TARGETS).flatMap((entry) => {
    const refusal = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const peerId = cleanDispatchText(refusal.peerId, DISPATCH_OUTCOME_MAX_TEXT);
    const reason = refusal.reason;
    if (!peerId) return [];
    if (typeof reason !== "string" || !DISPATCH_REFUSAL_REASONS.has(reason as DispatchRefusalReason)) {
      const shown = typeof reason === "string" ? cleanDispatchText(reason, DISPATCH_REFUSAL_LOG_TEXT) : `<${typeof reason}>`;
      unknownReasons.push(`${truncate(peerId, DISPATCH_REFUSAL_LOG_TEXT)} (${shown})`);
      return [];
    }
    return [{ peerId, reason: reason as DispatchRefusalReason }];
  });
  if (unknownReasons.length > 0) {
    log.warn(`dispatch outcome: dropped ${unknownReasons.length} refusal(s) with a reason this broker does not know: ${unknownReasons.join(", ")}`);
  }
  return kept;
}

/** Rebuild explicitly so unrecognized input fields cannot cross the agent boundary. */
function sanitizeDispatchOutcome(v: unknown): DispatchRequestOutcome {
  const src = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const rawCards = Array.isArray(src.cards) ? src.cards.slice(0, DISPATCH_OUTCOME_MAX_CARDS) : [];
  const cards: DispatchedCard[] = rawCards.map((c) => {
    const card = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    return {
      id: cleanDispatchText(card.id, DISPATCH_OUTCOME_MAX_TEXT),
      title: cleanDispatchText(card.title, DISPATCH_OUTCOME_MAX_TEXT),
      kind: cleanDispatchText(card.kind, DISPATCH_OUTCOME_MAX_TEXT),
      matched: cleanDispatchTargets(card.matched),
      missing: cleanDispatchTargets(card.missing),
      ambiguous: cleanDispatchTargets(card.ambiguous),
      refused: cleanDispatchRefusals(card.refused),
      pending: cleanDispatchTargets(card.pending),
    };
  });
  return { cards, note: cleanDispatchText(src.note, DISPATCH_OUTCOME_MAX_TEXT) };
}

// Long-poll registry: /dispatch-request/add parks here until /dispatch-request
// /resolve settles the row. Keyed by REQUEST id, never by project_key: two
// leads triggering on one project are two rows, and each wakes only its own.
const dispatchRequestWaiters = new Map<string, Set<(r: DispatchRequest) => void>>();

function resolveDispatchRequestWaiters(request: DispatchRequest): void {
  const set = dispatchRequestWaiters.get(request.id);
  if (!set) return;
  dispatchRequestWaiters.delete(request.id);
  for (const fn of set) {
    try {
      fn(request);
    } catch (err) {
      log.error("dispatch-request: waiter callback threw", { id: request.id, err });
    }
  }
}

// --- Remote approvals (PLAN-notifications-mobiles N1) ---

// Notification lifetime. Only the NOTIFICATION expires: the session stays
// blocked and the Deck can still settle an expired_notif approval.
const APPROVAL_NOTIF_TTL_HOURS = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_APPROVAL_NOTIF_TTL_HOURS ?? "24", 10)
);
// Retention of SETTLED rows. Pending ones are never purged (they wait for a
// human, however long) — same rule as pending graph drafts.
const APPROVAL_TTL_DAYS = envDuration("CLAUDE_PEERS_APPROVAL_TTL_DAYS", {
  min: 1,
  max: 3650,
  fallback: 30,
  belowMin: "fallback",
});
// Anti-flood bound. A compromised sandboxed agent holding a session token can
// only spam its own operator (PLAN §6.8); this caps even that nuisance, and
// bounds unbounded DB growth from any producer.
const APPROVAL_MAX_PENDING = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_APPROVAL_MAX_PENDING ?? "200", 10)
);
// Informations never count against the cap above, nor questions against this
// one: a burst of informations must not make a real question fail with 429.
const APPROVAL_MAX_PENDING_INFO = Math.max(
  1,
  parseInt(process.env.CLAUDE_PEERS_APPROVAL_MAX_PENDING_INFO ?? "50", 10)
);

type ApprovalRow = {
  id: string;
  operator_id: string;
  origin_host: string;
  origin_user: string;
  project_key: string;
  group_id: string;
  from_peer: string;
  session_ref: string;
  tile_ref: string;
  reply_route: string;
  reply_token: string;
  reply_group: string;
  mergeable: number;
  absorbed_permission: number;
  informational: number;
  kind: string;
  title: string;
  question: string;
  options_json: string;
  status: string;
  answered_via: string | null;
  answer_kind: string | null;
  answer_text: string | null;
  created_at: string;
  notif_expires_at: string;
  answered_at: string | null;
  delivered_at: string | null;
  last_wait_at: string | null;
  producer_secret_hash: string;
  questions_json: string | null;
  answers_json: string | null;
  danger_json?: string | null;
  recommended_option?: number | null;
  author_instance_ref?: string | null;
  inbox_run_ref?: string | null;
  inbox_group_id?: string | null;
  close_reason?: string | null;
  closed_by_authority?: string | null;
  closed_by_peer_id_snapshot?: string | null;
};

/** A stored JSON column that fails to parse reads as null, with a trace. */
function parseStoredJson<T>(row: { id: string }, column: string, raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    log.error(`approval ${row.id}: unreadable ${column}`, err);
    return null;
  }
}

/**
 * An unknown stored value reads as 'pty', the column default, but leaves a
 * trace naming the row.
 */
function readReplyRoute(row: Pick<ApprovalRow, "id" | "reply_route">): ApprovalReplyRoute {
  if (row.reply_route === "channel" || row.reply_route === "hook" || row.reply_route === "pty") return row.reply_route;
  log.error(`approval ${row.id}: unknown reply_route '${row.reply_route}', read as pty`);
  return "pty";
}

/**
 * Public projection (hostile input #2): the wire shape carries no
 * instance_token, no from_token and no pid — only what an operator UI or a
 * notification channel legitimately needs.
 */
function rowToApproval(row: ApprovalRow): Approval {
  let options: string[] = [];
  try {
    const parsed = JSON.parse(row.options_json);
    if (Array.isArray(parsed)) options = parsed.filter((o): o is string => typeof o === "string");
  } catch (err) {
    // A malformed options blob must degrade to "no options", never 500 the
    // route -- but it is a real anomaly, so it is traced (no-silent-errors).
    log.error(`approval ${row.id}: unreadable options_json`, err);
  }
  const danger = parseStoredJson<ApprovalDanger[]>(row, "danger_json", row.danger_json ?? null) ?? [];
  const stored: unknown = row.recommended_option ?? null;
  const recommended =
    typeof stored === "number" && Number.isInteger(stored) && stored >= 0 && stored < options.length ? stored : null;
  if (stored !== null && recommended === null) {
    log.error(`approval ${row.id}: recommended_option ${String(stored)} is outside its ${options.length} options, read as none`);
  }
  return {
    id: row.id,
    operator_id: row.operator_id,
    origin: {
      host: row.origin_host,
      os_user_hash: row.origin_user,
      project_key: row.project_key,
      group_id: row.group_id,
      from_peer: row.from_peer,
      session_ref: row.session_ref,
      tile_ref: row.tile_ref ?? "",
    },
    // The ROUTE is public (the Deck must know whether to type); the routing
    // TOKEN never is -- same family as instance_token/from_token.
    reply_route: readReplyRoute(row),
    mergeable: row.mergeable !== 0,
    absorbed_permission: row.absorbed_permission !== 0,
    informational: row.informational !== 0,
    kind: row.kind as Approval["kind"],
    title: row.title,
    question: row.question,
    text_flags: approvalTextFlags(row.title, row.question, [...options, ...danger.map((d) => d.message)]),
    danger,
    options,
    recommended,
    status: row.status as ApprovalStatus,
    answered_via: (row.answered_via as ApprovalVia | null) ?? null,
    answer_kind: (row.answer_kind as Approval["answer_kind"]) ?? null,
    answer_text: row.answer_text,
    questions: parseStoredJson<ApprovalQuestion[]>(row, "questions_json", row.questions_json ?? null),
    answers: parseStoredJson<ApprovalAnswers>(row, "answers_json", row.answers_json ?? null),
    created_at: row.created_at,
    notif_expires_at: row.notif_expires_at,
    answered_at: row.answered_at,
    delivered_at: row.delivered_at,
    ...(row.author_instance_ref ? { author_instance_hint: instanceHint(row.author_instance_ref) } : {}),
    ...(row.status === "closed" && row.close_reason != null
      ? {
          close_reason: row.close_reason,
          closed_by_authority: row.closed_by_authority as InboxCloseAuthority,
          closed_by_peer_id: row.closed_by_peer_id_snapshot ?? null,
        }
      : {}),
  };
}

// Bounded nonce cache: a signed proof is single-use, so replaying a captured
// one inside the skew window is refused. Closes backlog B8 for this family.
const approvalNonces = new Map<string, number>();
const APPROVAL_NONCE_MAX = 10_000;

function rememberNonce(nonce: string, nowSec: number): boolean {
  if (approvalNonces.has(nonce)) return false;
  if (approvalNonces.size >= APPROVAL_NONCE_MAX) {
    // Drop everything older than twice the accepted skew; if that frees
    // nothing (pathological burst), drop the oldest half.
    const cutoff = nowSec - 2 * 120;
    for (const [k, ts] of approvalNonces) if (ts < cutoff) approvalNonces.delete(k);
    if (approvalNonces.size >= APPROVAL_NONCE_MAX) {
      let drop = Math.floor(approvalNonces.size / 2);
      for (const k of approvalNonces.keys()) {
        approvalNonces.delete(k);
        if (--drop <= 0) break;
      }
    }
  }
  approvalNonces.set(nonce, nowSec);
  return true;
}

/**
 * The database and nonce cache are injected here so the decision logic stays
 * free of the database driver and can be unit-tested against a fake.
 * This single instance is the only authenticator in the process -- any other
 * ad-hoc auth path would silently reopen what this consolidation closes.
 */
const approvalAuth = createApprovalAuth({
  queryOne: <T,>(sql: string, params: unknown[]): T | null =>
    db.query(sql).get(...(params as never[])) as T | null,
  queryAll: <T,>(sql: string, params: unknown[]): T[] =>
    db.query(sql).all(...(params as never[])) as T[],
  run: (sql: string, params: unknown[]): void => {
    db.run(sql, params as never[]);
  },
  resolveTrustedOperator,
  onTrustRefused: (trust) => {
    log.warn("notify: ignored answer for approval with an untrusted operator owner", {
      reason: trust.error,
      status: trust.status,
    });
  },
  rememberNonce,
  resolveInstanceBinding: bindingByRef,
  instanceOnTile: (instanceToken, groupId, tileHash) =>
    db
      .query(
        `SELECT 1 FROM peer_sessions s JOIN peers p ON p.instance_token = s.instance_token
          WHERE s.instance_token = ? AND s.group_id = ? AND s.desk_session_hash = ? AND p.status = 'active' LIMIT 1`
      )
      .get(instanceToken, groupId, tileHash) !== null,
});

// Long-poll registry: /approval/wait parks here until a claim resolves it.
const approvalWaiters = new Map<string, Set<(a: Approval) => void>>();

/**
 * Above the hook process's per-wait ceiling (under 30 s) plus a respawn of its
 * helper, so a hook process that is still looping never reads as gone.
 */
const HOOK_WAIT_STALE_MS = 45_000;

/**
 * Whether nobody is left to receive a verdict on a 'hook' row: no wait parked
 * now, and none started within HOOK_WAIT_STALE_MS. A row never waited on yet
 * counts from its creation. An unreadable stamp counts as gone, so the claim
 * is refused rather than recorded for nobody.
 */
function hookProducerGone(row: ApprovalRow, now: number = Date.now()): boolean {
  if (row.reply_route !== "hook" || (row.status !== "pending" && row.status !== "expired_notif")) return false;
  if (approvalWaiters.has(row.id)) return false;
  const last = Date.parse(row.last_wait_at ?? row.created_at);
  return !(Number.isFinite(last) && now - last < HOOK_WAIT_STALE_MS);
}

/**
 * Close a 'hook' row nobody waits on anymore, so neither an answer nor the
 * Deck's "needs you" flag outlives the CLI that raised it. The one definition
 * shared by every settling path and by the list the Deck polls. Returns true
 * only when this call closed the row; a row settled in between is left alone.
 */
function abandonIfHookProducerGone(row: ApprovalRow, scope: ApprovalScope, now: string): boolean {
  if (!hookProducerGone(row)) return false;
  const where = approvalWhere(scope);
  const closed = db.run(
    `UPDATE pending_approvals SET status = 'abandoned', answered_at = ?
      WHERE id = ? AND ${where.sql} AND status IN ('pending','expired_notif')`,
    [now, row.id, ...(where.params as never[])]
  );
  if (closed.changes === 0) return false;
  const gone = rowToApproval({ ...row, status: "abandoned", answered_at: now });
  const reason = "the session stopped waiting";
  log.info(`approval ${row.id}: ${reason}, row abandoned`);
  resolveApprovalWaiters(gone);
  void notifyRegistry.settle(gone, reason).catch((e) => log.error("notify: settle failed", e));
  return true;
}

/**
 * Whether a SESSION caller acting on a 'hook' row failed to present the
 * producer secret returned by its add. The operator credential needs none.
 * An empty stored hash never matches.
 */
function sessionLacksProducerSecret(body: Record<string, unknown>, row: ApprovalRow): boolean {
  if ((body.auth as ApprovalAuthProof | undefined)?.kind !== "session" || row.reply_route !== "hook") return false;
  const presented = typeof body.producer_secret === "string" ? body.producer_secret : "";
  const expected = Buffer.from(row.producer_secret_hash, "hex");
  const got = createHash("sha256").update(presented).digest();
  return !(expected.length === got.length && timingSafeEqual(expected, got));
}

function resolveApprovalWaiters(approval: Approval): void {
  const set = approvalWaiters.get(approval.id);
  if (!set) return;
  approvalWaiters.delete(approval.id);
  for (const fn of set) {
    try {
      fn(approval);
    } catch (err) {
      log.error(`approval waiter for ${approval.id} threw`, err);
    }
  }
}

/**
 * Resolve where the answer should be delivered (C-9).
 *
 * `channel` needs a live peer to push to. Only a peer_id crosses the wire; the
 * instance_token is looked up here and never leaves the broker. If the peer is
 * unknown or gone, we DOWNGRADE to 'pty' rather than silently accept a route
 * that can never deliver — the Deck's keystrokes then remain the fallback.
 */
function resolveReplyRoute(
  requested: string | undefined,
  replyPeerId: string | undefined,
  groupId: string
): { route: ApprovalReplyRoute; token: string; group: string } {
  // The producer itself waits for the verdict: there is no peer to resolve.
  if (requested === "hook") return { route: "hook", token: "", group: "" };
  if (requested !== "channel") return { route: "pty", token: "", group: "" };
  if (!replyPeerId || !groupId) return { route: "pty", token: "", group: "" };
  const peer = db
    .query(
      "SELECT instance_token FROM peers WHERE peer_id = ? AND group_id = ? AND status = 'active'"
    )
    .get(replyPeerId, groupId) as { instance_token: InstanceToken } | null;
  if (!peer) {
    log.info(`approval: peer '${replyPeerId}' not active in ${groupId} — falling back to pty`);
    return { route: "pty", token: "", group: "" };
  }
  return { route: "channel", token: peer.instance_token, group: groupId };
}

/**
 * Deliver how a question ended (an answer, or a close by another instance) to
 * the agent as a claude-peers message, sent from the reserved `operator`
 * sentinel.
 *
 * Reuses the ordinary message path wholesale (insert + WS push + poll
 * fallback): `resolveSenderMeta` already maps the sentinel to the `operator`
 * peer_id on every receive path. server.ts frames an answer so the agent ACTS
 * on it, and a close as information from another agent.
 */
function deliverApprovalAnswer(row: ApprovalRow): void {
  if (row.reply_route !== "channel" || !row.reply_token) return;
  // An information waits for nobody. It keeps the channel route because the
  // acknowledge, close and scoping paths all key on it; this guard is what
  // keeps both settle paths (operator ack, lead close) from pushing.
  if (row.informational !== 0) return;
  const outcome = settledOutcome({
    status: row.status as ApprovalStatus,
    answer_kind: (row.answer_kind as Approval["answer_kind"]) ?? null,
    answer_text: row.answer_text,
    close_reason: row.close_reason ?? undefined,
    closed_by_authority: (row.closed_by_authority as InboxCloseAuthority | null) ?? undefined,
    closed_by_peer_id: row.closed_by_peer_id_snapshot ?? null,
  });
  let text: string;
  switch (outcome.kind) {
    case "text":
      text = buildAnswerNotice(row.id, row.title, outcome.text);
      break;
    case "approved":
      text = buildAnswerNotice(row.id, row.title, "Approved.");
      break;
    case "rejected":
      text = buildAnswerNotice(row.id, row.title, "Rejected.");
      break;
    case "acknowledged":
      text = buildAnswerNotice(row.id, row.title, "Acknowledged, no answer.");
      break;
    case "closed":
      text = buildClosedNotice({
        id: row.id,
        title: row.title,
        closerPeerId: outcome.peer,
        authority: outcome.by,
        reason: outcome.reason,
      });
      break;
    // The agent already got the operator's answer through its own terminal.
    case "terminal":
    case "pending":
    case "gone":
      return;
  }
  const sentAt = new Date().toISOString();
  try {
    const messageId = recordMessageTx(
      OPERATOR_INSTANCE_TOKEN,
      row.reply_token as InstanceToken,
      row.reply_group as GroupId,
      text,
      sentAt,
      null,
      null,
      null
    );
    const ws = wsPool.get(row.reply_token as InstanceToken);
    if (ws && ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: "message",
          id: messageId,
          from_peer_id: OPERATOR_PEER_ID,
          from_summary: "",
          from_host: "",
          from_cwd: "",
          text,
          sent_at: sentAt,
        })
      );
    }
    // No markDelivered: same fire-and-forget contract as every other push.
  } catch (e) {
    // The answer is still recorded on the approval; losing the push must not
    // fail the claim (the operator's answer is not undone by a delivery hiccup).
    log.error(`approval ${row.id}: answer delivery failed`, e);
  }
}

function resolveAttestedAsker(
  body: ApprovalAddRequest & Record<string, unknown>
): { token: string; peer_id: string; group_id: string } | { error: string; status: number } {
  const token = typeof body.instance_token === "string" ? body.instance_token : "";
  const binding = bindingOfToken(token);
  const peer = db
    .query("SELECT peer_id, group_id FROM peers WHERE instance_token = ? AND status = 'active'")
    .get(token) as { peer_id: string; group_id: string } | null;
  if (!binding || !peer || peer.group_id !== binding.group_id) {
    return { error: "the asking instance is not registered in this run's group", status: 409 };
  }
  if (body.reply_peer_id !== undefined && body.reply_peer_id !== peer.peer_id) {
    return { error: "reply_peer_id contradicts the asking instance", status: 403 };
  }
  const declaredGroup = (body.origin as { group_id?: unknown } | undefined)?.group_id;
  if (typeof declaredGroup === "string" && declaredGroup !== "" && declaredGroup !== peer.group_id) {
    return { error: "origin.group_id contradicts the credential", status: 403 };
  }
  return { token, peer_id: peer.peer_id, group_id: peer.group_id };
}

/** The instance token an UNSIGNED channel question would reach, resolved like the answer route does. */
function unsignedChannelPeer(body: ApprovalAddRequest & Record<string, unknown>): string | null {
  const group = (body.origin as { group_id?: unknown } | undefined)?.group_id;
  if (typeof body.reply_peer_id !== "string" || typeof group !== "string" || !body.reply_peer_id || !group) return null;
  const peer = db
    .query("SELECT instance_token FROM peers WHERE peer_id = ? AND group_id = ? AND status = 'active'")
    .get(body.reply_peer_id, group) as { instance_token: string } | null;
  return peer?.instance_token ?? null;
}

function handleApprovalAdd(
  body: ApprovalAddRequest & Record<string, unknown>
): ApprovalAddResponse | { error: string; status: number } {
  // authorizeCreate returns a scope (for reads) and a stamp (for the insert);
  // neither is exposed to this handler, so it cannot choose what project_key
  // the new row carries.
  // That closes the path where a sandboxed agent reads project_key from the
  // request body to file under another project.
  // A v1 proof makes the question attested: only a channel question can carry
  // one, because the attested route is the instance named in the signed body.
  const attestedAsk = body.auth?.v !== undefined;
  if (attestedAsk && body.reply_route !== "channel") {
    return { error: "a v1 proof is only valid on a channel question", status: 400 };
  }
  const authorized = approvalAuth.authorizeCreate(body, attestedAsk ? { gate: INBOX_GATES.channel } : undefined);
  if (isAuthError(authorized)) return authorized;
  const { scope, stamp } = authorized;

  const draft = validateApprovalDraft(body);
  if (!draft.ok) return { error: draft.error, status: 400 };

  // The asking instance of an attested question, proven by the signed body. An
  // instance that was ever bound to a run cannot ask unsigned: dropping the
  // proof is not a way back to the unattested route.
  let asker: { token: string; peer_id: string; group_id: string } | null = null;
  if (attestedAsk) {
    const resolved = resolveAttestedAsker(body);
    if ("error" in resolved) return resolved;
    asker = resolved;
  } else if (body.reply_route === "channel") {
    const named = unsignedChannelPeer(body);
    if (named !== null && bindingOfToken(named) !== null) {
      return { error: "an attested instance must sign its channel questions", status: 401 };
    }
    if (body.auth?.kind === "session") {
      return {
        error:
          "a channel question from an agent must be attested by its Koryphaios Deck run; restart this session from the Deck, or ask the operator on screen",
        status: 403,
      };
    }
  }
  // A mergeable row is shared with any later raise on the same tile, so the
  // verdict the module returns to the engine could answer a dialog it did not
  // raise.
  if (body.reply_route === "hook" && draft.value.merge !== "never") {
    return { error: "reply_route hook requires merge never", status: 400 };
  }
  if (body.informational !== undefined && typeof body.informational !== "boolean") {
    return { error: "informational must be a boolean", status: 400 };
  }
  const informational = body.informational === true;
  if (
    informational &&
    (!asker ||
      draft.value.kind !== "question" ||
      draft.value.merge !== "never" ||
      draft.value.options.length > 0 ||
      draft.value.questions)
  ) {
    return {
      error: "an information is an attested channel question with merge never, no options and no questions",
      status: 400,
    };
  }

  // A session credential is pinned to its own session_ref: it can neither
  // impersonate another tile nor emit "anonymously". The comparison happens
  // inside the module (see assertStampSessionRef) so that this handler never
  // holds the credential's session_ref either -- only the verdict comes back.
  // The DRAFT's value is passed, not the raw body's: the validator strips
  // control bytes and trims, and comparing the raw form would refuse a caller
  // whose only sin was a trailing space.
  const pinned = assertStampSessionRef(stamp, draft.value.session_ref);
  if (pinned) return pinned;

  // De-duplication per tile: a permission keeps its own row, a question joins
  // the tile's pending permission, and a question with none is marked absorbed
  // once a permission arrives. A GUARDED REQUEST (`merge: 'never'`) neither
  // searches for a row to reuse nor is ever found by one: its verdict is
  // re-read by a caller gating an action.
  // The pending-count check keeps the session-pinned `approvalWhere` (a flood
  // cap is about THIS credential). The dedup SELECT uses `approvalTileWhere`
  // instead, deliberately wider (no session_ref), so the hook's session
  // credential and the Deck fallback's operator credential see the SAME
  // candidate rows regardless of arrival order (874e9053's asymmetry).
  const where = approvalWhere(scope);
  // A permission never reuses a row: the reused row would keep the previous
  // dialog's title while an Allow is typed into the new one. It always inserts,
  // and the older permissions of its tile are closed below.
  if (draft.value.tile_ref && draft.value.merge === "tile" && draft.value.kind !== "permission") {
    const tileWhere = approvalTileWhere(scope);
    const existing = db
      .query(
        `SELECT id, status FROM pending_approvals
          WHERE ${tileWhere.sql} AND tile_ref = ? AND mergeable = 1 AND status = 'pending'
          ORDER BY (kind = 'permission') DESC, created_at DESC LIMIT 1`
      )
      .get(...(tileWhere.params as never[]), draft.value.tile_ref) as {
      id: string;
      status: string;
    } | null;
    if (existing) {
      log.info(`approval: duplicate raise for tile ${draft.value.tile_ref} — reusing ${existing.id}`);
      // A permission row is excluded: it takes its own Allow.
      if (draft.value.tile_only) {
        db.run(
          `UPDATE pending_approvals SET absorbed_permission = 1
            WHERE ${tileWhere.sql} AND tile_ref = ? AND mergeable = 1 AND status = 'pending'
              AND kind <> 'permission' AND id = ?`,
          [...(tileWhere.params as never[]), draft.value.tile_ref, existing.id]
        );
      }
      // Only id + status: this branch can now match a row from a DIFFERENT
      // credential kind, so the caller must not read another producer's
      // title/question off it.
      return { approval: { id: existing.id, status: existing.status as ApprovalStatus } };
    }
  }

  // A tile permission closes the tile's older permission in the same write, so
  // that row does not count against the cap it is about to free.
  const replacesTilePermission = Boolean(draft.value.tile_ref) && draft.value.merge === "tile" && draft.value.kind === "permission";
  const pending = db
    .query(
      `SELECT COUNT(*) AS n FROM pending_approvals WHERE ${where.sql} AND status = 'pending'
         AND informational = ?
         AND NOT (? AND tile_ref = ? AND mergeable = 1 AND kind = 'permission')`
    )
    .get(
      ...(where.params as never[]),
      informational ? 1 : 0,
      replacesTilePermission ? 1 : 0,
      draft.value.tile_ref
    ) as { n: number };
  if (pending.n >= (informational ? APPROVAL_MAX_PENDING_INFO : APPROVAL_MAX_PENDING)) {
    return { error: "too many pending approvals", status: 429 };
  }

  const origin = (body.origin ?? {}) as Record<string, unknown>;
  const pick = (k: string): string => (typeof origin[k] === "string" ? (origin[k] as string) : "");
  const reply: { route: ApprovalReplyRoute; token: string; group: string } = asker
    ? { route: "channel", token: asker.token, group: asker.group_id }
    : resolveReplyRoute(
        typeof body.reply_route === "string" ? body.reply_route : undefined,
        typeof body.reply_peer_id === "string" ? body.reply_peer_id : undefined,
        pick("group_id")
      );
  // Checked on the RESOLVED route: a channel whose peer is gone falls back to
  // pty, and nothing can type structured answers into a terminal.
  if (draft.value.questions && reply.route === "pty") {
    return { error: "questions need a hook route, or a channel route to an active peer", status: 400 };
  }
  const now = new Date();
  const ttlHours = Math.max(
    1,
    Math.min(24 * 30, Number.isFinite(body.ttl_hours) ? Number(body.ttl_hours) : APPROVAL_NOTIF_TTL_HOURS)
  );
  // The three credential-derived columns come from the STAMP, as columns and
  // values this handler splices without ever reading. `operator_id`,
  // `project_key` and `session_ref` therefore cannot be chosen here, and the
  // absence of `pick("project_key")` below is the fix card 1def56da exists for.
  // `tile_ref` is declared by the producer, never proven, and it grants a blocking state.
  const stamped = stampInsert(stamp);
  const producerSecret = reply.route === "hook" ? randomBytes(32).toString("base64url") : "";
  const producerSecretHash = producerSecret ? createHash("sha256").update(producerSecret).digest("hex") : "";
  const id = randomUUID();
  const createdAt = now.toISOString();
  const notifExpiresAt = new Date(now.getTime() + ttlHours * 3600_000).toISOString();
  const superseded = db.transaction((): ApprovalRow[] => {
    db.run(
      `INSERT INTO pending_approvals
         (id, ${stamped.columns.join(", ")}, origin_host, origin_user, group_id, from_peer,
          tile_ref, mergeable, absorbed_permission, informational, reply_route, reply_token, reply_group, producer_secret_hash,
          kind, title, question, options_json, questions_json, danger_json, recommended_option, status, created_at, notif_expires_at${asker ? ", author_peer_id_snapshot" : ""})
       VALUES (?, ${stamped.columns.map(() => "?").join(", ")}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?${asker ? ", ?" : ""})`,
      [
        id,
        ...stamped.values,
        pick("host").slice(0, 128),
        pick("os_user_hash").slice(0, 64),
        asker ? asker.group_id : pick("group_id").slice(0, 64),
        asker ? asker.peer_id : pick("from_peer").slice(0, 128),
        draft.value.tile_ref,
        draft.value.merge === "tile" ? 1 : 0,
        draft.value.tile_only ? 1 : 0,
        informational ? 1 : 0,
        reply.route,
        reply.token,
        reply.group,
        producerSecretHash,
        draft.value.kind,
        draft.value.title,
        draft.value.question,
        JSON.stringify(draft.value.options),
        draft.value.questions ? JSON.stringify(draft.value.questions) : null,
        draft.value.danger.length > 0 ? JSON.stringify(draft.value.danger) : null,
        draft.value.recommended,
        createdAt,
        notifExpiresAt,
        ...(asker ? [asker.peer_id] : []),
      ]
    );
    if (!replacesTilePermission) return [];
    const tileWhere = approvalTileWhere(scope);

    // The CLI shows one permission dialog at a time: an older permission of
    // this tile describes a dialog that has left the screen. 'abandoned' rather
    // than 'answered_terminal' because nobody answered it; it is unsettleable
    // (a claim gets 409) and every reader treats it as gone.
    const older = db
      .query(
        `SELECT * FROM pending_approvals
          WHERE ${tileWhere.sql} AND tile_ref = ? AND mergeable = 1 AND kind = 'permission'
            AND status IN ('pending', 'expired_notif') AND id <> ?`
      )
      .all(...(tileWhere.params as never[]), draft.value.tile_ref, id) as ApprovalRow[];
    for (const row of older) {
      db.run(`UPDATE pending_approvals SET status = 'abandoned', answered_at = ? WHERE id = ?`, [createdAt, row.id]);
    }

    // The tile's open question now describes a dialog that has its own row: a
    // verdict on it would settle it while the CLI stays blocked. Marked only once
    // that row exists, so a refused raise leaves no question absorbed.
    const absorbed = db.run(
      `UPDATE pending_approvals SET absorbed_permission = 1
        WHERE ${tileWhere.sql} AND tile_ref = ? AND mergeable = 1 AND status = 'pending'
          AND kind <> 'permission'`,
      [...(tileWhere.params as never[]), draft.value.tile_ref]
    ).changes;
    if (absorbed > 0) log.info(`approval: ${absorbed} question(s) on tile ${draft.value.tile_ref} absorbed a permission raise`);
    return older;
  })();
  for (const row of superseded) {
    log.info(`approval: permission ${row.id} on tile ${draft.value.tile_ref} superseded by ${id}, closed as abandoned`);
    const closed = rowToApproval({ ...row, status: "abandoned", answered_at: createdAt });
    void notifyRegistry
      .settle(closed, "a newer dialog on the same tile")
      .catch((e) => log.error("notify: settle failed", e));
  }

  // Read the row back UNDER SCOPE rather than assembling the response from the
  // values that were just written. Two reasons, and the second is the one that
  // matters: the response has to carry `operator_id` and `origin.project_key`,
  // and building it by hand would mean holding those values in this handler
  // again -- the exact thing the stamp exists to prevent. Coming back through
  // the row makes the response a READ of what was stored, which is also what a
  // caller actually wants to be told.
  const row = db
    .query(`SELECT * FROM pending_approvals WHERE id = ? AND ${where.sql}`)
    .get(id, ...(where.params as never[])) as ApprovalRow | null;
  // Unreachable barring a concurrent DELETE between the two statements: the
  // INSERT above used this very scope's values, so the row matches it by
  // construction. Loud rather than a silent 500 from a null dereference.
  if (!row) {
    log.error(`approval ${id} vanished between insert and read-back`);
    return { error: "approval could not be stored", status: 500 };
  }
  const approval = rowToApproval(row);
  // The duplicate-raise branch above already logs its own reuse; this is the
  // nominal path's own line, and its absence was exactly what made two
  // reported occurrences of an unattributed blocking question untraceable
  // (card 55c5470e) -- a route that only journals its exceptional branch is
  // blind precisely when someone needs to find an ordinary one by timestamp.
  log.info(`approval: new ${approval.kind} raised (${approval.id}) tile=${approval.origin.tile_ref || "-"}`);
  // Ring the operator's channels. Fire-and-forget: the approval is already
  // durable, and a dead transport must never fail the producer's call.
  void notifyRegistry.fanOut(approval).catch((e) => log.error("notify: fan-out failed", e));
  return producerSecret ? { approval, producer_secret: producerSecret } : { approval };
}

/**
 * Settle an approval. THE arbiter of the whole feature: a conditional UPDATE
 * means exactly one caller wins and everyone else gets 409 — which is what
 * makes "answered in the Deck" and "answered on the phone" mutually
 * exclusive.
 *
 * `via='deck'` and `via='avatar'` may also settle an expired_notif approval:
 * the notification expired, the session did not (C-4). Both are signed by the
 * Deck's own operator key.
 */
function settleApproval(
  id: string,
  // Card 1def56da: was `operatorId: string`. THE point of the change is that
  // the arity stops growing with the dimensions -- adding `deck_session_id`
  // tomorrow changes shared/approval-scope.ts and nothing here, whereas the
  // scalar form would have needed a parameter, a placeholder and a call-site
  // edit in every caller, each of which can be forgotten independently.
  scope: ApprovalScope,
  via: ApprovalVia,
  answerKind: Approval["answer_kind"],
  answerText: string | null,
  status: "answered" | "acknowledged" | "answered_terminal",
  /** Validated JSON of an `answers` verdict; null for every other kind. */
  answersJson: string | null = null
): { approval: Approval } | { error: string; status: number; refused?: AnswerRefusal; state?: string } {
  const allowed = via === "deck" || via === "avatar" ? "('pending','expired_notif')" : "('pending')";
  const now = new Date().toISOString();
  const where = approvalWhere(scope);
  // Every settling path runs through here, the phone gateways included, so a
  // verdict nobody waits for anymore is refused on all of them at once.
  const current = db
    .query(`SELECT * FROM pending_approvals WHERE id = ? AND ${where.sql}`)
    .get(id, ...(where.params as never[])) as ApprovalRow | null;
  // Not closed: settled by someone else in between; the UPDATE below then
  // answers with its own 409.
  if (current && abandonIfHookProducerGone(current, scope, now)) {
    return {
      error: "the session is no longer waiting for this answer (closed or restarted): answer it in its terminal",
      status: 410,
      refused: "session-gone",
    };
  }
  // A permission dialog only takes allow/deny keystrokes: free text would be
  // typed into the chooser. A row that absorbed a permission takes no verdict
  // at all: its dialog has its own row, and only a terminal answer closes it.
  // Checked inside the UPDATE so a permission absorbed between a read and this
  // write is refused too. A question typed into a tile takes text, never an
  // Approve: nothing offers one, so a forged one is refused.
  const res = db.run(
    `UPDATE pending_approvals
        SET status = ?, answered_via = ?, answer_kind = ?, answer_text = ?, answers_json = ?, answered_at = ?
      WHERE id = ? AND ${where.sql} AND status IN ${allowed}
        AND NOT (kind = 'permission' AND COALESCE(?, '') = 'text')
        AND NOT (absorbed_permission = 1 AND COALESCE(?, '') IN ('allow', 'deny', 'text', 'answers'))
        AND NOT (reply_route = 'hook' AND questions_json IS NOT NULL AND COALESCE(?, '') IN ('allow', 'deny', 'text'))
        AND NOT (kind = 'question' AND reply_route NOT IN ('channel', 'hook') AND COALESCE(?, '') = 'allow')
        AND NOT (informational = 1 AND COALESCE(?, '') <> '')`,
    [
      status,
      via,
      answerKind,
      answerText,
      answersJson,
      now,
      id,
      ...(where.params as never[]),
      answerKind,
      answerKind,
      answerKind,
      answerKind,
      answerKind,
    ]
  );
  if (res.changes === 0) {
    // The existence probe is scoped TOO. Unscoped it would answer 409 for a row
    // belonging to another project, which both leaks its existence and tells
    // the caller a lie: from where it stands, that approval is not settled, it
    // is not theirs.
    const existing = db
      .query(
        `SELECT kind, status, absorbed_permission, informational, reply_route, questions_json FROM pending_approvals WHERE id = ? AND ${where.sql}`
      )
      .get(id, ...(where.params as never[])) as {
      kind: string;
      status: string;
      absorbed_permission: number;
      informational: number;
      reply_route: string;
      questions_json: string | null;
    } | null;
    if (!existing) return { error: "unknown approval", status: 404 };
    const settleable = allowed.includes(`'${existing.status}'`);
    if (existing.informational !== 0 && answerKind !== null && settleable) {
      return { error: "an information takes no answer, only an acknowledgement", status: 422, refused: "information-only" };
    }
    if (existing.kind === "permission" && answerKind === "text" && settleable) {
      return { error: "a permission takes allow or deny, not a text answer", status: 422, refused: "verdict-only" };
    }
    if (existing.absorbed_permission !== 0 && answerKind !== null && settleable) {
      return { error: "this question is answered on its tile", status: 422, refused: "on-tile" };
    }
    if (
      existing.kind === "question" &&
      existing.reply_route !== "channel" &&
      existing.reply_route !== "hook" &&
      answerKind === "allow" &&
      settleable
    ) {
      return { error: "a question takes a written answer, not an allow", status: 422, refused: "text-only" };
    }
    if (
      existing.reply_route === "hook" &&
      existing.questions_json !== null &&
      (answerKind === "allow" || answerKind === "deny" || answerKind === "text") &&
      settleable
    ) {
      return { error: "a module waits on these questions: answer them with answer_kind answers", status: 422, refused: "answers-only" };
    }
    return { error: "already-settled", status: 409, state: existing.status };
  }
  // Scoped as well, though the UPDATE above has just proved ownership: an
  // unscoped read here was safe only BECAUSE of what ran before it, which is
  // exactly the pattern that lets a later reorder become a leak with no diff to
  // point at (docs/DESIGN-APPROVAL-SCOPE.md §1.1).
  const row = db
    .query(`SELECT * FROM pending_approvals WHERE id = ? AND ${where.sql}`)
    .get(id, ...(where.params as never[])) as ApprovalRow;
  const approval = rowToApproval(row);
  // C-9: when the agent is at its prompt, the broker itself hands the answer
  // over as a peer message -- no keystrokes, and it works for sessions the
  // Deck does not own (a plain `claude` in a terminal, or another machine).
  deliverApprovalAnswer(row);
  resolveApprovalWaiters(approval);
  return { approval };
}

function handleApprovalClaim(
  body: ApprovalClaimRequest & Record<string, unknown>
): ApprovalClaimResponse | { error: string; status: number; state?: string } {
  const id = typeof body.id === "string" ? body.id : "";
  // Card 1def56da: the id is read BEFORE authorization because authorizeTarget
  // resolves the object first and answers about THAT object, which is the whole
  // reason the targeted family gets its own function. An empty id still has to
  // be refused as a 400 rather than silently resolving nothing.
  const authorized = approvalAuth.authorizeTarget<ApprovalRow>(body, "claim", id ? [id] : []);
  if (isAuthError(authorized)) return authorized;
  const { scope } = authorized;
  if (!id) return { error: "id is required", status: 400 };
  const via = (body.via ?? "deck") as ApprovalVia;
  if (!APPROVAL_VIAS.includes(via)) return { error: "unknown via", status: 400 };
  const target = authorized.rows[0];
  if (body.answers !== undefined && body.answer_kind !== "answers") {
    return { error: "answers needs answer_kind answers", status: 400 };
  }
  if (body.handback === true) {
    if (
      body.terminal !== undefined ||
      body.acknowledge !== undefined ||
      body.answer_kind !== undefined ||
      body.answer_text !== undefined
    ) {
      return { error: "handback excludes terminal, acknowledge, answer_kind and answer_text", status: 400 };
    }
    // Only a module waiting on its own row can give the dialog back to the
    // native menu; any other route has no one to hand it to.
    if (target && target.reply_route !== "hook") {
      return { error: "only a hook-route request can be handed back to the terminal", status: 422 };
    }
    const handed = settleApproval(id, scope, via, null, null, "answered_terminal");
    if (!("error" in handed)) {
      void notifyRegistry.settle(handed.approval, via).catch((e) => log.error("notify: settle failed", e));
    }
    return handed;
  }
  if (body.terminal === true) {
    if (body.acknowledge !== undefined || body.answer_kind !== undefined || body.answer_text !== undefined) {
      return { error: "terminal excludes acknowledge, answer_kind and answer_text", status: 400 };
    }
    // Only the Deck sees its own tiles: a terminal answer has no other witness.
    if (via !== "deck") return { error: "a terminal answer is settled via deck only", status: 400 };
    // A guarded request gates an action on its verdict: a tile's terminal
    // answer says nothing about it.
    if (authorized.rows[0]?.mergeable === 0) {
      return { error: "only a tile notification can be answered in the terminal", status: 422 };
    }
    const closed = settleApproval(id, scope, via, null, null, "answered_terminal");
    if (!("error" in closed)) {
      void notifyRegistry.settle(closed.approval, via).catch((e) => log.error("notify: settle failed", e));
    }
    return closed;
  }
  if (body.acknowledge === true) {
    if (body.answer_kind !== undefined || body.answer_text !== undefined) {
      return { error: "acknowledge excludes answer_kind and answer_text", status: 400 };
    }
    // Only a non-mergeable channel-route question (an ask_operator ticket) can
    // be acknowledged: a mergeable row may have absorbed a later permission
    // raise for the same tile, whose dialog would stay blocked on screen while
    // the item vanished from the inbox.
    const row = authorized.rows[0];
    if (row && (row.kind === "permission" || row.reply_route !== "channel" || row.mergeable !== 0)) {
      return { error: "only a channel-route question can be acknowledged", status: 422 };
    }
    const acked = settleApproval(id, scope, via, null, null, "acknowledged");
    if (!("error" in acked)) {
      void notifyRegistry.settle(acked.approval, via).catch((e) => log.error("notify: settle failed", e));
    }
    return acked;
  }
  const answerKind = body.answer_kind;
  if (!answerKind || !APPROVAL_ANSWER_KINDS.includes(answerKind)) {
    return { error: "answer_kind must be allow|deny|text|answers", status: 400 };
  }

  if (answerKind === "answers") {
    if (body.answer_text !== undefined) return { error: "answers excludes answer_text", status: 400 };
    if (!target) return { error: "unknown approval", status: 404 };
    const questions = parseStoredJson<ApprovalQuestion[]>(target, "questions_json", target.questions_json ?? null);
    if (!questions) return { error: "this request has no questions to answer", status: 422 };
    // A structured answer can only be handed back by the module or as a
    // message; nothing types it into a terminal.
    if (readReplyRoute(target) === "pty") {
      return { error: "answers need a hook or channel route", status: 422 };
    }
    const valid = validateApprovalAnswers(questions, body.answers);
    if (!valid.ok) return { error: `answers: ${valid.error}`, status: 400 };
    const answered = settleApproval(
      id,
      scope,
      via,
      "answers",
      valid.value.summary,
      "answered",
      JSON.stringify(valid.value.answers)
    );
    if (!("error" in answered)) {
      void notifyRegistry.settle(answered.approval, via).catch((e) => log.error("notify: settle failed", e));
    }
    return answered;
  }

  let answerText: string | null = null;
  if (typeof body.answer_text === "string" && body.answer_text.length > 0) {
    // The answer is remote input that will be typed into a PTY: flatten it
    // here so no consumer can forget (hostile input, PLAN §6.3).
    const clean = sanitizeAnswerForPty(body.answer_text);
    if (!clean.ok) return { error: `answer_text: ${clean.error}`, status: 400 };
    answerText = clean.value;
  }
  if (answerKind === "text" && !answerText) {
    return { error: "answer_text is required for a text answer", status: 400 };
  }

  const settled = settleApproval(id, scope, via, answerKind, answerText, "answered");
  if (!("error" in settled)) {
    // Answered in the Deck: every phone copy must stop looking actionable.
    void notifyRegistry.settle(settled.approval, via).catch((e) =>
      log.error("notify: settle failed", e)
    );
  }
  return settled;
}

async function handleApprovalWait(
  body: ApprovalWaitRequest & Record<string, unknown>
): Promise<ApprovalWaitResponse | { error: string; status: number }> {
  const id = typeof body.id === "string" ? body.id : "";
  // authorizeTarget resolves the row under scope and returns it in one round
  // trip, combining what would otherwise be a separate id + operator_id lookup.
  // The session pin lives inside scope-building, so a handler needing it cannot
  // skip it.
  const authorized = approvalAuth.authorizeTarget<ApprovalRow>(body, "wait", id ? [id] : []);
  if (isAuthError(authorized)) return authorized;
  if (!id) return { error: "id is required", status: 400 };

  const row = authorized.rows[0] ?? null;
  // Same 404 whether it never existed or falls outside the caller's scope:
  // never confirm the existence of another operator's -- or another project's
  // -- approval. The scoping preserves that indistinguishability by
  // construction, since an out-of-scope row simply does not come back.
  // A wrong producer secret reads exactly like an unknown id, so another tile
  // of the same window learns nothing about the row.
  if (!row || sessionLacksProducerSecret(body, row)) return { error: "unknown approval", status: 404 };
  const where = approvalWhere(authorized.scope);
  const stampWait = (): void => {
    db.run(`UPDATE pending_approvals SET last_wait_at = ? WHERE id = ? AND ${where.sql}`, [
      new Date().toISOString(),
      id,
      ...(where.params as never[]),
    ]);
  };
  stampWait();
  // A hook row's notification expiring says nothing about its hook process,
  // which is still waiting: returning at once would only make it poll in a loop.
  const parkable = row.status === "pending" || (row.reply_route === "hook" && row.status === "expired_notif");
  if (!parkable) return { approval: rowToApproval(row) };

  const timeoutSec = approvalWaitTimeoutSec(body.timeout_sec, row.reply_route);
  if (typeof body.timeout_sec === "number" && timeoutSec < body.timeout_sec) {
    log.info(`approval ${id}: wait capped at ${timeoutSec} s (asked ${body.timeout_sec} s)`);
  }

  return await new Promise<ApprovalWaitResponse>((resolve) => {
    let done = false;
    const settle = (value: ApprovalWaitResponse): void => {
      if (done) return;
      done = true;
      const set = approvalWaiters.get(id);
      if (set) {
        set.delete(onClaim);
        if (set.size === 0) approvalWaiters.delete(id);
      }
      clearTimeout(timer);
      // Stamped at the END as well: the staleness window then runs from when
      // the hook process was last answered, so the gap before its next wait
      // (helper respawn included) does not eat into it.
      try {
        stampWait();
      } catch (err) {
        log.error(`approval ${id}: could not stamp the end of a wait`, err);
      }
      resolve(value);
    };
    const onClaim = (approval: Approval): void => settle({ approval });
    const timer = setTimeout(() => {
      settle({ pending: true });
    }, timeoutSec * 1000);
    // A long poll must never keep the process alive on its own.
    timer.unref?.();
    let set = approvalWaiters.get(id);
    if (!set) {
      set = new Set();
      approvalWaiters.set(id, set);
    }
    set.add(onClaim);
  });
}

/**
 * Close one's own pending guarded row without a verdict (answered_terminal,
 * answer_kind stays null). A mergeable row is refused: it may carry another
 * producer's dialog for the same tile. A session may only withdraw a 'hook'
 * row, and only with its producer secret: every tile of a window holds the
 * same session credential.
 */
function handleApprovalWithdraw(
  body: ApprovalWithdrawRequest & Record<string, unknown>
): ApprovalWithdrawResponse | { error: string; status: number; state?: string } {
  const id = typeof body.id === "string" ? body.id : "";
  const authorized = approvalAuth.authorizeTarget<ApprovalRow>(body, "withdraw", id ? [id] : []);
  if (isAuthError(authorized)) return authorized;
  if (!id) return { error: "id is required", status: 400 };
  const row = authorized.rows[0] ?? null;
  if (!row || sessionLacksProducerSecret(body, row)) return { error: "unknown approval", status: 404 };
  if (row.mergeable !== 0) return { error: "only a guarded request (merge never) can be withdrawn", status: 422 };
  if ((body.auth as ApprovalAuthProof | undefined)?.kind === "session" && row.reply_route !== "hook") {
    return { error: "a session may only withdraw a hook-route request", status: 422 };
  }

  const where = approvalWhere(authorized.scope);
  const closedAt = new Date().toISOString();
  const res = db.run(
    `UPDATE pending_approvals SET status = 'answered_terminal', answered_at = ?
      WHERE id = ? AND ${where.sql} AND status IN ('pending','expired_notif')`,
    [closedAt, id, ...(where.params as never[])]
  );
  if (res.changes === 0) {
    const current = db
      .query(`SELECT status FROM pending_approvals WHERE id = ? AND ${where.sql}`)
      .get(id, ...(where.params as never[])) as { status: string } | null;
    return { error: "already-settled", status: 409, ...(current ? { state: current.status } : {}) };
  }
  const approval = rowToApproval({ ...row, status: "answered_terminal", answered_at: closedAt });
  log.info(`approval ${id}: withdrawn by its session`);
  resolveApprovalWaiters(approval);
  // Withdrawn because the dialog was answered or dismissed on the tile itself.
  void notifyRegistry.settle(approval, "terminal").catch((e) => log.error("notify: settle failed", e));
  return { approval };
}

type MessageEntryRow = {
  entry_id: string;
  operator_id: string;
  run_ref: string;
  group_id: string;
  project_key: string;
  message_id: number;
  sent_at: string;
  author_instance_ref: string;
  author_peer_id_snapshot: string;
  reply_token: string;
  excerpt: string;
  state: "open" | "responded" | "closed";
  settled_at: string | null;
  responded_reply_id: string | null;
  responded_message_id: number | null;
  closed_by_authority: string | null;
  closed_by_peer_id_snapshot: string | null;
  close_reason: string | null;
};

/** Public projection of a registry row: a pick-list, so a new column stays private until named here. */
function messageEntryView(row: MessageEntryRow): InboxMessageEntryView {
  return {
    entry_id: row.entry_id,
    message_id: row.message_id,
    sent_at: row.sent_at,
    excerpt: row.excerpt,
    state: row.state,
    settled_at: row.settled_at,
    ...(row.state === "closed" && row.close_reason !== null
      ? {
          close_reason: row.close_reason,
          closed_by_authority: row.closed_by_authority as InboxCloseAuthority,
          closed_by_peer_id: row.closed_by_peer_id_snapshot,
        }
      : {}),
  };
}

/** Slim state projection for the Deck: no entry id, excerpt or token, so a new column stays private until named here. */
function messageEntryStateView(row: MessageEntryRow): InboxEntryStateView {
  return {
    message_id: row.message_id,
    sent_at: row.sent_at,
    state: row.state,
    settled_at: row.settled_at,
    ...(row.state === "closed" && row.close_reason !== null
      ? {
          close_reason: row.close_reason,
          closed_by_authority: row.closed_by_authority as InboxCloseAuthority,
          closed_by_peer_id: row.closed_by_peer_id_snapshot,
        }
      : {}),
  };
}

type HandlerFailure = { error: string; status: number; state?: string };

/**
 * Closes one entry of the caller's run without an answer. The object is
 * resolved inside the actor's scope FIRST (an id of another run reads exactly
 * like an unknown one), then the actor's authority is checked, then the shape
 * of the row, then the conditional UPDATE decides the single winner against a
 * concurrent answer. The reason is agent text: it is stored and returned, and
 * never written to a log or sent to a phone channel.
 */
function handleInboxClose(
  body: InboxCloseRequest & Record<string, unknown>
): InboxCloseResponse | HandlerFailure {
  const actor = approvalAuth.verifyInboxAction(body, "inbox-close");
  if (isAuthError(actor)) return actor;
  const reason = validateCloseReason(body.reason);
  if (!reason.ok) return { error: reason.error, status: 400 };
  const entryId = body.entry_id;
  if (typeof entryId !== "string") return { error: "entry_id is required", status: 400 };
  if (!isInboxEntryId(entryId)) return { error: "entry_id has an unknown form", status: 400 };
  const isMessage = entryId.startsWith("m_");

  const closure = inboxActorClosure(actor);
  const now = new Date().toISOString();
  const authorToken = String(body.author?.payload.instance_token ?? "");
  const closerPeer =
    (
      db
        .query("SELECT peer_id FROM peers WHERE instance_token = ? AND status = 'active'")
        .get(authorToken) as { peer_id: string } | null
    )?.peer_id ?? null;

  if (isMessage) {
    const where = messageEntryActorWhere(actor);
    const row = db
      .query(`SELECT * FROM inbox_message_entries WHERE entry_id = ? AND ${where.sql}`)
      .get(entryId, ...(where.params as never[])) as MessageEntryRow | null;
    if (!row) return { error: "unknown entry", status: 404 };
    if (
      !authorizeInboxEntry(actor, {
        operator_id: row.operator_id,
        run_ref: row.run_ref,
        group_id: row.group_id,
        project_key: row.project_key,
        author_instance_ref: row.author_instance_ref,
      })
    ) {
      log.warn("inbox close refused: the actor may not act on this entry", {
        entry_id: row.entry_id,
        authority: closure.authority,
      });
      return { error: "not allowed on this entry", status: 403 };
    }
    const res = db.run(
      `UPDATE inbox_message_entries
          SET state = 'closed', settled_at = ?, closed_by_authority = ?, closed_by_instance_ref = ?,
              closed_by_peer_id_snapshot = ?, close_reason = ?, reply_token = ''
        WHERE entry_id = ? AND ${where.sql} AND state = 'open'`,
      [now, closure.authority, closure.authorInstanceRef, closerPeer, reason.value, entryId, ...(where.params as never[])]
    );
    const after = db
      .query(`SELECT * FROM inbox_message_entries WHERE entry_id = ? AND ${where.sql}`)
      .get(entryId, ...(where.params as never[])) as MessageEntryRow | null;
    if (res.changes === 0 || after === null) return { error: "entry-settled", status: 409, state: after?.state ?? "gone" };
    log.info(`inbox entry ${entryId}: closed by ${closure.authority}`);
    return { entry: messageEntryView(after) };
  }

  const actorWhere = approvalActorWhere(actor);
  const row = db
    .query(`SELECT * FROM pending_approvals WHERE id = ? AND ${actorWhere.sql}`)
    .get(entryId, ...(actorWhere.params as never[])) as ApprovalRow | null;
  if (!row) return { error: "unknown entry", status: 404 };
  if (
    !authorizeInboxEntry(actor, {
      operator_id: row.operator_id,
      run_ref: row.inbox_run_ref ?? null,
      group_id: row.inbox_group_id ?? null,
      project_key: row.project_key,
      author_instance_ref: row.author_instance_ref ?? null,
    })
  ) {
    log.warn("inbox close refused: the actor may not act on this entry", {
      entry_id: row.id,
      authority: closure.authority,
    });
    return { error: "not allowed on this entry", status: 403 };
  }
  if (row.reply_route !== "channel" || row.kind !== "question" || row.mergeable !== 0) {
    return { error: "not-closable", status: 422 };
  }
  const res = db.run(
    `UPDATE pending_approvals
        SET status = 'closed', answered_at = ?, closed_by_authority = ?, closed_by_instance_ref = ?,
            closed_by_peer_id_snapshot = ?, close_reason = ?
      WHERE id = ? AND ${actorWhere.sql} AND status IN ('pending','expired_notif')
        AND reply_route = 'channel' AND kind = 'question' AND mergeable = 0`,
    [now, closure.authority, closure.authorInstanceRef, closerPeer, reason.value, entryId, ...(actorWhere.params as never[])]
  );
  const after = db
    .query(`SELECT * FROM pending_approvals WHERE id = ? AND ${actorWhere.sql}`)
    .get(entryId, ...(actorWhere.params as never[])) as ApprovalRow | null;
  if (res.changes === 0 || after === null) return { error: "already-settled", status: 409, state: after?.status ?? "gone" };
  const approval = rowToApproval(after);
  log.info(`approval ${entryId}: closed by ${closure.authority}`);
  // The asker's own tool result is its delivery; compared on the instance token,
  // since a lead may close another tile's question and must still push.
  if (authorToken !== row.reply_token) deliverApprovalAnswer(after);
  resolveApprovalWaiters(approval);
  void notifyRegistry.settle(approval, "closed").catch((e) => log.error("notify: settle failed", e));
  return { entry: approval };
}

const INBOX_LIST_PAGE = 20;
const INBOX_LIST_TEXT_MAX = 280;
const INBOX_CURSOR_MAX = 256;
const INBOX_CURSOR_TIME_MAX = 40;

type InboxListCursor = { t: string; id: string };

/** base64url of `{"t":<created_at>,"id":<entry id>}`, the last row a page traversed. */
function parseInboxCursor(raw: unknown): InboxListCursor | null | HandlerFailure {
  if (raw === undefined) return null;
  const refused = { error: "cursor is invalid", status: 400 };
  if (typeof raw !== "string" || raw.length === 0 || raw.length > INBOX_CURSOR_MAX) return refused;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    // The refusal reaches the caller as a 400; the cursor is agent text and is not logged.
    return refused;
  }
  const c = parsed as { t?: unknown; id?: unknown } | null;
  if (
    typeof c !== "object" || c === null ||
    typeof c.t !== "string" || c.t.length > INBOX_CURSOR_TIME_MAX || !Number.isFinite(Date.parse(c.t)) ||
    !isInboxEntryId(c.id)
  ) {
    return refused;
  }
  return { t: c.t, id: c.id };
}

function cutText(s: string, max: number): string {
  const points = Array.from(s);
  return points.length <= max ? s : points.slice(0, max).join("");
}

type InboxListMessageRow = Pick<
  MessageEntryRow,
  "entry_id" | "operator_id" | "run_ref" | "group_id" | "project_key" | "message_id" | "sent_at" | "author_instance_ref" | "author_peer_id_snapshot" | "excerpt"
> & { created_at: string };

type InboxListQuestionRow = {
  id: string;
  operator_id: string;
  project_key: string;
  inbox_run_ref: string | null;
  inbox_group_id: string | null;
  author_instance_ref: string | null;
  author_peer_id_snapshot: string | null;
  title: string;
  question: string;
  created_at: string;
  reply_route: string;
  kind: string;
  mergeable: number;
  informational: number;
};

type InboxListCandidate = { at: number; id: string; createdAt: string; allowed: boolean; item: InboxListItem };

/**
 * The open entries of the caller's run, oldest first, one page at a time.
 * Both tables are read inside the actor's scope and ordered on
 * (julianday(created_at), id), never on the TEXT of the timestamp. The cursor
 * is the last row the page TRAVERSED, so a row the per-row authorization drops
 * is never read again and a close between two pages neither skips nor repeats.
 * Read only, and nothing of the content is logged.
 */
function handleInboxList(body: InboxListRequest & Record<string, unknown>): InboxListResponse | HandlerFailure {
  const actor = approvalAuth.verifyInboxAction(body, "inbox-list");
  if (isAuthError(actor)) return actor;
  const cursor = parseInboxCursor(body.cursor);
  if (cursor !== null && "error" in cursor) return cursor;
  const after = cursor
    ? { sql: " AND (julianday(created_at) > julianday(?) OR (julianday(created_at) = julianday(?) AND {id} > ?))", params: [cursor.t, cursor.t, cursor.id] }
    : { sql: "", params: [] as string[] };

  const msgWhere = messageEntryActorWhere(actor);
  const messages = db
    .query(
      `SELECT entry_id, operator_id, run_ref, group_id, project_key, message_id, sent_at,
              author_instance_ref, author_peer_id_snapshot, excerpt, created_at
         FROM inbox_message_entries
        WHERE ${msgWhere.sql} AND state = 'open'${after.sql.replace("{id}", "entry_id")}
        ORDER BY julianday(created_at), entry_id LIMIT ?`
    )
    .all(...(msgWhere.params as never[]), ...(after.params as never[]), INBOX_LIST_PAGE + 1) as InboxListMessageRow[];
  const actorWhere = approvalActorWhere(actor);
  const questions = db
    .query(
      `SELECT id, operator_id, project_key, inbox_run_ref, inbox_group_id, author_instance_ref,
              author_peer_id_snapshot, title, question, created_at, reply_route, kind, mergeable, informational
         FROM pending_approvals
        WHERE ${actorWhere.sql} AND status IN ('pending','expired_notif') AND inbox_run_ref IS NOT NULL${after.sql.replace("{id}", "id")}
        ORDER BY julianday(created_at), id LIMIT ?`
    )
    .all(...(actorWhere.params as never[]), ...(after.params as never[]), INBOX_LIST_PAGE + 1) as InboxListQuestionRow[];

  const candidates: InboxListCandidate[] = [
    ...messages.map((r) => ({
      at: Date.parse(r.created_at),
      id: r.entry_id,
      createdAt: r.created_at,
      allowed: authorizeInboxEntry(actor, {
        operator_id: r.operator_id,
        run_ref: r.run_ref,
        group_id: r.group_id,
        project_key: r.project_key,
        author_instance_ref: r.author_instance_ref,
      }),
      item: {
        id: r.entry_id,
        type: "message" as const,
        author: r.author_peer_id_snapshot,
        created_at: r.created_at,
        text: cutText(r.excerpt, INBOX_LIST_TEXT_MAX),
        closable: true,
        message_id: r.message_id,
        sent_at: r.sent_at,
      },
    })),
    ...questions.map((r) => ({
      at: Date.parse(r.created_at),
      id: r.id,
      createdAt: r.created_at,
      allowed: authorizeInboxEntry(actor, {
        operator_id: r.operator_id,
        run_ref: r.inbox_run_ref,
        group_id: r.inbox_group_id,
        project_key: r.project_key,
        author_instance_ref: r.author_instance_ref,
      }),
      item: {
        id: r.id,
        type: r.informational !== 0 ? ("information" as const) : ("question" as const),
        author: r.author_peer_id_snapshot,
        created_at: r.created_at,
        text: cutText(`${r.title} -- ${r.question}`, INBOX_LIST_TEXT_MAX),
        closable: r.reply_route === "channel" && r.kind === "question" && r.mergeable === 0,
      },
    })),
  ];
  candidates.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const page = candidates.slice(0, INBOX_LIST_PAGE);
  const last = page[page.length - 1];
  const nextCursor =
    candidates.length > INBOX_LIST_PAGE && last
      ? Buffer.from(JSON.stringify({ t: last.createdAt, id: last.id })).toString("base64url")
      : null;
  return { entries: page.filter((c) => c.allowed).map((c) => c.item), next_cursor: nextCursor };
}

type ReplyOutcome =
  | { kind: "unknown" }
  | { kind: "replayed"; messageId: number | null }
  | { kind: "settled"; state: string }
  | { kind: "gone" }
  | { kind: "sent"; messageId: number; token: InstanceToken; groupId: string; text: string; sentAt: string };

// IMMEDIATE takes the write lock at the first statement, so a second broker on
// the same database cannot answer the same entry twice.
const replyToMessageEntryTx = db.transaction(
  (
    key: { operatorId: string; runRef: string; groupId: string; messageId: number; sentAt: string },
    replyId: string,
    text: string,
    now: string
  ): ReplyOutcome => {
    const row = db
      .query(
        `SELECT * FROM inbox_message_entries
          WHERE operator_id = ? AND run_ref = ? AND group_id = ? AND message_id = ? AND sent_at = ?`
      )
      .get(key.operatorId, key.runRef, key.groupId, key.messageId, key.sentAt) as MessageEntryRow | null;
    if (!row) return { kind: "unknown" };
    if (row.state === "responded" && row.responded_reply_id === replyId) {
      return { kind: "replayed", messageId: row.responded_message_id };
    }
    if (row.state !== "open") return { kind: "settled", state: row.state };
    const target = db
      .query(
        "SELECT instance_token FROM peers WHERE instance_token = ? AND group_id = ? AND status = 'active' AND via IS NULL"
      )
      .get(row.reply_token, row.group_id) as { instance_token: InstanceToken } | null;
    const binding = bindingOfToken(row.reply_token);
    if (
      !target ||
      !binding ||
      !sameRunScope(binding, {
        operator_id: row.operator_id,
        run_ref: row.run_ref,
        group_id: row.group_id,
        project_key: row.project_key,
      })
    ) {
      return { kind: "gone" };
    }
    const inserted = insertMessage.run(DECK_INSTANCE_TOKEN, row.reply_token, row.group_id, text, now);
    const messageId = Number(inserted.lastInsertRowid);
    const settled = db.run(
      `UPDATE inbox_message_entries
          SET state = 'responded', settled_at = ?, responded_reply_id = ?, responded_message_id = ?, reply_token = ''
        WHERE entry_id = ? AND state = 'open'`,
      [now, replyId, messageId, row.entry_id]
    );
    if (settled.changes !== 1) throw new Error(`inbox entry ${row.entry_id}: reply lost the state race inside its own transaction`);
    return { kind: "sent", messageId, token: target.instance_token, groupId: row.group_id, text, sentAt: now };
  }
);

/**
 * The operator's reply to ONE deposit of a run. The message insert and the
 * transition to `responded` commit together: never a message sent to a closed
 * entry, never an entry settled without its message. The target is the author
 * INSTANCE recorded at deposit, so a peer_id taken over by another instance
 * receives nothing.
 */
function handleOperatorInboxReply(
  body: OperatorInboxReplyRequest
): OperatorInboxReplyResponse | HandlerFailure {
  const groupId = body.group_id;
  if (!groupId) return { error: "group_id is required", status: 400 };
  if (!groupMayCarryOperatorInbox(groupId)) {
    log.warn(`operator-inbox/reply: refused reply in a secret-less group`, { group_id: groupId });
    return { error: `The operator inbox does not exist in the '${groupId}' group: it pins no secret`, status: 403 };
  }
  const secretError = checkGroupSecret(groupId, body.group_secret_hash ?? null);
  if (secretError) return secretError;
  const admitted = admitRunRead(body, "inbox-reply");
  if ("error" in admitted) return admitted;
  if (typeof body.text !== "string" || body.text.length === 0 || body.text.length > MESSAGE_TEXT_MAX) {
    return { error: `text must be a non-empty string of at most ${MESSAGE_TEXT_MAX} characters`, status: 400 };
  }
  if (typeof body.reply_id !== "string" || !INBOX_RUN_REF_RE.test(body.reply_id)) {
    return { error: "reply_id must be a UUID", status: 400 };
  }
  if (typeof body.message_id !== "number" || !Number.isInteger(body.message_id)) {
    return { error: "message_id must be an integer", status: 400 };
  }
  if (typeof body.sent_at !== "string" || body.sent_at.length === 0 || body.sent_at.length > 64) {
    return { error: "sent_at must be a string of at most 64 characters", status: 400 };
  }
  const now = new Date().toISOString();
  const outcome = replyToMessageEntryTx.immediate(
    {
      operatorId: admitted.scope.operator_id,
      runRef: admitted.scope.run_ref,
      groupId,
      messageId: body.message_id,
      sentAt: body.sent_at,
    },
    body.reply_id,
    body.text,
    now
  );
  switch (outcome.kind) {
    case "unknown":
      return { error: "unknown entry", status: 404 };
    case "replayed":
      return { ok: true, replayed: true, message_id: outcome.messageId };
    case "settled":
      return { error: "entry-settled", status: 409, state: outcome.state };
    case "gone":
      return { error: "author-gone", status: 410 };
    case "sent":
      updateLastActivity.run(outcome.sentAt, outcome.token);
      pushDeckMessage(outcome.token, outcome.messageId, outcome.text, outcome.sentAt);
      return { ok: true, message_id: outcome.messageId };
  }
}

function requestedRunRef(body: { run_ref?: unknown }): string {
  return typeof body.run_ref === "string" ? body.run_ref.toLowerCase() : "";
}

function handleApprovalList(
  body: ApprovalListRequest & Record<string, unknown>
): ApprovalListResponse | { error: string; status: number } {
  // Card 1def56da: `authorizeQuery`, because this handler resolves no object --
  // it IS the query. The mandatory-project_key refusal that card 4df14b5b
  // shipped here has moved INTO the module (resolveProjectKey), where it now
  // covers all four handlers instead of this one. Its reason is unchanged and
  // worth keeping in sight: two Deck windows on two different repos share one
  // operator_id, so operator_id alone lets one window's blocking questions leak
  // into the other's Courrier, and an omitted project_key used to mean "see
  // everything" -- which is the leak itself.
  const authorized = approvalAuth.authorizeQuery(body, "list");
  if (isAuthError(authorized)) return authorized;

  const where = approvalWhere(authorized.scope);
  // The Deck lights a tile's flag from this list: a hook row whose module
  // stopped waiting must not stay pending until someone tries to answer it.
  const now = new Date().toISOString();
  const hookRows = db
    .query(
      `SELECT * FROM pending_approvals WHERE ${where.sql} AND reply_route = 'hook' AND status IN ('pending','expired_notif')`
    )
    .all(...(where.params as never[])) as ApprovalRow[];
  for (const row of hookRows) abandonIfHookProducerGone(row, authorized.scope, now);
  // The identity clause is interpolated first and literally, not pushed into
  // the filters array, so a reader -- and an automated discipline check -- can
  // see the scope in the statement itself rather than trusting that whatever
  // later populated the array still includes it.
  const filters: string[] = [];
  const params: unknown[] = [...where.params];
  // An attested channel question belongs to the run that raised it. No run_ref
  // matches no run, so an attested row is never shown to a caller that names none.
  filters.push("(inbox_run_ref IS NULL OR inbox_run_ref = ?)");
  params.push(requestedRunRef(body));
  if (typeof body.status === "string" && body.status) {
    filters.push("status = ?");
    params.push(body.status);
  }
  if (body.undelivered_only) filters.push("status = 'answered' AND delivered_at IS NULL");
  const rows = db
    .query(
      `SELECT * FROM pending_approvals WHERE ${where.sql}` +
        filters.map((c) => ` AND ${c}`).join("") +
        ` ORDER BY created_at DESC LIMIT 500`
    )
    // The scope fields are always strings at runtime; the opaque array type is
    // just the module's deliberately loose return type. The cast here satisfies
    // the driver's tuple-length overloads without claiming anything false about
    // the actual values.
    .all(...(params as never[])) as ApprovalRow[];
  return { approvals: rows.map(rowToApproval) };
}

function handleApprovalDelivered(
  body: ApprovalDeliveredRequest & Record<string, unknown>
): ApprovalDeliveredResponse | { error: string; status: number } {
  const ids = Array.isArray(body.ids) ? body.ids.filter((i): i is string => typeof i === "string") : [];
  // Card 1def56da. A BATCH: every id must be scoped, not just the first. The
  // loop below composes the same clause for each, so a caller cannot slip one
  // foreign id into an otherwise legitimate batch and have it marked delivered.
  const authorized = approvalAuth.authorizeTarget<ApprovalRow>(body, "list", ids.slice(0, 200));
  if (isAuthError(authorized)) return authorized;
  if (ids.length === 0) return { marked: 0 };
  const where = approvalWhere(authorized.scope);
  const now = new Date().toISOString();
  let marked = 0;
  const runRef = requestedRunRef(body);
  const tx = db.transaction(() => {
    for (const id of ids.slice(0, 200)) {
      marked += db.run(
        `UPDATE pending_approvals SET delivered_at = ?
          WHERE id = ? AND ${where.sql} AND delivered_at IS NULL
            AND (inbox_run_ref IS NULL OR inbox_run_ref = ?)`,
        [now, id, ...(where.params as never[]), runRef]
      ).changes;
    }
  });
  tx();
  return { marked };
}

/**
 * Connect a channel: the Deck hands over the channel's secret (operator-signed),
 * the broker seals it and starts the gateway. This is why the operator never
 * needs shell access to the broker host.
 *
 * Telegram and Discord are enrolled with a BOT TOKEN. ntfy has no bot: what is
 * sealed there is a small config object — the server plus the two topics the
 * broker mints — and the phone is enrolled by scanning it (`mobile_payload`).
 */
async function handleChannelConnect(
  body: Record<string, unknown>
): Promise<
  | {
      kind: string;
      label: string;
      hint: string;
      pairing_code: string;
      deep_link: string;
      invite_url: string;
      mobile_payload: string;
    }
  | { error: string; status: number }
> {
  // Card 1def56da: `authenticateOperator`, not one of the `authorize*` family.
  // A notification channel BELONGS to an operator, so `operator_id` here is the
  // business key and not a scope this handler could delegate. What the split
  // buys is the other direction: holding an identity, this handler cannot build
  // a clause on `pending_approvals` -- `approvalWhere` takes a scope, and no
  // exported function turns an identity into one.
  const auth = approvalAuth.authenticateOperator(body, "channels");
  if (isAuthError(auth)) return auth;

  const kind = typeof body.kind === "string" ? (body.kind as ChannelKind) : ("" as ChannelKind);
  if (kind !== "telegram" && kind !== "discord" && kind !== "ntfy") {
    return { error: "kind must be telegram|discord|ntfy", status: 400 };
  }

  let sealed: string;
  let hint: string;
  /** The candidate secret in the clear, so it can be vetted before storing. */
  let plain: string;
  let ntfyConfig: NtfyConfig | null = null;
  if (kind === "ntfy") {
    const server = normalizeNtfyServer(typeof body.server === "string" ? body.server : "");
    if (!server.ok) return { error: server.error, status: 400 };
    // The topics ARE the secret: ntfy has no per-topic identity, so an
    // unguessable name plus (optionally) an access token is the whole lock.
    // Reusing the previous ones on a reconnect would keep a revoked phone
    // subscribed, so a reconnect always mints fresh ones.
    ntfyConfig = {
      server: server.value,
      topic_notif: randomBytes(NTFY_TOPIC_HEX_LEN / 2).toString("hex"),
      topic_replies: randomBytes(NTFY_TOPIC_HEX_LEN / 2).toString("hex"),
      token: typeof body.token === "string" ? body.token.trim().slice(0, 256) : "",
    };
    plain = JSON.stringify(ntfyConfig);
    sealed = sealSecret(secretKey, plain);
    // Not a token fragment here: the server is what the operator needs to
    // recognise the row, and it is not a secret.
    hint = new URL(ntfyConfig.server).host.slice(0, 64);
  } else {
    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!token) return { error: "token is required", status: 400 };
    plain = token;
    sealed = sealSecret(secretKey, token);
    hint = secretHint(token);
  }

  // VET FIRST, PERSIST SECOND. Writing the new secret up front and deleting it
  // again on failure destroyed a working, paired channel whenever the operator
  // hit Connect with the relay briefly unreachable or an address mistyped: the
  // old sealed config was already overwritten and its gateway already stopped.
  // `startChannel` with a candidate touches nothing until the provider accepts.
  const me = await startChannel(auth.operator_id, kind, plain);
  if (!me) {
    return {
      error: kind === "ntfy" ? "the ntfy server refused these settings" : "the provider refused this token",
      status: 400,
    };
  }

  db.run(
    `INSERT INTO approval_channel_secrets (operator_id, kind, secret_enc, hint, label, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(operator_id, kind) DO UPDATE SET
       secret_enc = excluded.secret_enc, hint = excluded.hint,
       label = excluded.label, created_at = excluded.created_at`,
    [auth.operator_id, kind, sealed, hint, me.label, new Date().toISOString()]
  );

  // ntfy only: the topics just changed, so a binding pointing at the old one
  // addresses a topic nobody publishes to any more. Telegram and Discord keep
  // theirs — an address there is a chat id, which a new token does not move.
  if (kind === "ntfy") {
    db.run("DELETE FROM approval_channels WHERE operator_id = ? AND kind = 'ntfy'", [auth.operator_id]);
  }

  // One-shot pairing code: the operator sends it to the bot (or scans it into
  // the app), which binds their address. Short-lived on purpose, and 96 bits
  // rather than 32 — it is a primary key with no conflict handling, so a
  // birthday collision would throw after the topics had already been minted.
  const code = randomBytes(12).toString("base64url");
  db.run(
    `INSERT INTO approval_pairing_codes (code, operator_id, kind, expires_at) VALUES (?, ?, ?, ?)`,
    [code, auth.operator_id, kind, new Date(Date.now() + 30 * 60_000).toISOString()]
  );
  // Everything the operator still has to do, handed over ready to use: a deep
  // link they can scan for Telegram, an invite URL for Discord (the bot must
  // share a server with them before it may DM — error 50278 otherwise), and for
  // ntfy the QR payload the app scans.
  return {
    kind,
    label: me.label,
    hint,
    pairing_code: code,
    deep_link: kind === "telegram" ? `https://t.me/${me.label}?start=${code}` : "",
    invite_url:
      kind === "discord" && me.appId
        ? `https://discord.com/oauth2/authorize?client_id=${me.appId}&scope=bot&permissions=0`
        : "",
    // CREDENTIAL, not a link: it carries the topics and the access token.
    mobile_payload: ntfyConfig ? encodePairingPayload({ ...ntfyConfig, code }) : "",
  };
}

async function handleChannelDisconnect(
  body: Record<string, unknown>
): Promise<{ removed: number } | { error: string; status: number }> {
  // Card 1def56da: `authenticateOperator`, not one of the `authorize*` family.
  // A notification channel BELONGS to an operator, so `operator_id` here is the
  // business key and not a scope this handler could delegate. What the split
  // buys is the other direction: holding an identity, this handler cannot build
  // a clause on `pending_approvals` -- `approvalWhere` takes a scope, and no
  // exported function turns an identity into one.
  const auth = approvalAuth.authenticateOperator(body, "channels");
  if (isAuthError(auth)) return auth;
  const kind = typeof body.kind === "string" ? (body.kind as ChannelKind) : ("" as ChannelKind);
  if (!kind) return { error: "kind is required", status: 400 };

  await releaseChannel(auth.operator_id, kind);
  db.run("DELETE FROM approval_channel_secrets WHERE operator_id = ? AND kind = ?", [
    auth.operator_id,
    kind,
  ]);
  const removed = db.run("DELETE FROM approval_channels WHERE operator_id = ? AND kind = ?", [
    auth.operator_id,
    kind,
  ]).changes;
  db.run("DELETE FROM approval_pairing_codes WHERE operator_id = ? AND kind = ?", [
    auth.operator_id,
    kind,
  ]);
  return { removed };
}

function handleChannelList(
  body: Record<string, unknown>
): { channels: Array<Record<string, unknown>> } | { error: string; status: number } {
  // Card 1def56da: `authenticateOperator`, not one of the `authorize*` family.
  // A notification channel BELONGS to an operator, so `operator_id` here is the
  // business key and not a scope this handler could delegate. What the split
  // buys is the other direction: holding an identity, this handler cannot build
  // a clause on `pending_approvals` -- `approvalWhere` takes a scope, and no
  // exported function turns an identity into one.
  const auth = approvalAuth.authenticateOperator(body, "channels");
  if (isAuthError(auth)) return auth;
  const secrets = db
    .query("SELECT kind, hint, label FROM approval_channel_secrets WHERE operator_id = ?")
    .all(auth.operator_id) as Array<{ kind: string; hint: string; label: string }>;
  const bindings = db
    .query("SELECT kind, address, label FROM approval_channels WHERE operator_id = ? AND enabled = 1")
    .all(auth.operator_id) as Array<{ kind: string; address: string; label: string }>;
  const ready = new Set(notifyRegistry.readyKinds(auth.operator_id));
  // The token NEVER comes back -- only a 4-character hint of it.
  return {
    channels: (["telegram", "discord", "ntfy"] as ChannelKind[]).map((kind) => {
      const secret = secrets.find((x) => x.kind === kind);
      const bound = bindings.filter((b) => b.kind === kind);
      return {
        kind,
        configured: !!secret,
        connected: !!secret && ready.has(kind),
        bot_label: secret?.label ?? "",
        token_hint: secret?.hint ?? "",
        paired: bound.length,
        // Addresses are the operator's own account ids; the labels are enough
        // for the UI and keep the ids out of the renderer.
        paired_labels: bound.map((b) => b.label).filter(Boolean),
      };
    }),
  };
}

const INBOX_TTL_MAX_HOURS = 24;
const INBOX_GROUP_ID_MAX = 128;
const INBOX_CALLER_REF_MAX = 128;
const INBOX_RUN_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INBOX_AUTHORITIES: ReadonlySet<string> = new Set(["author", "lead", "supervisor"]);

interface InboxTokenRow {
  operator_id: string;
  public_key: string;
  session_ref: string;
  project_key: string;
  revoked_at: string | null;
  expires_at: string;
  inbox_purpose: string | null;
  run_ref: string | null;
  group_id: string | null;
  parent_token_id: string | null;
  caller_ref: string | null;
  authority: string | null;
  tile_hash: string | null;
}

const INBOX_TOKEN_COLUMNS =
  "operator_id, public_key, session_ref, project_key, revoked_at, expires_at, inbox_purpose, run_ref, group_id, parent_token_id, caller_ref, authority, tile_hash";
const INBOX_DESK_SESSION_MAX = 128;

/**
 * Inbox run roots and mandates. The scope of a token is fixed at mint: a
 * second mint or a renewal that differs on ANY dimension is a conflict, never
 * an update, because a scope that could move would let a credential change run.
 */
function handleInboxTokenMint(
  body: ApprovalTokenMintRequest & Record<string, unknown>
): ApprovalTokenMintResponse | { error: string; status: number } {
  // Authenticated with a v1 proof for this exact gate: a legacy proof signed
  // for a plain mint can never open an Inbox credential.
  const auth = approvalAuth.authenticateInbox(body, "mint-token", INBOX_GATES.mint);
  if (isAuthError(auth)) return auth;

  const inbox = body.inbox as unknown;
  if (typeof inbox !== "object" || inbox === null || (inbox as { version?: unknown }).version !== 1) {
    return { error: "inbox.version must be 1", status: 400 };
  }
  const block = inbox as Record<string, unknown>;

  const sessionPublicKey = typeof body.session_public_key === "string" ? body.session_public_key : "";
  const sessionRef = typeof body.session_ref === "string" ? body.session_ref.trim().slice(0, 128) : "";
  if (!sessionPublicKey) return { error: "session_public_key is required", status: 400 };
  if (!sessionRef) return { error: "session_ref is required", status: 400 };

  // typeof + isFinite, never a coercion: Number(null) is 0 and Number("5") is 5.
  const rawTtl = body.ttl_hours === undefined ? INBOX_TTL_MAX_HOURS : body.ttl_hours;
  if (typeof rawTtl !== "number" || !Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > INBOX_TTL_MAX_HOURS) {
    return { error: `ttl_hours must be a number in (0, ${INBOX_TTL_MAX_HOURS}]`, status: 400 };
  }
  const ttlHours = rawTtl;

  const rawProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawProjectKey) return { error: "project_key is required", status: 400 };
  const projectKeyCheck = validateProjectKey(rawProjectKey);
  if (!projectKeyCheck.ok) {
    return { error: `project_key is invalid (${projectKeyCheck.reason})`, status: 400 };
  }
  const mintCaseRefusal = projectKeyCaseRefusal(rawProjectKey);
  if (mintCaseRefusal) return { error: mintCaseRefusal, status: 400 };

  const now = new Date();
  const nowIso = now.toISOString();
  let expiresMs = now.getTime() + ttlHours * 3600_000;

  let purpose: "run" | "mandate";
  let projectKey = rawProjectKey;
  let runRef: string;
  let groupId: string;
  let parentTokenId: string | null = null;
  let callerRef: string | null = null;
  let authority: string | null = null;
  let tileHash: string | null = null;

  if (block.kind === "run") {
    const rawRun = typeof block.run_ref === "string" ? block.run_ref.toLowerCase() : "";
    if (!INBOX_RUN_REF_RE.test(rawRun)) return { error: "inbox.run_ref must be a UUID", status: 400 };
    const rawGroup = typeof block.group_id === "string" ? block.group_id : "";
    if (rawGroup.length === 0 || rawGroup.length > INBOX_GROUP_ID_MAX) {
      return { error: "inbox.group_id is required", status: 400 };
    }
    purpose = "run";
    runRef = rawRun;
    groupId = rawGroup;
  } else if (block.kind === "mandate") {
    const parentId = typeof block.parent_token_id === "string" ? block.parent_token_id : "";
    const caller = typeof block.caller_ref === "string" ? block.caller_ref : "";
    if (!parentId) return { error: "inbox.parent_token_id is required", status: 400 };
    if (caller.length === 0 || caller.length > INBOX_CALLER_REF_MAX) {
      return { error: "inbox.caller_ref is required", status: 400 };
    }
    if (typeof block.authority !== "string" || !INBOX_AUTHORITIES.has(block.authority)) {
      return { error: "inbox.authority must be author, lead or supervisor", status: 400 };
    }
    const deskSession = typeof block.desk_session === "string" ? block.desk_session.trim() : "";
    if (deskSession.length === 0 || deskSession.length > INBOX_DESK_SESSION_MAX) {
      return { error: "inbox.desk_session must be 1..128 characters", status: 400 };
    }
    // Only a LIVE run root of the same operator can parent a mandate: no
    // mandate-to-mandate chain, and the scope is copied, never chosen.
    const parent = db
      .query(`SELECT ${INBOX_TOKEN_COLUMNS} FROM approval_session_tokens WHERE token_id = ? AND operator_id = ?`)
      .get(parentId, auth.operator_id) as InboxTokenRow | null;
    if (
      !parent ||
      parent.inbox_purpose !== "run" ||
      parent.revoked_at !== null ||
      parent.expires_at <= nowIso ||
      !parent.run_ref ||
      !parent.group_id
    ) {
      return { error: "mandate parent is not a live run token", status: 409 };
    }
    if (parent.project_key !== rawProjectKey) {
      return { error: "mandate project_key must match its parent", status: 409 };
    }
    // A mandate never outlives the run credential it hangs from.
    expiresMs = Math.min(expiresMs, Date.parse(parent.expires_at));
    purpose = "mandate";
    projectKey = parent.project_key;
    runRef = parent.run_ref;
    groupId = parent.group_id;
    parentTokenId = parentId;
    callerRef = caller;
    authority = block.authority;
    tileHash = deskSessionHash(deskSession);
  } else {
    return { error: "inbox.kind must be run or mandate", status: 400 };
  }

  const tokenId = deriveTokenId(sessionPublicKey);
  const existing = db
    .query(`SELECT ${INBOX_TOKEN_COLUMNS} FROM approval_session_tokens WHERE token_id = ?`)
    .get(tokenId) as InboxTokenRow | null;
  if (existing?.revoked_at) return { error: "session-token-revoked", status: 409 };

  const expiresAt = new Date(expiresMs).toISOString();
  const capabilities = { renew_only: true, inbox_provenance: 1 } as const;
  const sameScope = (row: InboxTokenRow): boolean =>
    row.operator_id === auth.operator_id &&
    row.public_key === sessionPublicKey &&
    row.session_ref === sessionRef &&
    row.project_key === projectKey &&
    row.inbox_purpose === purpose &&
    row.run_ref === runRef &&
    row.group_id === groupId &&
    row.parent_token_id === parentTokenId &&
    row.caller_ref === callerRef &&
    row.authority === authority &&
    row.tile_hash === tileHash;

  if (body.renew_only === true) {
    if (!existing || !sameScope(existing) || existing.expires_at <= nowIso) {
      return { error: "session token is not renewable", status: 409 };
    }
    const renewal = db.run(
      `UPDATE approval_session_tokens
          SET expires_at = ?
        WHERE token_id = ? AND operator_id = ? AND public_key = ?
          AND session_ref = ? AND project_key = ? AND inbox_purpose = ?
          AND run_ref = ? AND group_id = ?
          AND parent_token_id IS ? AND caller_ref IS ? AND authority IS ? AND tile_hash IS ?
          AND revoked_at IS NULL AND expires_at > ?`,
      [
        expiresAt, tokenId, auth.operator_id, sessionPublicKey,
        sessionRef, projectKey, purpose, runRef, groupId,
        parentTokenId, callerRef, authority, tileHash, nowIso,
      ]
    );
    if (renewal.changes !== 1) return { error: "session token is not renewable", status: 409 };
    return { token_id: tokenId, expires_at: expiresAt, capabilities };
  }

  if (existing) {
    if (!sameScope(existing)) return { error: "inbox token scope is immutable", status: 409 };
    // Expiration is terminal, even when the immutable scope still matches.
    const reissue = db.run(
      "UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ? AND revoked_at IS NULL AND expires_at > ?",
      [expiresAt, tokenId, nowIso]
    );
    if (reissue.changes !== 1) return { error: "session token is expired", status: 409 };
    return { token_id: tokenId, expires_at: expiresAt, capabilities };
  }
  db.run(
    `INSERT INTO approval_session_tokens
       (token_id, operator_id, public_key, session_ref, project_key, created_at, expires_at, revoked_at,
        inbox_purpose, inbox_version, run_ref, group_id, parent_token_id, caller_ref, authority, tile_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, ?, ?)`,
    [
      tokenId, auth.operator_id, sessionPublicKey, sessionRef, projectKey, nowIso, expiresAt,
      purpose, runRef, groupId, parentTokenId, callerRef, authority, tileHash,
    ]
  );
  return { token_id: tokenId, expires_at: expiresAt, capabilities };
}

function handleApprovalTokenMint(
  body: ApprovalTokenMintRequest & Record<string, unknown>
): ApprovalTokenMintResponse | { error: string; status: number } {
  if (body.inbox !== undefined) return handleInboxTokenMint(body);
  const auth = approvalAuth.authenticateOperator(body, "mint-token");
  if (isAuthError(auth)) return auth;

  const sessionPublicKey = typeof body.session_public_key === "string" ? body.session_public_key : "";
  const sessionRef = typeof body.session_ref === "string" ? body.session_ref.trim().slice(0, 128) : "";
  if (!sessionPublicKey) return { error: "session_public_key is required", status: 400 };
  if (!sessionRef) return { error: "session_ref is required", status: 400 };

  const ttlHours = body.renew_only === true
    ? 24
    : Math.max(1, Math.min(24 * 30, Number.isFinite(body.ttl_hours) ? Number(body.ttl_hours) : 24));
  const rawProjectKey = typeof body.project_key === "string" ? body.project_key : "";
  if (!rawProjectKey) return { error: "project_key is required", status: 400 };
  // A refusal, not a truncation: silently truncating an oversized project_key
  // would mint a second, colliding key for the same project instead of
  // surfacing the malformed input.
  const projectKeyCheck = validateProjectKey(rawProjectKey);
  if (!projectKeyCheck.ok) {
    return { error: `project_key is invalid (${projectKeyCheck.reason})`, status: 400 };
  }
  const mintCaseRefusal = projectKeyCaseRefusal(rawProjectKey);
  if (mintCaseRefusal) return { error: mintCaseRefusal, status: 400 };
  const projectKey = rawProjectKey;
  const tokenId = deriveTokenId(sessionPublicKey);
  const existing = db.query("SELECT revoked_at, inbox_purpose FROM approval_session_tokens WHERE token_id = ?").get(tokenId) as { revoked_at: string | null; inbox_purpose: string | null } | null;
  if (existing?.revoked_at) return { error: "session-token-revoked", status: 409 };
  // A legacy mint or renewal never touches an Inbox credential: its scope is
  // immutable and only an Inbox mint (v1 proof) may re-issue it.
  if (existing && existing.inbox_purpose !== null) return { error: "token is an inbox credential", status: 409 };
  const now = new Date();
  const nowIso = now.toISOString();
  // A second live token on a run root's session_ref would share its approval
  // scope, attested channel questions included.
  const heldByRoot = db
    .query(
      `SELECT 1 FROM approval_session_tokens
        WHERE operator_id = ? AND project_key = ? AND session_ref = ?
          AND inbox_purpose = 'run' AND revoked_at IS NULL AND expires_at > ?
        LIMIT 1`
    )
    .get(auth.operator_id, projectKey, sessionRef, nowIso);
  if (heldByRoot) return { error: "session_ref is held by a live inbox root", status: 409 };
  const expiresAt = new Date(now.getTime() + ttlHours * 3600_000).toISOString();
  const capabilities = { renew_only: true } as const;
  if (body.renew_only === true) {
    const renewal = db.run(
      `UPDATE approval_session_tokens
         SET expires_at = ?
       WHERE token_id = ? AND operator_id = ? AND public_key = ?
         AND session_ref = ? AND project_key = ? AND inbox_purpose IS NULL
         AND revoked_at IS NULL AND expires_at > ?`,
      [expiresAt, tokenId, auth.operator_id, sessionPublicKey, sessionRef, projectKey, nowIso]
    );
    if (renewal.changes !== 1) return { error: "session token is not renewable", status: 409 };
    return { token_id: tokenId, expires_at: expiresAt, capabilities };
  }
  db.run(
    `INSERT INTO approval_session_tokens
       (token_id, operator_id, public_key, session_ref, project_key, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(token_id) DO UPDATE SET
       expires_at = excluded.expires_at, revoked_at = NULL,
       project_key = excluded.project_key
       WHERE approval_session_tokens.inbox_purpose IS NULL`,
    [tokenId, auth.operator_id, sessionPublicKey, sessionRef, projectKey, nowIso, expiresAt]
  );
  return { token_id: tokenId, expires_at: expiresAt, capabilities };
}

/**
 * A mandate hangs from a run root, so it ends with it. Run after every revoke:
 * a mandate whose parent is revoked is revoked in the same call, whichever
 * filter (token_id or session_ref) revoked the parent and whatever session_ref
 * the mandate itself carries.
 */
function revokeMandatesOfRevokedParents(operatorId: string, nowIso: string): number {
  return db.run(
    `UPDATE approval_session_tokens
        SET revoked_at = ?
      WHERE inbox_purpose = 'mandate' AND revoked_at IS NULL AND operator_id = ?
        AND parent_token_id IN (
          SELECT token_id FROM approval_session_tokens
           WHERE operator_id = ? AND revoked_at IS NOT NULL
        )`,
    [nowIso, operatorId, operatorId]
  ).changes;
}

function handleApprovalTokenRevoke(
  body: ApprovalTokenRevokeRequest & Record<string, unknown>
): ApprovalTokenRevokeResponse | { error: string; status: number } {
  const auth = approvalAuth.authenticateOperator(body, "mint-token");
  if (isAuthError(auth)) return auth;
  const now = new Date().toISOString();
  if (typeof body.token_id === "string" && body.token_id) {
    const tokenId = body.token_id;
    const revokeRootAndMandates = db.transaction(() => {
      const r = db.run(
        "UPDATE approval_session_tokens SET revoked_at = ? WHERE token_id = ? AND operator_id = ? AND revoked_at IS NULL",
        [now, tokenId, auth.operator_id]
      );
      return r.changes + revokeMandatesOfRevokedParents(auth.operator_id, now);
    });
    return { revoked: revokeRootAndMandates() };
  }
  if (typeof body.session_ref === "string" && body.session_ref) {
    const sessionRef = body.session_ref;
    const revokeSessionAndMandates = db.transaction(() => {
      const r = db.run(
        "UPDATE approval_session_tokens SET revoked_at = ? WHERE session_ref = ? AND operator_id = ? AND revoked_at IS NULL",
        [now, sessionRef, auth.operator_id]
      );
      return r.changes + revokeMandatesOfRevokedParents(auth.operator_id, now);
    });
    return { revoked: revokeSessionAndMandates() };
  }
  return { error: "token_id or session_ref is required", status: 400 };
}

/**
 * Expire the NOTIFICATION of overdue pending approvals, and purge settled ones
 * past the retention window. Pending rows are never deleted.
 */
function sweepApprovals(): { expired: number; purged: number } {
  const expired = db.run(
    `UPDATE pending_approvals SET status = 'expired_notif'
      WHERE status = 'pending' AND notif_expires_at < ?`,
    [new Date().toISOString()]
  ).changes;
  const purged = db.run(
    `DELETE FROM pending_approvals
      WHERE status IN ('answered','abandoned','acknowledged','answered_terminal','closed') AND julianday(created_at) < julianday('now', ?)`,
    [`-${APPROVAL_TTL_DAYS} days`]
  ).changes;
  const entriesDropped = db.run(
    `DELETE FROM inbox_message_entries
      WHERE julianday(created_at) < julianday('now', ?)
        AND NOT EXISTS (
          SELECT 1 FROM approval_session_tokens t
           WHERE t.operator_id = inbox_message_entries.operator_id
             AND t.run_ref = inbox_message_entries.run_ref
             AND t.group_id = inbox_message_entries.group_id
             AND t.inbox_purpose = 'run' AND t.revoked_at IS NULL AND t.expires_at > ?
        )`,
    [`-${APPROVAL_TTL_DAYS} days`, new Date().toISOString()]
  ).changes;
  // Pairing codes were only ever deleted when someone tried to redeem one, so
  // an operator who clicks Connect and never scans left a row behind for good.
  db.run("DELETE FROM approval_pairing_codes WHERE expires_at < ?", [new Date().toISOString()]);
  if (expired > 0) log.info(`approval notifications expired: ${expired}`);
  if (entriesDropped > 0) log.info(`inbox message entries dropped past retention: ${entriesDropped}`);
  return { expired, purged };
}

// --- Notification gateways (PLAN N3/N4) ---

const secretKey = loadOrCreateSecretKey(join(dirname(DB_PATH), "notify.key"));

/** Bindings, pairing codes and posted copies, backed by SQLite. */
const registryStore: RegistryStore = {
  bindingsFor(operatorId) {
    const rows = db
      .query(
        `SELECT id, operator_id, kind, address, label, enabled
           FROM approval_channels WHERE operator_id = ? AND enabled = 1`
      )
      .all(operatorId) as Array<{
      id: string;
      operator_id: string;
      kind: string;
      address: string;
      label: string;
      enabled: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      operator_id: r.operator_id,
      kind: r.kind as ChannelKind,
      address: r.address,
      label: r.label,
      enabled: r.enabled === 1,
    }));
  },
  binding(bindingId) {
    const r = db
      .query(`SELECT id, operator_id, kind, address, label, enabled FROM approval_channels WHERE id = ?`)
      .get(bindingId) as
      | { id: string; operator_id: string; kind: string; address: string; label: string; enabled: number }
      | null;
    return r
      ? {
          id: r.id,
          operator_id: r.operator_id,
          kind: r.kind as ChannelKind,
          address: r.address,
          label: r.label,
          enabled: r.enabled === 1,
        }
      : null;
  },
  recordPost(rec) {
    db.run(
      `INSERT OR REPLACE INTO approval_posts (approval_id, kind, binding_id, external_ref)
       VALUES (?, ?, ?, ?)`,
      [rec.approvalId, rec.kind, rec.bindingId, rec.externalRef]
    );
  },
  postsFor(approvalId) {
    const rows = db
      .query("SELECT approval_id, kind, binding_id, external_ref FROM approval_posts WHERE approval_id = ?")
      .all(approvalId) as Array<{
      approval_id: string;
      kind: string;
      binding_id: string;
      external_ref: string;
    }>;
    return rows.map((r) => ({
      approvalId: r.approval_id,
      kind: r.kind as ChannelKind,
      bindingId: r.binding_id,
      externalRef: r.external_ref,
    }));
  },
  clearPosts(approvalId) {
    db.run("DELETE FROM approval_posts WHERE approval_id = ?", [approvalId]);
  },
};

const notifyRegistry = new NotificationRegistry(registryStore, {
  info: (m) => log.info(m),
  error: (m, e) => log.error(m, e),
});

/**
 * Is this address paired at all? A PRE-FILTER, not the gate.
 *
 * Adapters call it to drop a stranger before touching anything — a bot's
 * username is public, so strangers WILL message it. It deliberately does not
 * answer "whose address is this", because one address can belong to SEVERAL
 * operators: one person with two OS accounts, one bot and one chat account
 * ends up with two bindings on the same chat id. The real authorisation is
 * `bindingFor(kind, address, operatorId)` below, keyed on the approval's owner.
 */
function isPairedAddress(kind: ChannelKind, address: string): ChannelBinding | null {
  const r = db
    .query(
      `SELECT id, operator_id, kind, address, label, enabled
         FROM approval_channels WHERE kind = ? AND address = ? AND enabled = 1`
    )
    .get(kind, address) as
    | { id: string; operator_id: string; kind: string; address: string; label: string; enabled: number }
    | null;
  return r ? toBinding(r) : null;
}

/**
 * The authorisation check: is this address paired FOR THIS OPERATOR?
 *
 * Asking the question in this direction is what lets one chat serve two
 * operator identities. The other direction — resolve the address to "its"
 * operator, then compare — silently picked one of the two rows, so roughly
 * half the answers were refused as "already handled" with the operator
 * looking at a perfectly valid request.
 */
function bindingFor(kind: ChannelKind, address: string, operatorId: string): ChannelBinding | null {
  const r = db
    .query(
      `SELECT id, operator_id, kind, address, label, enabled
         FROM approval_channels
        WHERE kind = ? AND address = ? AND operator_id = ? AND enabled = 1`
    )
    .get(kind, address, operatorId) as
    | { id: string; operator_id: string; kind: string; address: string; label: string; enabled: number }
    | null;
  return r ? toBinding(r) : null;
}

function toBinding(r: {
  id: string;
  operator_id: string;
  kind: string;
  address: string;
  label: string;
}): ChannelBinding {
  return {
    id: r.id,
    operator_id: r.operator_id,
    kind: r.kind as ChannelKind,
    address: r.address,
    label: r.label,
    enabled: true,
  };
}

/**
 * What a gateway calls when a channel produces an answer or a pairing attempt.
 * Arbitration stays HERE, never in an adapter (C-1).
 */
const channelHost: ChannelHost = {
  async onAnswer(kind, answer) {
    // Resolves the approval first (a read by id, nothing written), then checks
    // whether the sender is paired for that approval's own owner -- resolving
    // the address to an operator and comparing was only equivalent while an
    // address belonged to exactly one operator, which stops holding once one
    // person runs two OS accounts against one bot.
    // The row and its scope come back together from one call, so the scope can
    // never be assembled from anything the sender supplied -- only an id
    // crosses in.
    const resolved = approvalAuth.scopeForAnsweredRow<ApprovalRow>(answer.approvalId);
    if (!resolved) return null;
    const row = resolved.row;
    const binding = bindingFor(kind, answer.fromAddress, row.operator_id);
    // Not paired for this owner — a stranger, or the operator's own other
    // account. Nothing is written, and the sender is told no more than
    // "already handled": never that the id exists but is somebody else's.
    if (!binding) return null;

    const onSettled = (approval: Approval): void => {
      // Rewrite the copies on the OTHER channels; the winning one has already
      // acknowledged its own user.
      void notifyRegistry.settle(approval, kind, kind);
    };
    // Only a pending row earns a reason: an invalid answer to a settled one is a
    // late answer, and a reason there would keep a dead request on the phone.
    const refusedIfPending = (refused: AnswerRefusal): { refused: AnswerRefusal } | null =>
      row.status === "pending" ? { refused } : null;
    if (answer.answerKind === "option") {
      const questions = parseStoredJson<ApprovalQuestion[]>(row, "questions_json", row.questions_json ?? null);
      const label = questions ? optionButtons({ questions }, Number.POSITIVE_INFINITY)?.[answer.optionIndex ?? -1] : undefined;
      if (!questions || label === undefined) return refusedIfPending("invalid-option");
      const valid = validateApprovalAnswers(questions, { [questions[0]!.question]: [label] });
      if (!valid.ok) {
        log.error(`notify: option ${answer.optionIndex} of approval ${row.id} failed answers validation: ${valid.error}`);
        return refusedIfPending("invalid-answer");
      }
      const settled = settleApproval(
        answer.approvalId,
        resolved.scope,
        kind,
        "answers",
        valid.value.summary,
        "answered",
        JSON.stringify(valid.value.answers)
      );
      return channelAnswerResult(settled, onSettled);
    }

    let answerText: string | null = null;
    if (answer.answerText) {
      const clean = sanitizeAnswerForPty(answer.answerText);
      if (!clean.ok) return refusedIfPending("empty-answer");
      answerText = clean.value;
    }
    // No credential here: the pairing proves ownership, and the scope comes from the resolved row, never from sender input.
    const settled = settleApproval(
      answer.approvalId,
      resolved.scope,
      kind,
      answer.answerKind,
      answerText,
      "answered"
    );
    // One return for both outcomes: a test can then pin the refusal mapping
    // in the pure function, and the end-to-end suite pins this call.
    return channelAnswerResult(settled, onSettled);
  },

  async onPair(kind, code, address, label) {
    const row = db
      .query("SELECT operator_id, kind, expires_at FROM approval_pairing_codes WHERE code = ?")
      .get(code) as { operator_id: string; kind: string; expires_at: string } | null;
    if (!row || row.kind !== kind) return null;
    if (new Date(row.expires_at).getTime() < Date.now()) {
      db.run("DELETE FROM approval_pairing_codes WHERE code = ?", [code]);
      return null;
    }
    const trust = resolveTrustedOperator(row.operator_id);
    if (isAuthError(trust)) {
      log.warn("notify: ignored pairing code for an untrusted operator owner", {
        reason: trust.error,
        status: trust.status,
      });
      return null;
    }
    // For ntfy the ADDRESS is a topic WE minted, so it must be this operator's
    // own. Without the check, a pairing code published on somebody else's
    // replies topic would bind this operator to that topic — and an answer
    // arriving there would then pass the authorisation check for this
    // operator's approvals. Telegram and Discord have no equivalent invariant:
    // there the address is a chat id the provider supplies, and any chat may
    // legitimately pair.
    if (kind === "ntfy" && !ntfyAddressBelongsTo(row.operator_id, address)) {
      log.error(`notify: ntfy pairing refused — the code was presented on a foreign topic`);
      return null;
    }
    // One-shot: consumed on first use, like the companion's QR token.
    db.run("DELETE FROM approval_pairing_codes WHERE code = ?", [code]);
    const id = randomUUID();
    db.run(
      `INSERT INTO approval_channels (id, operator_id, kind, address, label, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(operator_id, kind, address) DO UPDATE SET enabled = 1, label = excluded.label`,
      [id, row.operator_id, kind, address, label.slice(0, 64), new Date().toISOString()]
    );
    log.info(`notify: ${kind} paired`);
    return bindingFor(kind, address, row.operator_id);
  },

  log: { info: (m) => log.info(m), error: (m, e) => log.error(m, e) },
};

/** Is this ntfy notification topic the one sealed in that operator's config? */
function ntfyAddressBelongsTo(operatorId: string, address: string): boolean {
  const row = db
    .query("SELECT secret_enc FROM approval_channel_secrets WHERE operator_id = ? AND kind = 'ntfy'")
    .get(operatorId) as { secret_enc: string } | null;
  if (!row) return false;
  const plain = openSecret(secretKey, row.secret_enc);
  if (!plain) return false;
  const config = parseNtfyConfig(plain);
  return !!config && config.topic_notif === address;
}

/**
 * Approval a Telegram reply-to refers to.
 *
 * Joined on the ADDRESS rather than on one resolved binding id: with two
 * operators sharing a chat, the copy was recorded under whichever of them owns
 * the request, and pinning a single binding would have found only half of them.
 * This only says which approval the message is about — whether the sender may
 * answer it is decided by `onAnswer`.
 */
function approvalForPostedMessage(kind: ChannelKind, address: string, externalRef: string): string | null {
  const row = db
    .query(
      `SELECT p.approval_id FROM approval_posts p
         JOIN approval_channels c ON c.id = p.binding_id
        WHERE p.kind = ? AND p.external_ref = ? AND c.address = ? AND c.enabled = 1`
    )
    .get(kind, externalRef, address) as { approval_id: string } | null;
  return row?.approval_id ?? null;
}

/**
 * Keyed by transport, not operator: two operators may legitimately share one
 * bot token, and some transports allow only one live consumer per token, so
 * identical configuration means one gateway instance registered under both
 * operators' slots.
 * The key is a digest of the sealed secret's plaintext, never the plaintext
 * itself -- for a config-keyed transport that's the whole config, so two
 * operators sharing an account still get their own gateway for their own
 * topics.
 */
interface LiveGateway {
  channel: NotificationChannel;
  /** Bot username / relay host, as `describe()` reported it. */
  label: string;
  appId?: string;
}
const liveGateways = new Map<string, LiveGateway>();

function gatewayKey(kind: ChannelKind, secretPlain: string): string {
  return `${kind}:${createHash("sha256").update(secretPlain).digest("hex")}`;
}

/** Forget the gateway table entry, if this instance is the one recorded. */
function dropGateway(channel: NotificationChannel): void {
  for (const [key, live] of liveGateways) {
    if (live.channel === channel) liveGateways.delete(key);
  }
}

/**
 * Release one operator's claim on a gateway, stopping it only when nobody else
 * holds it. Disconnecting one operator must not cut another operator's bot.
 */
async function releaseChannel(operatorId: string, kind: ChannelKind): Promise<void> {
  const { channel, orphaned } = notifyRegistry.unregister(operatorId, kind);
  if (!channel || !orphaned) return;
  dropGateway(channel);
  await channel.stop();
}

/** A gateway built and vetted, but not yet published to anyone. */
interface BuiltGateway {
  channel: NotificationChannel;
  label: string;
  appId?: string;
}

/**
 * Construct a gateway and ask the provider who we are.
 *
 * NO SIDE EFFECT ON FAILURE, and that is the point: the caller can vet a
 * candidate token while the operator's CURRENT channel keeps running, and only
 * swap once the new one is known good. Doing it the other way round meant a
 * typo'd address or a relay that happened to be down destroyed a working,
 * paired configuration.
 */
async function buildGateway(kind: ChannelKind, token: string): Promise<BuiltGateway | null> {
  if (kind === "telegram") {
    const channel = new TelegramChannel({
      token,
      host: channelHost,
      bindingFor: (address) => isPairedAddress("telegram", address),
      approvalForMessage: (address, ref) => approvalForPostedMessage("telegram", address, ref),
    });
    const me = await channel.describe();
    return me ? { channel, label: me.username } : null;
  }
  if (kind === "discord") {
    const channel = new DiscordChannel({
      token,
      host: channelHost,
      bindingFor: (address) => isPairedAddress("discord", address),
    });
    const me = await channel.describe();
    return me ? { channel, label: me.username, appId: me.id } : null;
  }
  if (kind === "ntfy") {
    const config = parseNtfyConfig(token);
    if (!config) {
      log.error("notify: ntfy config is unreadable — reconnect the channel");
      return null;
    }
    const channel = new NtfyChannel({
      config,
      host: channelHost,
      bindingFor: (address) => isPairedAddress("ntfy", address),
    });
    const me = await channel.describe();
    return me ? { channel, label: me.label } : null;
  }
  return null;
}

/**
 * Bring a gateway up for one operator and return the provider identity.
 *
 * `candidate` lets the enrolment route vet a token it has NOT yet persisted.
 * Without it the secret is read from the store, which is the boot path.
 *
 * Nothing the operator already has is touched until the new transport is
 * known good: the old gateway is released only after `buildGateway` succeeds.
 */
async function startChannel(
  operatorId: string,
  kind: ChannelKind,
  candidate?: string
): Promise<{ label: string; appId?: string } | null> {
  const trust = resolveTrustedOperator(operatorId);
  if (isAuthError(trust)) {
    log.warn("notify: skipped gateway for an untrusted operator owner", {
      reason: trust.error,
      status: trust.status,
    });
    return null;
  }
  let token = candidate ?? "";
  if (!token) {
    const row = db
      .query("SELECT secret_enc FROM approval_channel_secrets WHERE operator_id = ? AND kind = ?")
      .get(operatorId, kind) as { secret_enc: string } | null;
    if (!row) return null;
    token = openSecret(secretKey, row.secret_enc) ?? "";
    if (!token) {
      log.error(`notify: ${kind} secret could not be decrypted — reconnect the channel`);
      return null;
    }
  }

  const key = gatewayKey(kind, token);
  const shared = liveGateways.get(key);
  // Presence in the table is the test, NOT `isReady()`. A Discord gateway
  // reports itself ready only once its socket reaches OPEN, and `start()`
  // merely kicks off the connect — so gating on readiness opened a SECOND
  // consumer on the same bot token whenever the first was still connecting or
  // inside its reconnect backoff, and the new one then overwrote the table
  // entry, leaving the first unreachable. The entry is removed exactly when the
  // gateway is stopped (`dropGateway`), which is the invariant that holds.
  if (shared) {
    // Already this operator's own gateway (a reconnect with an unchanged
    // token): releasing it here would stop the very thing we are about to
    // register, since they are its last holder.
    if (notifyRegistry.get(operatorId, kind) !== shared.channel) {
      await releaseChannel(operatorId, kind);
      notifyRegistry.register(operatorId, shared.channel);
      log.info(`notify: ${kind} gateway shared with another operator`);
    }
    return shared.appId ? { label: shared.label, appId: shared.appId } : { label: shared.label };
  }

  const built = await buildGateway(kind, token);
  if (!built) return null;

  // Only now is it safe to drop what the operator had: the replacement exists
  // and the provider has accepted it.
  await releaseChannel(operatorId, kind);
  built.channel.start();
  liveGateways.set(key, built);
  notifyRegistry.register(operatorId, built.channel);
  return built.appId ? { label: built.label, appId: built.appId } : { label: built.label };
}

/**
 * Re-read a sealed ntfy config. Validated rather than trusted: a config that
 * survived a schema change or a partial write must fail the channel, not build
 * a gateway that publishes to a topic named "undefined".
 */
function parseNtfyConfig(plain: string): NtfyConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const c = parsed as Record<string, unknown>;
  const server = normalizeNtfyServer(typeof c.server === "string" ? c.server : "");
  if (!server.ok) return null;
  const notif = String(c.topic_notif ?? "");
  const replies = String(c.topic_replies ?? "");
  if (!isValidTopic(notif) || !isValidTopic(replies) || notif === replies) return null;
  return {
    server: server.value,
    topic_notif: notif,
    topic_replies: replies,
    token: typeof c.token === "string" ? c.token : "",
  };
}

/** Bring back every configured gateway at boot. */
async function startConfiguredChannels(): Promise<void> {
  const rows = db
    .query("SELECT operator_id, kind FROM approval_channel_secrets")
    .all() as Array<{ operator_id: string; kind: string }>;
  for (const r of rows) {
    try {
      const me = await startChannel(r.operator_id, r.kind as ChannelKind);
      log.info(`notify: ${r.kind} ${me ? `started (@${me.label})` : "could not start"}`);
    } catch (e) {
      log.error(`notify: ${r.kind} failed to start`, e);
    }
  }
}
void startConfiguredChannels();

// Own timer rather than a call from purgeOldMessages(): that function is
// invoked at module load, BEFORE the const tunables above exist (temporal dead
// zone), so folding the sweep into it would crash the daemon at boot.
sweepApprovals();
guardedInterval("sweepApprovals", sweepApprovals, PURGE_INTERVAL_SEC * 1000);

/**
 * Deliberately not routed through the roadmap author resolver: that helper
 * answers 'who is the author', which legitimately includes a signed reserved
 * identity with no peers row and no project_key.
 * This handler needs a narrower answer -- which registered peer presents this
 * instance_token, and what is its own project_key -- and a signed-but-tokenless
 * caller has no answer to that by construction, so reusing the roadmap resolver
 * would either wrongly refuse every signed write or wrongly accept one with no
 * verifiable project.
 */
const graphDraftScopeDeps: GraphDraftScopeDeps = {
  findPeerByInstanceToken(token: string) {
    return db
      .query("SELECT peer_id, project_key FROM peers WHERE instance_token = ?")
      .get(token) as GraphDraftPeerRow | null;
  },
};

// Card 3781b033: closes the ROUTE, not the FAMILY. handleGraphDraftList,
// handleGraphDraftOpen and handleRoadmapList still trust their body's claims
// unproven -- see card c92614ed for the type-level closure across the
// family. This handler alone now derives project_key and from_peer from a
// proven instance_token via resolveProvenGraphDraftPeer (shared/graph-draft-
// scope.ts), instead of trusting the request body.
function handleGraphDraftAdd(
  body: GraphDraftAddRequest
): GraphDraftAddResponse | { error: string; status: number } {
  const peer = resolveProvenGraphDraftPeer(
    graphDraftScopeDeps,
    body,
    "/graph-draft/add",
    (message, meta) => log.warn(message, meta)
  );
  if (isGraphDraftAuthError(peer)) return peer;
  if (!peer.projectKey) {
    return {
      error: "this peer has no project_key on record; re-register with one before filing a graph draft",
      status: 401,
    };
  }
  const payload = validateDraftPayload(body);
  if ("error" in payload) return { error: payload.error, status: 400 };
  const draft: GraphDraft = {
    id: randomUUID(),
    project_key: peer.projectKey,
    from_peer: peer.peerId,
    title: payload.title,
    prompt: payload.prompt,
    status: "pending",
    created_at: new Date().toISOString(),
    opened_at: null,
  };
  db.run(
    `INSERT INTO graph_drafts (id, project_key, from_peer, title, prompt, status, created_at, opened_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [draft.id, draft.project_key, draft.from_peer, draft.title, draft.prompt, draft.status, draft.created_at, draft.opened_at]
  );
  return { draft };
}

function handleGraphDraftList(
  body: GraphDraftListRequest
): GraphDraftListResponse | { error: string; status: number } {
  if (!body.project_key || typeof body.project_key !== "string") {
    return { error: "project_key is required", status: 400 };
  }
  let sql = "SELECT * FROM graph_drafts WHERE project_key = ?";
  if (!body.include_opened) sql += " AND status = 'pending'";
  sql += " ORDER BY created_at, id";
  const rows = db.query(sql).all(body.project_key) as GraphDraftRow[];
  return { drafts: rows.map(rowToGraphDraft) };
}

function handleGraphDraftOpen(
  body: GraphDraftOpenRequest
): GraphDraftOpenResponse | { error: string; status: number } {
  if (!body.id || typeof body.id !== "string") {
    return { error: "id is required", status: 400 };
  }
  const row = db.query("SELECT * FROM graph_drafts WHERE id = ?").get(body.id) as GraphDraftRow | null;
  if (!row) return { error: "unknown graph draft", status: 404 };
  if (row.status !== "opened") {
    db.run("UPDATE graph_drafts SET status = 'opened', opened_at = ? WHERE id = ?", [
      new Date().toISOString(),
      row.id,
    ]);
  }
  const fresh = db.query("SELECT * FROM graph_drafts WHERE id = ?").get(body.id) as GraphDraftRow;
  return { draft: rowToGraphDraft(fresh) };
}

/**
 * Reuses the same peer resolver used elsewhere for identity, since project_key
 * and from_peer must come from the peers row, never the body, or a caller could
 * park a request against another project's queue.
 * Authorization is deliberately not widened: who may trigger a wave that
 * contains cards it didn't write is closed by visibility, not permission -- the
 * response names the cards dispatched and tiles hit, so a caller triggering
 * someone else's wave sees exactly that in its own reply. A named lot's wave is
 * the exception: the controller of its execution alone requests it.
 */
async function handleDispatchRequestAdd(
  body: DispatchRequestAddRequest | DispatchRequestAddLotRequest,
  route: "/dispatch-request/add" | "/dispatch-request/add-lot"
): Promise<DispatchRequestAddResponse | { error: string; status: number } | LotRouteRefusal> {
  const peer = resolveProvenGraphDraftPeer(graphDraftScopeDeps, body, route, (message, meta) => log.warn(message, meta));
  if (isGraphDraftAuthError(peer)) return peer;
  if (!peer.projectKey) {
    return {
      error: "this peer has no project_key on record; re-register with one before requesting a dispatch",
      status: 401,
    };
  }

  const asked = "lot_id" in body ? body.lot_id : undefined;
  let lotId: string | null = null;
  if (route === "/dispatch-request/add-lot") {
    if (typeof asked !== "string" || !asked || !isNamedRoadmapLot(asked)) {
      return invalidLotRequest("lot_id must name a lot");
    }
    lotId = asked;
  } else if (asked !== undefined) {
    return invalidLotRequest("a named lot is requested through /dispatch-request/add-lot");
  }
  const projectKey = peer.projectKey;

  const park = db.transaction((): DispatchRequestRow | LotRouteRefusal => {
    let held: LotExecution | null = null;
    if (lotId !== null) {
      const admitted = admitLotWaveRequest(peer.peerId, String(body.instance_token).trim(), projectKey, lotId);
      if ("error" in admitted) return admitted;
      held = admitted;
      // The Deck sends one wave per pending request: a repeat is the same request.
      const pending = db
        .query(
          "SELECT * FROM dispatch_requests WHERE project_key = ? AND lot_id = ? AND epoch = ? AND status = 'pending'"
        )
        .get(projectKey, lotId, held.epoch) as DispatchRequestRow | null;
      if (pending) return pending;
    }
    const parked: DispatchRequestRow = {
      id: randomUUID(),
      project_key: projectKey,
      from_peer: peer.peerId,
      status: "pending",
      created_at: new Date().toISOString(),
      resolved_at: null,
      outcome: null,
      lot_id: lotId,
      operator_id: held?.operator_id ?? null,
      group_id: held?.group_id ?? null,
      run_ref: held?.run_ref ?? null,
      epoch: held?.epoch ?? null,
    };
    db.run(
      `INSERT INTO dispatch_requests
         (id, project_key, from_peer, status, created_at, resolved_at, outcome, lot_id, operator_id, group_id, run_ref, epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        parked.id,
        parked.project_key,
        parked.from_peer,
        parked.status,
        parked.created_at,
        parked.resolved_at,
        parked.outcome,
        parked.lot_id,
        parked.operator_id,
        parked.group_id,
        parked.run_ref,
        parked.epoch,
      ]
    );
    return parked;
  });
  const row = park();
  if ("error" in row) return row;

  const waitSec = Math.max(
    0,
    Math.min(DISPATCH_WAIT_MAX_SEC, Number.isFinite(body.wait_sec) ? Number(body.wait_sec) : 25)
  );
  if (waitSec === 0) return { request: rowToDispatchRequest(row) };

  return await new Promise<DispatchRequestAddResponse>((resolve) => {
    let done = false;
    const settle = (request: DispatchRequest): void => {
      if (done) return;
      done = true;
      const set = dispatchRequestWaiters.get(row.id);
      if (set) {
        set.delete(onResolved);
        if (set.size === 0) dispatchRequestWaiters.delete(row.id);
      }
      clearTimeout(timer);
      resolve({ request });
    };
    const onResolved = (request: DispatchRequest): void => settle(request);
    const timer = setTimeout(() => {
      // Re-read rather than settle on the in-memory `row`, which is a snapshot
      // taken when it was parked or found, and says "pending" forever. Today no
      // resolve can slip past us -- that read, this executor and the set.add
      // below all run in ONE synchronous tick, so a waiter is always registered
      // before the event loop can serve a settlement -- but that invariant is
      // a property of this function's current shape, not of the feature: a
      // future path that flips the row WITHOUT going through
      // resolveDispatchRequestWaiters would make the snapshot a lie. Reading
      // the durable row costs one query on the timeout path only, and makes the
      // answer correct by construction instead of by that invariant holding.
      const fresh = db
        .query("SELECT * FROM dispatch_requests WHERE id = ?")
        .get(row.id) as DispatchRequestRow | null;
      settle(rowToDispatchRequest(fresh ?? row));
    }, waitSec * 1000);
    // A long poll must never keep the process alive on its own.
    timer.unref?.();
    let set = dispatchRequestWaiters.get(row.id);
    if (!set) {
      set = new Set();
      dispatchRequestWaiters.set(row.id, set);
    }
    set.add(onResolved);
  });
}

/**
 * The execution a lot's wave is requested from, given to its proven controller
 * alone. Read in the caller's transaction.
 */
function admitLotWaveRequest(
  peerId: string,
  token: string,
  projectKey: string,
  lotId: string
): LotExecution | LotRouteRefusal {
  const lot = openRoadmapLot(projectKey, lotId);
  if ("error" in lot) return lot;
  const { group_id } = db.query("SELECT group_id FROM peers WHERE instance_token = ?").get(token) as {
    group_id: string;
  };
  const judged = judgeNamedLot(
    projectKey,
    lotId,
    lotExecutionSubject({ by: peerId, proven: true, instance_token: token, group_id }),
    { kind: "request" },
    "/dispatch-request/add-lot",
    `a wave request from '${peerId}'`
  );
  return "error" in judged ? judged : judged.execution!;
}

/** Why the execution a pending lot request was made to cannot serve it, or null while it runs. */
function staleLotRequest(row: DispatchRequestRow): LotRouteRefusal["code"] | null {
  const lot = openRoadmapLot(row.project_key, row.lot_id!);
  if ("error" in lot) return lot.code;
  const execution = openLotExecution(row.project_key, row.lot_id!);
  if (!execution) return "lot_execution_not_started";
  if (execution.epoch !== row.epoch) return "lot_execution_stale";
  return execution.state === "interrupted" ? "lot_execution_interrupted" : null;
}

/** No window serves a request of an execution that ended, so the broker answers it. */
function settleStaleLotRequests(projectKey: string): void {
  const pending = db
    .query("SELECT * FROM dispatch_requests WHERE project_key = ? AND status = 'pending' AND lot_id IS NOT NULL")
    .all(projectKey) as DispatchRequestRow[];
  for (const row of pending) {
    const code = staleLotRequest(row);
    if (code === null) continue;
    log.info(`dispatch-request: settled a lot request its execution cannot serve (${code})`, {
      id: row.id,
      lot_id: row.lot_id,
    });
    settleDispatchRequest(row, { cards: [], note: code });
  }
}

function settleDispatchRequest(row: DispatchRequestRow, outcome: DispatchRequestOutcome): DispatchRequest {
  const settled: DispatchRequestRow = {
    ...row,
    status: "done",
    resolved_at: new Date().toISOString(),
    outcome: JSON.stringify(outcome),
  };
  db.run("UPDATE dispatch_requests SET status = 'done', resolved_at = ?, outcome = ? WHERE id = ?", [
    settled.resolved_at,
    settled.outcome,
    row.id,
  ]);
  const request = rowToDispatchRequest(settled);
  resolveDispatchRequestWaiters(request);
  return request;
}

/**
 * The Deck's read: what is parked and waiting for it on this project. A named
 * lot's request is served only to a caller proving the run credential of the
 * window that holds it, so neither a bearer alone nor a Deck without lots reads
 * its id or sends it into the default queue.
 */
function handleDispatchRequestList(
  body: DispatchRequestListRequest
): DispatchRequestListResponse | { error: string; status: number } | LotRouteRefusal {
  if (!body.project_key || typeof body.project_key !== "string") {
    return { error: "project_key is required", status: 400 };
  }
  if (body.lots !== undefined && typeof body.lots !== "boolean") return invalidLotRequest("lots must be a boolean");
  let window: ProvenRunWindow | null = null;
  if (body.lots === true) {
    const proven = proveRunWindow(
      body as unknown as { auth?: ApprovalAuthProof } & Record<string, unknown>,
      INBOX_GATES.dispatchRequestList
    );
    if ("error" in proven) return proven;
    window = proven;
  }
  const projectKey = window?.project_key ?? body.project_key;
  settleStaleLotRequests(projectKey);
  let sql = "SELECT * FROM dispatch_requests WHERE project_key = ?";
  sql += window
    ? " AND (lot_id IS NULL OR (operator_id = ? AND group_id = ? AND run_ref = ?))"
    : " AND lot_id IS NULL";
  if (!body.include_done) sql += " AND status = 'pending'";
  sql += " ORDER BY created_at, id";
  const own = window ? [window.operator_id, window.group_id, window.run_ref] : [];
  const rows = db.query(sql).all(projectKey, ...own) as DispatchRequestRow[];
  return { requests: rows.map(rowToDispatchRequest) };
}

/**
 * Idempotent on an already-resolved row: the stored outcome is returned
 * unchanged rather than overwritten, so a retry after a lost response can't
 * replace a report the caller may already have read.
 * This route carries no per-caller proof -- any holder of the broker token can
 * post an outcome -- but that's bounded to lying to the requester: nothing here
 * dispatches anything, and the row's project_key/from_peer were fixed at
 * add-time from a proven peers row.
 */
function handleDispatchRequestResolve(
  body: DispatchRequestResolveRequest
): DispatchRequestResolveResponse | { error: string; status: number } {
  if (!body.id || typeof body.id !== "string") {
    return { error: "id is required", status: 400 };
  }
  const row = db
    .query("SELECT * FROM dispatch_requests WHERE id = ?")
    .get(body.id) as DispatchRequestRow | null;
  if (!row) return { error: "unknown dispatch request", status: 404 };
  if (row.status === "done") return { request: rowToDispatchRequest(row) };
  return { request: settleDispatchRequest(row, sanitizeDispatchOutcome(body.outcome)) };
}

const TILE_PEERS_MAX = 64;

function handleTilePeers(body: TilePeersRequest | null): TilePeersResponse | { error: string; status: number } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "tile-peers: the body must be a JSON object", status: 400 };
  }
  const groupId = typeof body.group_id === "string" ? body.group_id : "";
  if (!groupId) return { error: "group_id is required", status: 400 };
  if (isTofuExemptGroup(groupId) || !groupExists(groupId)) {
    return { error: `tile-peers: group '${groupId}' pins no secret on this broker`, status: 403 };
  }
  const providedHash = typeof body.group_secret_hash === "string" ? body.group_secret_hash : null;
  const secretError = checkGroupSecret(groupId, providedHash);
  if (secretError) return secretError;
  if (!Array.isArray(body.tiles) || body.tiles.length > TILE_PEERS_MAX) {
    return { error: `tiles must be an array of at most ${TILE_PEERS_MAX} entries`, status: 400 };
  }
  const byHash = db.query(
    "SELECT DISTINCT instance_token FROM peer_sessions WHERE group_id = ? AND desk_session_hash = ? LIMIT 2"
  );
  const peerOf = db.query("SELECT peer_id, status FROM peers WHERE instance_token = ? AND group_id = ?");

  const peers = body.tiles.map((tile): TilePeer | null => {
    const entry = (tile ?? {}) as { desk_session?: unknown };
    const hash = deskSessionHash(entry.desk_session);
    if (!hash) return null;
    const tokens = (byHash.all(groupId, hash) as { instance_token: string }[]).map((r) => r.instance_token);
    if (tokens.length !== 1) return null;
    const peer = peerOf.get(tokens[0]!, groupId) as { peer_id: string; status: string } | null;
    if (!peer) return null;
    return { peer_id: peer.peer_id, status: peer.status === "active" ? "active" : "dormant" };
  });
  return { peers };
}

function handleGroupStats(): GroupStatsResponse {
  const rows = db.query(
    "SELECT group_id, COUNT(*) AS active_peers FROM peers WHERE status = 'active' GROUP BY group_id"
  ).all() as { group_id: GroupId; active_peers: number }[];
  return { groups: rows };
}

// --- WebSocket pool (instance_token -> live socket) ---

type WsData = { instance_token: InstanceToken | null };
const wsPool = new Map<InstanceToken, import("bun").ServerWebSocket<WsData>>();

// Alerts are pushed through wsPool, so the first sweep waits for its initialisation.
try {
  sweepDelegatedTasks();
} catch (e) {
  log.error("delegation sweep: initial pass failed", e);
}
guardedInterval("sweepDelegatedTasks", sweepDelegatedTasks, DELEGATION_SWEEP_SEC * 1000);

// --- HTTP + WebSocket server ---

// Returns a 401 Response if BROKER_TOKEN is configured and the request lacks a valid
// "Authorization: Bearer <token>" header. Returns null when auth passes or is disabled.
// /health is always exempt so monitoring tools can reach it without credentials.
// The token is compared in constant time (M-SEC-1) to deny a timing oracle in HTTP mode.
function unauthorizedIfToken(req: Request): Response | null {
  if (!BROKER_TOKEN) return null;
  const auth = req.headers.get("Authorization") ?? "";
  const provided = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  if (safeEqual(provided, BROKER_TOKEN)) return null;
  return new Response("Unauthorized", { status: 401 });
}

// B2: reject cross-origin browser requests (CSRF / DNS-rebinding defense). Native
// clients (server.ts, the CLI) never send an `Origin` header, so this is
// transparent to them; a browser page always attaches Origin on a cross-origin
// call, so any request that carries one is refused unless it is an explicit
// loopback origin. This blocks a malicious web page from driving the broker
// (announce/admin/roadmap) without needing a Host allow-list that a 0.0.0.0 LAN
// bind cannot enumerate. Returns a 403 Response when the Origin is disallowed.
function forbiddenByOrigin(req: Request): Response | null {
  const origin = req.headers.get("Origin");
  if (!origin) return null; // non-browser client (server.ts / CLI): no Origin
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return new Response("Forbidden origin", { status: 403 });
  }
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  return loopback ? null : new Response("Forbidden origin", { status: 403 });
}

const server = Bun.serve<WsData>({
  port: PORT,
  hostname: BIND_HOST,
  websocket: {
    idleTimeout: WS_IDLE_TIMEOUT_SEC,
    open(ws) {
      // The auth handshake happens in the first message frame.
      // Until then, the socket is not in the pool.
    },
    message(ws, raw) {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      let frame: { type?: string; instance_token?: string };
      try { frame = JSON.parse(text); } catch {
        log.warn(`ws-auth: closed for an invalid (non-JSON) frame`);
        ws.close(1003, "invalid frame");
        return;
      }
      if (frame.type !== "auth" || !frame.instance_token) {
        log.warn(`ws-auth: closed for a missing or malformed auth frame`, { type: frame.type });
        ws.close(1008, "expected auth frame");
        return;
      }
      // Reuses the same predicate the HTTP routes already apply, rather than a
      // parallel WS-specific guard.
      // Client-visible outcome is identical to the unknown-token branch below
      // -- same close code, no differentiation -- only the server-side log
      // tells the two apart.
      // Compared against a strict not-null check, not truthiness: the helper's
      // contract is string-or-null, and this must keep refusing even if a
      // future refactor returns an empty string.
      if (refuseSentinelInstanceToken("ws-auth", frame.instance_token) !== null) {
        ws.close(1008, "unknown or inactive instance_token");
        return;
      }
      const ok = db.query(
        "SELECT group_id FROM peers WHERE instance_token = ? AND status = 'active'"
      ).get(frame.instance_token) as { group_id: string } | null;
      if (!ok) {
        log.warn(`ws-auth: closed for an unknown or inactive instance_token`, {
          instance_token: frame.instance_token.slice(0, 64),
        });
        ws.close(1008, "unknown or inactive instance_token");
        return;
      }
      ws.data.instance_token = frame.instance_token;
      wsPool.set(frame.instance_token, ws);
      flushPendingForToken(frame.instance_token, ok.group_id);
      flushContextResumesForToken(frame.instance_token);
    },
    close(ws) {
      const token = ws.data.instance_token;
      if (token && wsPool.get(token) === ws) wsPool.delete(token);
    },
  },
  async fetch(req, server) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path !== "/health") {
      const forbidden = forbiddenByOrigin(req);
      if (forbidden) return forbidden;
      const deny = unauthorizedIfToken(req);
      if (deny) return deny;
    }

    if (path === "/ws") {
      if (server.upgrade(req, { data: { instance_token: null } as WsData })) {
        return undefined;
      }
      return new Response("ws upgrade failed", { status: 400 });
    }

    if (req.method !== "POST") {
      if (path === "/health") {
        const total = (db.query("SELECT COUNT(*) AS n FROM peers WHERE status = 'active'")
          .get() as { n: number }).n;
        return Response.json({
          status: "ok",
          context_resume_version: CONTEXT_RESUME_VERSION,
          register_resume_version: REGISTER_RESUME_VERSION,
          operator_trust_version: OPERATOR_TRUST_VERSION,
          operator_trust_state: operatorTrustSnapshot.state,
          peers: total,
          ws_clients: wsPool.size,
          mode: BROKER_MODE,
          // Reported in every mode: it is what tells an operator (and a
          // replica's operator) whether THIS broker will answer the
          // replication routes at all, whatever shape it runs in.
          serve_replicas: SERVE_REPLICAS,
          delegation_policy: DELEGATION_POLICY,
          untracked_reply_version: UNTRACKED_REPLY_VERSION,
          atomic_dispatch: atomicDispatchCapability(BROKER_ID),
          dispatch_request_lots: 1,
          ...(LOT_OFFLINE_UPSTREAM ? { lot_offline_protocol: 1 } : {}),
          // Only a replica has an upstream to be online against; on the other
          // modes the field is absent rather than a misleading `true`.
          ...(BROKER_MODE === "replica"
            ? {
                upstream_online: syncOnlineState === "online",
                // 'unsupported' once the upstream answered that it has no
                // federation routes; 'off' while the link is down.
                federation: federationUnsupported ? "unsupported" : syncOnlineState === "online" ? "on" : "off",
              }
            : {}),
        });
      }
      if (path === "/group-stats") {
        return Response.json(handleGroupStats());
      }
      if (path === "/admin/peers") {
        const includeDormant = url.searchParams.get("include_dormant") === "1";
        const sql = includeDormant
          ? "SELECT * FROM peers ORDER BY group_id, peer_id"
          : "SELECT * FROM peers WHERE status = 'active' ORDER BY group_id, peer_id";
        const rows = db.query(sql).all() as Peer[];
        // B1: even the admin dump never exposes routing tokens / PIDs.
        return Response.json(rows.map(toPublicPeer));
      }
      if (path === "/roadmap/export") {
        const pk = url.searchParams.get("project_key") ?? "";
        if (!pk) return Response.json({ error: "project_key is required" }, { status: 400 });
        return Response.json(handleRoadmapExport(pk));
      }
      if (path === "/admin/purge-messages") {
        // Manual trigger for the TTL sweep (also runs at boot + every PURGE_INTERVAL_SEC).
        // Returns the number of rows deleted. Used by tests and for ad-hoc cleanup.
        const result = purgeOldMessages();
        const approvals = sweepApprovals();
        const lots = sweepClosedLots();
        return Response.json({
          purged_lots: lots.purged,
          purge_failures: lots.failures,
          lot_cutoff_days: CLOSED_LOT_TTL_DAYS,
          purged: result.messages,
          purged_federated: result.federated,
          purged_drafts: result.drafts,
          expired_approvals: approvals.expired,
          purged_approvals: approvals.purged,
          cutoff_days: MESSAGE_TTL_DAYS,
          draft_cutoff_days: GRAPH_DRAFT_TTL_DAYS,
          approval_cutoff_days: APPROVAL_TTL_DAYS,
        });
      }
      return new Response("claude-peers broker", { status: 200 });
    }

    if (path === "/context/deposit") {
      try {
        return await handleContextDeposit(req);
      } catch (e) {
        // Only the error class: a message could quote the deposit text.
        const errorId = randomBytes(4).toString("hex");
        log.error(`request /context/deposit failed with 500 error_id=${errorId}`, e instanceof Error ? e.name : typeof e);
        return Response.json({ error: "internal error", error_id: errorId }, { status: 500 });
      }
    }

    let body: unknown;
    try {
      // The routes whose body is measured before it is parsed, with how each names its refusal.
      const bounded =
        path === "/roadmap/sync/queue-delta"
          ? { max: LOT_DELTA_BODY_MAX, code: "lot_delta_too_large", body: "envelope", refused: "queue delta" }
          : path === "/roadmap/sync/resolve-relayed" ||
              ((LOT_OFFLINE_UPSTREAM || LOT_OFFLINE_REPLICA) && path === "/roadmap/sync/resolve")
            ? { max: LOT_DELTA_BODY_MAX, code: "lot_resolution_too_large", body: "resolution", refused: "lot resolution" }
            : LOT_OFFLINE_REPLICA && path === "/roadmap/import-lots"
              ? { max: LOT_IMPORT_BODY_MAX, code: "lot_delta_too_large", body: "import file", refused: "lot import" }
              : null;
      if (bounded) {
        const raw = await readBodyUpTo(req, bounded.max);
        if (raw === null) {
          const error = `the ${bounded.body} exceeds ${bounded.max} bytes`;
          log.warn(`${path}: ${bounded.refused} refused (413 ${bounded.code}): ${error}`);
          // The unread rest of the body must never be parsed as the next request of this connection.
          return Response.json({ error, code: bounded.code }, { status: 413, headers: { Connection: "close" } });
        }
        body = JSON.parse(new TextDecoder().decode(raw));
      } else body = await req.json();
    } catch (e) {
      log.warn(`request ${url.pathname} has invalid JSON body`, e);
      return Response.json({ error: "invalid JSON body" }, { status: 400 });
    }

    try {
      // Ahead of the handler, so that no answer reads the journal on both sides of a fact written here.
      if (path.startsWith("/roadmap/")) drainLotPendingFacts();
      switch (path) {
        case "/operator/check": {
          const auth = approvalAuth.authenticateOperator(
            body as { auth?: ApprovalAuthProof } & Record<string, unknown>,
            "operator-check"
          );
          if (isAuthError(auth)) return Response.json({ error: auth.error }, { status: auth.status });
          return Response.json({ operator_id: auth.operator_id, protocol_version: OPERATOR_TRUST_VERSION });
        }
        case "/context/transaction":
          return handleContextTransaction(body);
        case "/context/ack":
          return handleContextAck(body);
        case "/register": {
          const result = handleRegister(body as RegisterRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          const registered = body as RegisterRequest;
          if (registered.resume_instance_token !== undefined && result.resumed === undefined) result.resumed = false;
          if (registered.pid_generation !== undefined) recordPidGeneration.run(registered.pid_generation, result.instance_token);
          bindDepositCapability(registered, result.instance_token, result.resumed === "token");
          bindPeerTelemetry(registered, result.instance_token);
          return Response.json(result);
        }
        case "/tile-telemetry":
          return handleTileTelemetry(body);
        case "/heartbeat": {
          const result = handleHeartbeat(body as HeartbeatRequest);
          if (result && "error" in result) return Response.json({ ok: false, error: result.error });
          return Response.json({ ok: true });
        }
        case "/set-summary": {
          const result = handleSetSummary(body as SetSummaryRequest);
          if (result && "error" in result) return Response.json({ ok: false, error: result.error });
          return Response.json({ ok: true });
        }
        case "/disconnect": {
          const result = handleDisconnect(body as DisconnectRequest);
          if (result && "error" in result) return Response.json({ ok: false, error: result.error });
          contextRegistry.forgetOwner((body as DisconnectRequest).instance_token);
          peerTelemetryRegistry.forgetOwner((body as DisconnectRequest).instance_token);
          return Response.json({ ok: true });
        }
        case "/unregister": {
          const result = handleUnregister(body as UnregisterRequest);
          if (result && "error" in result) return Response.json({ ok: false, error: result.error });
          contextRegistry.forgetOwner((body as UnregisterRequest).instance_token);
          peerTelemetryRegistry.forgetOwner((body as UnregisterRequest).instance_token);
          return Response.json({ ok: true });
        }
        case "/set-id": {
          const result = handleSetId(body as SetIdRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/list-peers":
          return Response.json(handleListPeers(body as ListPeersRequest));
        case "/send-message": {
          const { status, ...result } = await handleSendMessage(body as SendMessageRequest);
          return Response.json(result, { status: status ?? 200 });
        }
        case "/delegations/list": {
          const result = handleDelegationsList(body as DelegationsListRequest);
          if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
          return Response.json(result);
        }
        case "/delegations/close": {
          const result = handleDelegationsClose(body as DelegationsCloseRequest);
          if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
          return Response.json(result);
        }
        case "/delegations/attach": {
          const result = handleDelegationsAttach(body);
          if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
          return Response.json(result);
        }
        case "/announce": {
          const result = handleAnnounce(body as AnnounceRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/operator-inbox": {
          const result = handleOperatorInbox(body as OperatorInboxRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/operator-inbox/reply": {
          const result = handleOperatorInboxReply(body as OperatorInboxReplyRequest);
          if ("error" in result) {
            return Response.json(
              { error: result.error, ...(result.state !== undefined ? { state: result.state } : {}) },
              { status: result.status }
            );
          }
          return Response.json(result);
        }
        case "/inbox/close": {
          const result = handleInboxClose(body as InboxCloseRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json(
              { error: result.error, ...(result.state !== undefined ? { state: result.state } : {}) },
              { status: result.status }
            );
          }
          return Response.json(result);
        }
        case "/inbox/list": {
          const result = handleInboxList(body as InboxListRequest & Record<string, unknown>);
          if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
          return Response.json(result);
        }
        case "/operator-inbox/purge": {
          const result = handleOperatorInboxPurge(body as OperatorInboxPurgeRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/list": {
          const result = handleRoadmapList(body as RoadmapListRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/dispatch-atomic": {
          const result = handleRoadmapDispatchAtomic(body as Record<string, unknown>);
          return Response.json(result.body, { status: result.status });
        }
        case "/roadmap/upsert": {
          const result = handleRoadmapUpsert(body as RoadmapUpsertRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/import": {
          const result = handleRoadmapImport(
            body as { project_key?: string; items?: unknown; by?: unknown; instance_token?: unknown; force?: unknown }
          );
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/import-lots": {
          const result = handleRoadmapImportLots(body as RoadmapImportLotsRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/archive": {
          const result = handleRoadmapArchive(body as RoadmapArchiveRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/lock-park": {
          const result = handleRoadmapLockPark(body as RoadmapLockParkRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/lock-release": {
          const result = handleRoadmapLockRelease(body as RoadmapLockReleaseRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/append-context": {
          const result = handleRoadmapContextAppend(body as RoadmapContextAppendRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/context-document/get": {
          const result = handleRoadmapContextDocumentGet(body as RoadmapContextDocumentGetRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/context-document/list": {
          const result = handleRoadmapContextDocumentList(body as RoadmapContextDocumentListRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/context-document/deport": {
          const result = handleRoadmapContextDocumentDeport(body as RoadmapContextDocumentDeportRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/context-document/sync/pull": {
          const result = handleRoadmapContextDocumentSyncPull(body as RoadmapContextDocumentSyncPullRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/context-document/sync/push": {
          const result = handleRoadmapContextDocumentSyncPush(body as RoadmapContextDocumentSyncPushRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/reorder": {
          const result = handleRoadmapReorder(body as RoadmapReorderRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/create": {
          const result = handleRoadmapLotCreate(body as RoadmapLotCreateRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/list": {
          const result = handleRoadmapLotList(body as RoadmapLotListRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/move": {
          const result = handleRoadmapLotMove(body as RoadmapLotMoveRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/rename": {
          const result = handleRoadmapLotRename(body as RoadmapLotRenameRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/close": {
          const result = handleRoadmapLotClose(body as RoadmapLotShutRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/order": {
          const result = handleRoadmapLotOrder(body as RoadmapLotOrderRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/execution/grant": {
          const result = handleRoadmapLotGrant(body as RoadmapLotGrantRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/execution/state": {
          const result = handleRoadmapLotExecutionState(body as RoadmapLotExecutionStateRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/execution/resume": {
          const result = handleRoadmapLotExecutionResume(body as RoadmapLotResumeRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/execution/close": {
          const result = handleRoadmapLotExecutionClose(body as RoadmapLotCloseRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/lot/execution/remove-send": {
          const result = handleRoadmapLotExecutionRemoveSend(body as RoadmapLotRemoveSendRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/roadmap/sync/pull": {
          const result = handleRoadmapSyncPull(body as RoadmapSyncPullRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/sync/push": {
          // Without the facts capability a body carrying an item stays a content push.
          const wire = Object(body) as object;
          // Its body is not bounded before it is parsed: a resolution has its own route.
          if (Object.hasOwn(wire, "lot_resolution")) {
            const error = "a lot resolution is sent to /roadmap/sync/resolve-relayed";
            const { status, ...refusal } = tracedResolutionRefusal(
              path,
              refuseResolution(400, "lot_resolution_misrouted", error)
            );
            return Response.json(refusal, { status });
          }
          if (Object.hasOwn(wire, "facts") && (LOT_OFFLINE_UPSTREAM || !Object.hasOwn(wire, "item"))) {
            const received = handleRoadmapSyncFacts(wire as RoadmapSyncFactsRequest);
            if ("error" in received) {
              const { error, code, fact_index, status } = received;
              return namedAnswer(wire, { error, code, fact_index }, status);
            }
            return namedAnswer(wire, received.response);
          }
          const result = handleRoadmapSyncPush(body as RoadmapSyncPushRequest);
          if ("error" in result) {
            return Response.json({ error: result.error, code: result.code }, { status: result.status });
          }
          // A refused push is not a request error: the body carries the
          // upstream row the replica needs to arbitrate against.
          if (!result.ok) return Response.json(result.conflict, { status: 409 });
          return Response.json(result.response);
        }
        case "/roadmap/sync/resolve-relayed": {
          const settled = handleRoadmapSyncLotRelay(Object(body) as RoadmapSyncLotRelayRequest);
          if ("error" in settled) {
            const { status, ...refusal } = settled;
            return namedAnswer(body, refusal, status);
          }
          return namedAnswer(body, settled);
        }
        case "/roadmap/sync/queue-delta": {
          const result = handleRoadmapQueueDelta(body as RoadmapQueueDeltaRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return namedAnswer(body, errorBody, status);
          }
          if (!result.ok) return namedAnswer(body, result.conflict, 409);
          return namedAnswer(body, result.response);
        }
        case "/roadmap/sync/lock": {
          const result = handleRoadmapSyncLock(body as RoadmapSyncLockRequest);
          // Narrowed on `ok`, not on `error`: the inactive refusal carries its
          // own error field INSIDE its body, and an `"error" in result` test
          // would drag it into the generic error shape.
          if (!("ok" in result)) {
            const { status, ...errorBody } = result;
            return namedAnswer(body, errorBody, status);
          }
          if (!result.ok) return namedAnswer(body, "inactive" in result ? result.inactive : result.contested, 409);
          return namedAnswer(body, "claim" in result ? result.claim : result.release);
        }
        case "/roadmap/sync/status":
          return Response.json(handleRoadmapSyncStatus());
        case "/federation/sync": {
          const result = handleFederationSync(body as FederationSyncRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/federation/send": {
          const result = await handleFederationSend(body as FederationSendRequest);
          // Narrowed on `status`, not `error`: the send's own refusal carries
          // an error field inside a 200 body, as /send-message answers it.
          if ("status" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/sync/conflicts": {
          const result = await handleRoadmapSyncConflicts(body as RoadmapSyncConflictsRequest);
          if ("error" in result) {
            return Response.json({ error: result.error, code: result.code }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/roadmap/sync/resolve": {
          const result = handleRoadmapSyncResolve(body as RoadmapSyncResolveRequest);
          if ("error" in result) {
            const { status, ...refusal } = result;
            return Response.json(refusal, { status });
          }
          return Response.json(result);
        }
        case "/graph-draft/add": {
          const result = handleGraphDraftAdd(body as GraphDraftAddRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/graph-draft/list": {
          const result = handleGraphDraftList(body as GraphDraftListRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/add": {
          const result = handleApprovalAdd(body as ApprovalAddRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/wait": {
          const result = await handleApprovalWait(body as ApprovalWaitRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/claim": {
          const result = handleApprovalClaim(body as ApprovalClaimRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json(
              { error: result.error, ...(result.state !== undefined ? { state: result.state } : {}) },
              { status: result.status }
            );
          }
          return Response.json(result);
        }
        case "/approval/withdraw": {
          const result = handleApprovalWithdraw(body as ApprovalWithdrawRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json(
              { error: result.error, ...(result.state !== undefined ? { state: result.state } : {}) },
              { status: result.status }
            );
          }
          return Response.json(result);
        }
        case "/approval/list": {
          const result = handleApprovalList(body as ApprovalListRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/delivered": {
          const result = handleApprovalDelivered(body as ApprovalDeliveredRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/channel-connect": {
          const result = await handleChannelConnect(body as Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/channel-disconnect": {
          const result = await handleChannelDisconnect(body as Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/channel-list": {
          const result = handleChannelList(body as Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/token-mint": {
          const result = handleApprovalTokenMint(body as ApprovalTokenMintRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/approval/token-revoke": {
          const result = handleApprovalTokenRevoke(body as ApprovalTokenRevokeRequest & Record<string, unknown>);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/graph-draft/open": {
          const result = handleGraphDraftOpen(body as GraphDraftOpenRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/dispatch-request/add":
        case "/dispatch-request/add-lot": {
          const result = await handleDispatchRequestAdd(body as DispatchRequestAddRequest, path);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/dispatch-request/list": {
          const result = handleDispatchRequestList(body as DispatchRequestListRequest);
          if ("error" in result) {
            const { status, ...errorBody } = result;
            return Response.json(errorBody, { status });
          }
          return Response.json(result);
        }
        case "/dispatch-request/resolve": {
          const result = handleDispatchRequestResolve(body as DispatchRequestResolveRequest);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/tile-peers": {
          const result = handleTilePeers(body as TilePeersRequest | null);
          if ("error" in result) {
            return Response.json({ error: result.error }, { status: result.status });
          }
          return Response.json(result);
        }
        case "/poll-messages":
          return Response.json(handlePollMessages(body as PollMessagesRequest));
        case "/peek-messages":
          return Response.json(handlePeekMessages(body as PollMessagesRequest));
        case "/group-stats":
          return Response.json(handleGroupStats());
        default:
          return Response.json({ error: "not found" }, { status: 404 });
      }
    } catch (e) {
      const errorId = randomBytes(4).toString("hex");
      log.error(`request ${url.pathname} failed with 500 error_id=${errorId}`, e);
      return Response.json({ error: "internal error", error_id: errorId }, { status: 500 });
    }
  },
});

log.info(
  `[claude-peers broker v0.9.0] listening on ${BIND_HOST}:${PORT} ` +
  `(db: ${DB_PATH}, dormant_ttl=${DORMANT_TTL_HOURS}h, msg_ttl=${MESSAGE_TTL_DAYS}d, draft_ttl=${GRAPH_DRAFT_TTL_DAYS}d, ` +
  `flush_cap=${FLUSH_MAX_COUNT}/${FLUSH_MAX_AGE_HOURS}h, purge_interval=${PURGE_INTERVAL_SEC}s, ` +
  `activity_timeout=${ACTIVITY_TIMEOUT_MS / 1000}s, ws_idle=${WS_IDLE_TIMEOUT_SEC}s, ` +
  `active_stale=${ACTIVE_STALE_SEC}s, sweep_interval=${SWEEP_INTERVAL_SEC}s, ` +
  `lock_ttl=${LOCK_TTL_SEC}s, lock_grace=${LOCK_GRACE_SEC}s, ` +
  `mode=${BROKER_MODE}, serve_replicas=${SERVE_REPLICAS ? "on" : "off"}` +
  (BROKER_MODE === "replica"
    ? `, upstream=${UPSTREAM_URL}, sync_tick=${SYNC_TICK_MS}ms, federation_grace=${FEDERATION_GRACE_SEC}s`
    : "") +
  `, auth=${BROKER_TOKEN ? "token" : "none"})`
);
