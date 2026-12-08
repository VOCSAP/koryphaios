// Membership is independent of the queue rank: a dispatched card leaves the queue and stays in its lot.

import type { ApprovalAuthProof, AtomicDispatchIntent, RoadmapItem } from "./types.ts";

/**
 * Lot of the queue that carries no name. A real id and never null, because
 * ordering is keyed by (project_key, lot_id).
 */
export const DEFAULT_ROADMAP_LOT_ID = "default";

export const ROADMAP_LOT_COLOR_COUNT = 8;
export const ROADMAP_LOT_NAME_MAX = 120;
/** A card or lot id: what randomUUID produces, plus the dashed-hex tolerance. */
export const ROADMAP_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ROADMAP_AUTHOR_MAX = 128;
/** Who created a lot: a peer id, a relayed or command line author, never free text. */
export const ROADMAP_LOT_AUTHOR_REGEX = new RegExp(`^[a-z0-9:_-]{1,${ROADMAP_AUTHOR_MAX}}$`);
/** `format` of an export carrying its lots; /roadmap/import-lots takes no other. */
export const ROADMAP_FILE_FORMAT = "koryphaios-roadmap/2";

export interface RoadmapLot {
  /** Unique within its project; two lots may share a name. */
  id: string;
  project_key: string;
  name: string;
  /** Attribution only: composing a lot reserves nothing. */
  created_by: string;
  /** ISO 8601 UTC. */
  created_at: string;
  /** ISO 8601 UTC; null while the lot is open. */
  closed_at: string | null;
  /** Palette slot, 0-based; null once the lot is closed. */
  color: number | null;
}

export interface RoadmapLotCard {
  id: string;
  /** null: the card belongs to no lot. A queued card always names one. */
  lot_id: string | null;
  /** Positive integer counted from 1; null: not in the queue. */
  queue: number | null;
}

/** `from` and `to` are lot ids; null stands for "in no lot". */
export interface RoadmapLotMove {
  ids: readonly string[];
  from: string | null;
  to: string | null;
}

export interface RoadmapLotAuthorFields {
  by: string;
  instance_token?: string;
}

/**
 * What the operator signs on a write of a lot besides its fields, an operator proof covering a body and no
 * door: a missing field is 400 `lot_invalid_request`. Judged on the signed operator alone for a create and a move.
 */
export interface RoadmapLotWriteBinding {
  /** The path the body is posted to; another one is refused, 403 `lot_unauthorized`. */
  route: string;
  /** As /health gives it; another broker refuses the write, 409 `lot_broker_mismatch`. */
  broker_id: string;
}

export interface RoadmapLotCreateRequest extends RoadmapLotAuthorFields, Partial<RoadmapLotWriteBinding> {
  project_key: string;
  name: string;
}

export interface RoadmapLotCreateResponse {
  lot: RoadmapLot;
}

export interface RoadmapLotListRequest {
  project_key: string;
}

export interface RoadmapLotListResponse {
  lots: RoadmapLot[];
  /** False on a replica broker, which takes no lot write. */
  writable: boolean;
}

/** Why a lot route refused, besides the `lot_execution_*` codes of the execution guard. */
export type RoadmapLotRefusalCode =
  | "lot_invalid_request"
  | "lot_unauthorized"
  | "lot_replica_read_only"
  | "lot_unknown"
  | "lot_unknown_card"
  | "lot_unknown_send"
  | "lot_closed"
  | "lot_mismatch"
  | "lot_directive"
  | "lot_card_locked"
  | "lot_card_terminal"
  | "lot_card_inactive"
  | "lot_queue_incomplete"
  | "lot_queue_stale"
  | "lot_open_send"
  | "lot_execution_open_sends"
  | "lot_frontier_too_wide"
  /** The lot holds as many executions as one may: no start and no resume, the work goes on in a new lot. */
  | "lot_executions_full"
  | "lot_broker_mismatch"
  /** One execution of the lot is claimed under two origins: no send, start, resume or branch confirmation. */
  | "lot_quarantined";

/** Refused by /roadmap/import-lots alone, so left out of the codes every lot gesture can meet. */
export type RoadmapImportLotsRefusalCode = "lot_purged";

/** Rename and close take an operator-signed body naming a lot other than the default one. */
export interface RoadmapLotRenameRequest extends RoadmapLotAuthorFields, RoadmapLotWriteBinding {
  project_key: string;
  lot_id: string;
  name: string;
}

export interface RoadmapLotRenameResponse {
  lot: RoadmapLot;
}

/** Ends the lot itself, for good; closing its execution is another route. */
export interface RoadmapLotShutRequest extends RoadmapLotAuthorFields, RoadmapLotWriteBinding {
  project_key: string;
  lot_id: string;
}

export interface RoadmapLotShutResponse {
  lot: RoadmapLot;
  /** Cards neither done nor archived, now in no lot. The others stay as the lot's trace. */
  released: string[];
}

/** Operator-signed. The waves replace the whole queue of a named lot; empty clears it. */
export interface RoadmapLotOrderRequest extends RoadmapLotAuthorFields, RoadmapLotWriteBinding {
  project_key: string;
  lot_id: string;
  waves: string[][];
  /** The lot's queue revision the operator read. */
  expected_queue_rev: number;
}

export interface RoadmapLotOrderResponse {
  lot_id: string;
  queue_rev: number;
  /** The lot's queued cards in queue order, ranks included. */
  items: RoadmapItem[];
}

/** The controller of a lot's execution mandates one session of its own Kory run. */
export interface RoadmapLotGrantRequest extends RoadmapLotAuthorFields {
  /** Absent: the project of the caller's own registration. */
  project_key?: string;
  lot_id: string;
  to_peer_id: string;
}

export interface RoadmapLotGrantResponse {
  lot_id: string;
  epoch: number;
  peer_id: string;
}

/** The execution routes take an operator-signed body; `lot_id` may name the default queue where noted. */
export interface RoadmapLotExecutionStateRequest extends RoadmapLotAuthorFields {
  project_key: string;
  /** The default queue is accepted: it has sends and no execution. */
  lot_id: string;
  /**
   * A session proof of the window's run credential over `{ project_key, lot_id }`,
   * for `held_by_window`.
   */
  window_auth?: ApprovalAuthProof;
}

/** What an operator reads of an execution: no run, no instance digest. */
export interface RoadmapLotExecutionView {
  epoch: number;
  state: "running" | "interrupted";
  group_id: string;
  controller_peer_id: string;
  started_at: string;
  interrupted_at: string | null;
  interrupted_reason: string | null;
  /** The signing operator holds it. */
  own: boolean;
  /** The window whose run proof the read carries holds it; false without one, absent from a broker that does not say. */
  held_by_window?: boolean;
}

/** One send still waited on: its card is neither closed, sent again nor set aside. */
export interface RoadmapLotOpenSend {
  card_id: string;
  /** 0 on the default queue. */
  epoch: number;
  mode: AtomicDispatchIntent["mode"];
  target_peer_id: string;
  sent_at: string;
  claimed_at: string | null;
  /** The signing operator sent it. */
  own: boolean;
}

export interface RoadmapLotQueuedCard {
  card_id: string;
  queue: number;
  content_rev: number;
  dispatch_state_tag: string;
}

/** Most entries of one branch list an answer carries; the list's total says how long it is. */
export const LOT_BRANCH_LIST_MAX = 32;

export interface RoadmapLotForeignBranch {
  execution_ref: string;
  /** As its start fact declares it, unattested. */
  origin_broker_id: string;
  /** As that fact declares it, unattested and outside the branch-confirmation digest; absent from a start that carries none. */
  started_at?: string;
}

/** The executions of a lot this broker cannot order, from the facts it holds of it. Lists are sorted by reference. */
export interface RoadmapLotBranches {
  /** Executions that neither follow nor precede some other one. */
  concurrent: string[];
  concurrent_total: number;
  /** Executions resting on a fact not held: nothing is concluded of them, and they hold every send back. */
  awaiting: string[];
  awaiting_total: number;
  /** The executions the digest names: those of other brokers that are concurrent or still open. */
  foreign: RoadmapLotForeignBranch[];
  foreign_total: number;
  /** What a confirmation signs: the whole foreign list, past what an answer carries, and the lot's plan. */
  digest: string;
  confirmed: boolean;
  /** No send of the lot goes: concurrent executions the operator has not confirmed, one awaiting, or a quarantine. */
  suspended: boolean;
  /** An execution of the lot is claimed under two origins, which no confirmation lifts. Absent otherwise. */
  quarantined?: true;
}

/** A card of a lot still open here that the upstream of this replica holds closed. */
export interface RoadmapLotDoneElsewhere {
  card_id: string;
  status: "done" | "archived";
}

export interface RoadmapLotExecutionStateResponse {
  lot_id: string;
  /** What a start signs: the lot's last closed epoch, 0 when none. */
  closed_epoch: number;
  execution: RoadmapLotExecutionView | null;
  open_sends: RoadmapLotOpenSend[];
  queue: RoadmapLotQueuedCard[];
  /** What an order of the lot signs; absent from a broker without the order route. */
  queue_rev?: number;
  /** Absent from a broker without offline lots. */
  branches?: RoadmapLotBranches;
  /** Absent when there is none, and from any broker but a replica with offline lots. */
  done_elsewhere?: RoadmapLotDoneElsewhere[];
}

export interface RoadmapLotExecutionGesture extends RoadmapLotAuthorFields, RoadmapLotWriteBinding {}

export interface RoadmapLotResumeRequest extends RoadmapLotExecutionGesture {
  project_key: string;
  lot_id: string;
  /** The interrupted epoch the operator read. */
  expected_epoch: number;
  /** The session of the signing run that takes the lot over. */
  to_peer_id: string;
  group_id: string;
  group_secret_hash: string | null;
  run_ref: string;
}

export interface RoadmapLotResumeResponse {
  lot_id: string;
  epoch: number;
}

export interface RoadmapLotCloseRequest extends RoadmapLotExecutionGesture {
  project_key: string;
  lot_id: string;
  expected_epoch: number;
  /** The cards with an open send the operator saw: closes and settles them, refused if the open set differs. */
  confirm_card_ids?: string[];
}

export interface RoadmapLotCloseResponse {
  lot_id: string;
  epoch: number;
  /** Cards whose send was still open. */
  settled: string[];
}

export interface RoadmapLotRemoveSendRequest extends RoadmapLotExecutionGesture {
  project_key: string;
  /** The default queue is accepted: the operator sets aside a send of its own. */
  lot_id: string;
  /** 0 on the default queue. */
  expected_epoch: number;
  card_id: string;
}

export interface RoadmapLotRemoveSendResponse {
  lot_id: string;
  card_id: string;
  settled: number;
}

/** The operator lets a lot go on beside the executions of other brokers it read: refused once the digest moved. */
export interface RoadmapLotConfirmBranchRequest extends RoadmapLotExecutionGesture {
  project_key: string;
  lot_id: string;
  digest: string;
}

export interface RoadmapLotConfirmBranchResponse {
  lot_id: string;
  digest: string;
}

export interface RoadmapLotMoveRequest extends RoadmapLotAuthorFields, RoadmapLotMove, Partial<RoadmapLotWriteBinding> {
  project_key: string;
}

export interface RoadmapLotMoveResponse {
  items: RoadmapItem[];
}

export interface RoadmapExportResponse {
  format: typeof ROADMAP_FILE_FORMAT;
  project_key: string;
  exported_at: string;
  items: RoadmapItem[];
  lots: RoadmapLotFileEntry[];
}

/**
 * /roadmap/import-lots: items and lots written together or not at all. A broker
 * without the route answers 404 before writing anything.
 */
export interface RoadmapImportLotsRequest extends RoadmapLotAuthorFields {
  format: typeof ROADMAP_FILE_FORMAT;
  project_key: string;
  /** Absent: the lots are restored over the cards as they are stored. */
  items?: unknown[];
  lots: RoadmapLotFileEntry[];
  /** Overrides the lock of a card, and brings back closed a lot purged here, which a replica never does. */
  force?: boolean;
}

export interface RoadmapImportLotsResponse {
  imported: number;
  /** Items left as stored; none of them is a member of an imported lot. */
  skipped: string[];
  lots_created: string[];
  /** Members whose lot or rank this import wrote. */
  cards_placed: string[];
}

export type RoadmapLotMoveResult<C extends RoadmapLotCard> =
  | { ok: true; cards: C[] }
  | { ok: false; code: "same_lot" }
  | { ok: false; code: "unknown_card" | "lot_mismatch"; card_id: string };

export function isNamedRoadmapLot(lotId: string | null | undefined): boolean {
  return typeof lotId === "string" && lotId !== DEFAULT_ROADMAP_LOT_ID;
}

export function lotForRank(lotId: string | null | undefined, rank: number | null): string | null {
  return lotId ?? (rank === null ? null : DEFAULT_ROADMAP_LOT_ID);
}

export function lotMembers<C extends RoadmapLotCard>(cards: readonly C[], lotId: string): C[] {
  return cards.filter((card) => card.lot_id === lotId);
}

/**
 * The only way a card changes lot, all or nothing over one project's cards.
 * Naming the source is what keeps membership exclusive: a card held elsewhere
 * is refused. A moved card drops its rank, which only means something inside
 * the lot it leaves.
 */
export function moveLotMembers<C extends RoadmapLotCard>(
  cards: readonly C[],
  move: RoadmapLotMove,
): RoadmapLotMoveResult<C> {
  if (move.from === move.to) return { ok: false, code: "same_lot" };
  const byId = new Map(cards.map((card) => [card.id, card]));
  for (const id of move.ids) {
    const card = byId.get(id);
    if (card === undefined) return { ok: false, code: "unknown_card", card_id: id };
    if (card.lot_id !== move.from) return { ok: false, code: "lot_mismatch", card_id: id };
  }
  const moved = new Set(move.ids);
  return {
    ok: true,
    cards: cards.map((card) => (moved.has(card.id) ? { ...card, lot_id: move.to, queue: null } : card)),
  };
}

export interface RoadmapLotMember {
  /** A card id; an import also takes a prefix that names one card of the project. */
  card: string;
  /** Positive integer shared by the cards of one wave; null: not in the queue. */
  rank: number | null;
}

/** One lot of an export file. Its members alone say which cards it holds. */
export interface RoadmapLotFileEntry extends Omit<RoadmapLot, "project_key"> {
  members: RoadmapLotMember[];
}

const isDate = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readLotMember(raw: unknown): RoadmapLotMember | null {
  if (!isRecord(raw) || typeof raw.card !== "string" || !raw.card) return null;
  const { rank } = raw;
  if (rank !== null && !(typeof rank === "number" && Number.isSafeInteger(rank) && rank >= 1)) return null;
  return { card: raw.card, rank };
}

/** The field at fault, or the entry rebuilt field by field. A closed lot holds no colour. */
function readLotEntry(raw: unknown): RoadmapLotFileEntry | string {
  if (!isRecord(raw)) return "entry";
  const { id, name, created_by, created_at, closed_at, color, members } = raw;
  if (typeof id !== "string" || !ROADMAP_ID_REGEX.test(id) || id === DEFAULT_ROADMAP_LOT_ID) return "id";
  if (typeof name !== "string" || !name || name !== name.trim() || name.length > ROADMAP_LOT_NAME_MAX) return "name";
  if (typeof created_by !== "string" || !ROADMAP_LOT_AUTHOR_REGEX.test(created_by)) return "created_by";
  if (!isDate(created_at)) return "created_at";
  if (closed_at !== null && !isDate(closed_at)) return "closed_at";
  const slot = color ?? null;
  if (
    slot !== null &&
    !(typeof slot === "number" && Number.isInteger(slot) && slot >= 0 && slot < ROADMAP_LOT_COLOR_COUNT)
  ) {
    return "color";
  }
  if (!Array.isArray(members)) return "members";
  const read = members.map(readLotMember);
  if (!read.every((member): member is RoadmapLotMember => member !== null)) return "members";
  return {
    id,
    name,
    created_by,
    created_at: new Date(created_at).toISOString(),
    closed_at: closed_at === null ? null : new Date(closed_at).toISOString(),
    color: closed_at === null ? slot : null,
    members: read,
  };
}

/** The `lots` of an export file, refused whole on any fault. */
export function readRoadmapLotEntries(raw: unknown): { lots: RoadmapLotFileEntry[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "lots must be an array" };
  const lots: RoadmapLotFileEntry[] = [];
  const listed = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const lot = readLotEntry(entry);
    if (typeof lot === "string") return { error: `invalid lot at index ${index}: ${lot}` };
    if (listed.has(lot.id)) return { error: `lot '${lot.id}' is listed twice` };
    listed.add(lot.id);
    lots.push(lot);
  }
  return { lots };
}

/** Strictly older than the retention; an unreadable date keeps its lot, since NaN compares false. */
export function closedLotExpired(closedAt: string | null, nowMs: number, ttlDays: number): boolean {
  return closedAt !== null && nowMs - Date.parse(closedAt) > ttlDays * 86_400_000;
}

/** Throws on a stored colour outside the palette: it would silently skew every later allocation. */
export function allocateLotColor(lots: readonly Pick<RoadmapLot, "color">[]): number {
  const uses = new Array<number>(ROADMAP_LOT_COLOR_COUNT).fill(0);
  for (const { color } of lots) {
    if (color === null) continue;
    if (!Number.isInteger(color) || color < 0 || color >= ROADMAP_LOT_COLOR_COUNT) {
      throw new RangeError(`roadmap lot colour out of range: ${color}`);
    }
    uses[color]! += 1;
  }
  return uses.indexOf(Math.min(...uses));
}
