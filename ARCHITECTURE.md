# Architecture (core claude-peers)

Two entrypoints. Two deployment modes (local-only / HTTP).

- `server.ts` -- per-session MCP stdio server. Spawned by Claude Code, runs locally on
  the PC. Detects local context (cwd, git_root, branch, hostname, pid, project_key)
  and resolves the group via `resolveGroup` from `shared/config.ts`. Registers with
  the broker (HTTP), opens a WebSocket for push delivery. On SIGTERM/SIGINT or stdin
  EOF (Claude Code exits or shuts the MCP server down), `server.ts` calls
  `/disconnect` then `process.exit(0)`. This is the primary auto-disconnect path on
  every platform.

- `broker.ts` -- singleton HTTP + WebSocket daemon on `<BIND_HOST>:<port>` + SQLite.
  Endpoints: `/register`, `/heartbeat`, `/set-summary`, `/disconnect`,
  `/unregister`, `/set-id`, `/list-peers`, `/send-message`, `/poll-messages`,
  `/peek-messages`, `/group-stats`, `/announce` (Deck outbound broadcast, see
  below), `/operator-inbox`, the `/roadmap/*` routes, `/federation/sync` and
  `/federation/send` (served by an upstream to its replicas, see "Peer
  federation") and the `/ws` upgrade.
  Two cleanup timers:
  `cleanStalePeers` (every `CLAUDE_PEERS_CLEAN_INTERVAL_SEC` = 30s default:
  same-host PID-dead -> dormant via `process.kill(pid, 0)`, dormant past 24h ->
  DELETE cascade; cross-host peers where `peer.host != hostname()` are skipped in
  the PID check because the broker cannot reason about a foreign machine's process
  table -- they are reaped by the heartbeat sweep instead) and `sweepInactivePeers`
  (every `CLAUDE_PEERS_DORMANT_SWEEP_SEC` = 60s default: active without recent
  heartbeat for more than `CLAUDE_PEERS_ACTIVE_STALE_SEC` = 120s default -> dormant).
  Worst case for a crashed cross-host peer: ~180s before it flips dormant
  (120s stale threshold + one 60s sweep tick).

- `cli.ts` -- diagnostic CLI for the broker (status, peers, groups, kill-broker,
  roadmap-export/import).

- `shared/config.ts` -- Centralized configuration loader. Settings: env var > settings file > default. Group resolution is hierarchical: `.claude-peers.local.json` > `.claude-peers.json` (walking up to git_root) > user config `default_group` > env `CLAUDE_PEERS_GROUP` > sentinel `'default'`. Helpers: `resolveGroup`, `resolveGroupName`, `resolveGroupSecret`, `computeGroupId`, `computeGroupSecretHash`, `brokerUrl`. Settings file at `$XDG_CONFIG_HOME/claude-peers/config.json` (Linux/macOS) or `%APPDATA%\claude-peers\config.json` (Windows). The `groups` field maps logical names to secrets; `default_group` picks one. HTTP mode fields: `broker_url` (direct broker URL, overrides loopback), `broker_token` (Bearer auth token), `bind_host` (broker listen address).
- `shared/types.ts` -- Shared types: `InstanceToken` (UUID v4 routing), `PeerId` (display, mutable), `GroupId` (32-hex or 'default'), `Peer` (full row with `status: 'active' | 'dormant'`), `Message` (with `from_token`/`to_token` and `group_id`), `WsMessageFrame`, `WsFrame`.
- `shared/summarize.ts` -- Auto-summary generation. Multi-provider: Anthropic (`api.anthropic.com/v1/messages`) or any OpenAI-compatible `/chat/completions` endpoint (LiteLLM, Ollama via `/v1`, vLLM, OpenAI, OpenRouter). Provider selection via `CLAUDE_PEERS_SUMMARY_PROVIDER` (default `auto` resolves at runtime). Heuristic fallback always returns a non-empty string on any failure. Also hosts `computeProjectKey` and `normalizeRemoteUrl`.
- `shared/peer-cache.ts` -- Opt-in writer (via env `CLAUDE_PEERS_STATUS_LINE_CACHE=1`, off by default) that puts the active `peer_id` into `$HOME/.claude/peers/peer-id-<cwd_key>-<session_id>.txt` after every `/register` so a status-line script can display it. The session suffix comes from `CLAUDE_CODE_SESSION_ID` (Claude Code 2.x+), passed through `sanitizeSessionId` (only `[A-Za-z0-9-]`, capped at 64 chars) -- this is what disambiguates multiple sessions sharing the same cwd. When `CLAUDE_CODE_SESSION_ID` is unset the writer falls back to the legacy `peer-id-<cwd_key>.txt` layout. `computeCwdKey` matches the bash sanitization (non-`[A-Za-z0-9-]` chars to `_`, last 40 chars with explicit offset to dodge the MSYS2 bash 5.2 `${str: -N}` quirk). Writes are best-effort and never break the register flow.

## Shared roadmap

One `roadmap_items` table in the broker DB, scoped by `project_key` (normalized git remote; repos without a remote fall back to `local:<sha256(git_root||cwd)[:16]>` computed identically by `server.ts` and the Deck's `roadmap-service.ts`). Items carry `kind` (feature|bug|debt|idea|chore), MoSCoW `priority`, `value`/`effort` levels, `status` (idea|planned|in_progress|done|archived), a `triage` role (needs-triage|needs-info|ready-for-agent|ready-for-human|wontfix, null while never triaged -- who the card WAITS ON, orthogonal to status and priority, filtered through `triages` on `/roadmap/list`; `wontfix` and `priority: wont` are the same fact said twice, so a write making them disagree is refused rather than deriving one from the other, and a startup migration promotes the five strings out of the tag list into the column), tags, dependencies, a `queue` position (targeted dispatch to the team-lead), a `context` agent briefing (description = what, rationale = why, context = how/where -- filled by agents on `roadmap_add`, by the operator in the Deck editor, or by the 🪄 wand), and plain-text `created_by`/`updated_by` attribution (no FK -- no cleanup timer touches the table except the lock sweep below; deletion is a reversible archive via `deleted_at`). Routes: `POST /roadmap/list|upsert|archive|import|reorder`, `GET /roadmap/export`. `/roadmap/reorder` atomically rewrites a project's whole dispatch queue (`ids` in order become `queue` 1..N, every other queued item is unqueued; capped at 500 ids) so the Deck's Workflow lane can insert/reorder mid-queue without racing agents with N separate upserts. Agents interact through the `roadmap_*` MCP tools (unique id prefixes accepted); the Deck reads/writes over the same routes with `by='deck'`. **Author proof (`resolveRoadmapAuthor`, `broker.ts`)**: every write route resolves the claimed author before honouring it. A presented `instance_token` WINS over `by` (it is the `peers` primary key, so the recorded author is the peer the token belongs to); a sentinel token is refused 403 (those values are public constants, not credentials); with NO token, `by` may only claim a name that belongs to no real peer -- claiming a registered peer_id is refused 401, so `instance_token` is effectively MANDATORY as soon as `by` names one. A reserved name (`by='deck'`, `operator`) requires an operator signature by a key of the broker's trust policy (see "Operator trust policy"). A JSON export can be re-seeded into the live roadmap with `bun cli.ts roadmap-import <file> --by <name>` (`--by` is required, card 40ddf1f5: the route now resolves and checks the author like every other write; every locked card is skipped unless `--force`; the pattern once used by the now-removed `roadmap-seed-*.json`; current deferred backlog is centralized in `BACKLOG.md`, and a seed can be recreated from git history if needed).

### Agent work-lock (PLAN K2)

`locked`/`locked_by`/`locked_at` distinguish "really being worked on" from "in_progress but waiting". The lock is implicit and costs no extra round-trip: a **non-`deck`** author writing `status=in_progress` claims the lock under its `by` peer_id (the Deck's own in_progress writes never lock -- "submitted" is not "started"); any transition out of in_progress releases it; an explicit `locked: true|false` upsert field overrides. While locked, a status write (or lock claim) by anyone but the owner or `deck` is refused with 409 (`force: true` bypasses, but ONLY for a PROVEN author -- a body with no valid `instance_token` cannot steal a locked item by adding that one field); non-status writes such as context enrichment stay open. Archive obeys the same guard.

Stale locks are swept by `releaseStaleLocks` (interval `CLAUDE_PEERS_LOCK_SWEEP_SEC=60`; integer 1 to 86400, anything else falls back to 60 with a warning), which unlocks and drops the item back to `planned` (attribution `lock-sweep`) when either: the item saw **no write at all** for `CLAUDE_PEERS_LOCK_TTL_SEC=21600` (6 h -- the heartbeat keeps a peer `active` even when Claude sits idle, so the TTL is the "session open but abandoned" net), or **no active peer** carries the owner's peer_id for the item's project and the lock is older than `CLAUDE_PEERS_LOCK_GRACE_SEC=600` (grace so a reconnecting session is not stripped mid-restart). The Deck adds a finer, local-only release: a locked item owned by one of its tiles whose PTY printed nothing for 2 h is unlocked by the idle-lock watcher (`index.ts`, `SessionService.lastOutputAt`).

**Lot execution guard.** A named lot under execution (`roadmap_lot_executions`, one open row per lot) is held by an operator, a group, a Kory run and one controller instance; `roadmap_lot_participants` lists the instances the controller granted. `beginOrContinueExecution` judges every upsert, archive, lock-park and lock-release that claims a card or changes its status, lock, kind, inactive flag, directive, directive targets or dependencies (rules in `shared/roadmap-execution.ts`): an agent is read from the binding of its own `instance_token`, never from the body; the signed operator may change from any window but claims only with the holder's `run_ref` and `group_id`; text writes stay free, and the default lot is never executed. Nothing in an agent write starts an execution. While an execution is not closed, nobody moves a card in or out of the lot (`/roadmap/lot/move`) and an import skips its cards, `force` included; on the upstream, where a replica proves no holder, `sync/push` refuses a change of any of those fields or of the deletion mark and takes the rest, `sync/queue-delta` refuses a rank or membership change (`locked_upstream`), and `sync/lock` answers a claim or a re-assertion `contested` while still accepting the release of a lock the relay holds. The controller mandates a worker of its own run through `/roadmap/lot/execution/grant`. A holder whose run credential is dead, whose peer row is gone, or who has been silent for `CLAUDE_PEERS_LOT_EXECUTION_TTL_SEC=600` leaves the lot `interrupted`, which never returns to `running`. On a replica no card of a named lot can be claimed.

**Named lot lifecycle.** `/roadmap/lot/rename`, `/roadmap/lot/close` and `/roadmap/lot/order` are operator-signed and read-only on a replica (`/roadmap/lot/list` answers `writable`). `order` replaces the lot's whole queue under the `queue_rev` that `/roadmap/lot/execution/state` serves; `close` is final: it frees the lot's colour, releases every card neither done nor archived, and is refused while an execution or a send is open. `move` refuses a directive into a named lot, `upsert` refuses turning a card of one into a directive, and `order` refuses a lot that holds one. `/roadmap/lot/execution/close` settles open sends only when `confirm_card_ids` names exactly them. Every refusal of a `/roadmap/lot/*` route carries a stable `code` beside `error`.

**Export and import.** `/roadmap/export` answers `format: "koryphaios-roadmap/2"`: the project's items, and `lots[]` with `id`, `name`, `created_by`, `created_at`, `closed_at`, `color` and `members: [{ card, rank | null }]`. `/roadmap/import` writes items alone and reads no membership; it refuses the whole file when a row would make a member of a named lot a directive (`lot_directive`) or move it to another project (`lot_mismatch`). The replication doors refuse `lot_directive` too: `/roadmap/sync/push` for a member of a named lot becoming a directive, `/roadmap/sync/queue-delta` version 2 for a `move_members`, `place` or `join` that brings a directive into a named lot or queues it there. `/roadmap/import-lots` (`format`, `project_key`, `by`, optional `items` and `force`, `lots`) writes items and lots in one transaction or nothing: membership comes from `members` alone, a card is a full id or a unique prefix, and a member in another named lot, a skipped member row, a directive, a ranked terminal or inactive card, an open card in a closed lot, an open send, or a written item stored in a carried lot whose members leave it out (`lot_mismatch`) refuses the file with a lot code. Ranks reach only a lot that holds none (or exactly the file's), and any change passes the execution guard, since bearer and `by` suffice here where `/roadmap/lot/order` asks the operator. A stored lot keeps its name and colour. A replica refuses the route (`lot_replica_read_only`). The author proof is resolved before the transaction, so a refused file still consumes its nonce and updates `approval_operators.last_seen_at`. `cli.ts roadmap-import` picks the route for a file that carries lots.

**Closed lot retention.** `sweepClosedLots` drops a lot closed for more than `CLAUDE_PEERS_CLOSED_LOT_TTL_DAYS` (default 30): in one transaction per lot every card of it gets `lot_id` and `queue` null, `updated_at` untouched, then the `roadmap_lots` row is deleted. Deleting a closed lot, by this broker or an older one on the same database, makes a trigger write its tombstone (`roadmap_lot_tombstones`: closing date and final queue revision), which lets a lot that expired be told apart from one never seen and decides nothing by itself. A lot with an open execution is kept, as is an unreadable `closed_at`; a lot whose transaction fails is logged and kept while the others go, and `/admin/purge-messages` counts it in `purge_failures`. The send register, executions, participants, queue revisions and receipts stay. A replica sweeps nothing and learns the detached cards from its upstream: a replica keeps a closed lot its upstream purged, and warns once per boot.

**Wave requests of a named lot.** `/dispatch-request/add-lot` takes a `lot_id` from the controller of the lot's running execution alone, granted workers excluded, and records that execution's group, run and epoch; a second pending request for the same lot and epoch answers with the first. `/dispatch-request/add` refuses any `lot_id` (400): a lot request has its own route, so a broker without lot requests answers 404 instead of parking it for the default queue. `/health` says `dispatch_request_lots: 1` to a Deck that lists them. `/dispatch-request/list` serves a lot's requests only to a caller sending `lots: true` with `auth`, a session proof of its run credential over the body: the operator, project, group and run are read from the stored token, and a `project_key` other than the token's is refused (two windows may share a group, and one operator runs several). It first settles every pending request its execution cannot serve, the outcome's `note` carrying `lot_closed`, `lot_execution_not_started`, `lot_execution_stale` or `lot_execution_interrupted`. `/roadmap/lot/execution/state` answers `held_by_window` only for `window_auth`, the same kind of proof over `{ project_key, lot_id }`. Every tile of a window holds its run credential. Either proof keeps one window from acting on another window's lot by mistake and stops a holder of the broker bearer alone; it does not resist a holder of the operator key, to whom the broker mints another credential for a live run. `/roadmap/lot/execution/grant` reads an absent `project_key` from the registration of the caller's `instance_token`.

### Replica mode

`brokerMode(config)` (`shared/config.ts`) has three answers: `local` (no `broker_url`), `remote` (`broker_url`, clients talk to it directly) and `replica` (`broker_url` + `offline_replica`), where the LOCAL broker keeps serving its clients on loopback and replicates `roadmap_items` against `broker_url`, its upstream -- so a network cut is invisible to the agents and the Deck. `roadmap_items` is replicated and peers and messages are federated (next paragraph); approvals, dispatch, graph drafts and the operator inbox stay local to each broker. Every card carries two monotonic counters stamped by SQLite triggers rather than by any handler (`rev`, the pull cursor, bumped by any tracked write; `content_rev`, bumped only when one of the sixteen content columns actually changes), plus the replica's reconciliation state (`sync_base_rev`/`sync_base` = the common ancestor, `sync_dirty`, `sync_state`, `sync_remote`) and the lock relay (`lock_scope` on the replica; `lock_relay`/`lock_relay_seen`/`lock_contested_by` upstream). `lock_contested_by`, when non-empty, is surfaced to agents too, not just the Deck, in `roadmap_list` rendering and in the `roadmap_update` ack -- on both the upstream and a replica, which persists the value it pulls rather than only relaying it in flight. The pass -- `setTimeout` re-armed at the end of each run, `CLAUDE_PEERS_SYNC_TICK_MS` (default 5000), backoff to 60 s, online/offline hysteresis logged once per transition -- pulls (`rev > cursor`, pages of 500), pushes every dirty card with `expected_content_rev = sync_base_rev` (409 = conflict, arbitrated by the operator through `/roadmap/sync/resolve` with `remote`/`local`/`merge_reopen`), then claims or releases its locks upstream. The queue rides with each push, and the upstream order wins on every row received, except the echo of an acknowledged push, which keeps a rank moved locally while that push was in flight, and except while a project has a pending queue entry (below). A reorder made on a replica does not ride with the push: it is journaled in `roadmap_queue_outbox` in the transaction that wrote it and sent to `queue-delta` after the content pass, quoting the revision adopted from the last final pull page; while a project has a pending entry the pull writes none of its ranks, an acknowledgement applies the upstream's ranks, and a refusal puts the upstream's ranks back and is reported in `queue_outbox` of the status (`docs/DESIGN-ROADMAP-QUEUE-DELTA.md`, replica side). A lock taken on a replica is relayed upstream under the replica's id with `locked_by_token = NULL` and kept alive by `lock_relay_seen`, which exempts it from the owner-gone sweep clause exactly as long as the replica keeps talking; a lock held upstream is mirrored locally as `lock_scope='remote'` and refuses local agents through the ordinary work-lock guard. Routes: `POST /roadmap/sync/pull|push|lock|queue-delta` (served by an upstream, 403 on a replica), `/roadmap/sync/status` (every mode), `/roadmap/sync/conflicts|resolve` (replica only, 409 elsewhere); `locked_by_token` and `operator_id` never cross the boundary in either direction. `queue-delta` applies one queue mutation of a project in relative operations (`place`, `join`, `remove`, `clear`) in a single transaction together with its receipt, `(replica_id, project_key, mutation_id)` being idempotent and a rank operation depending on `expected_queue_rev` only, never on a card's `content_rev`; the per-project queue revision (`roadmap_queue_state`) is stamped by triggers on every write of `queue` and published by `/roadmap/sync/pull` as `queue_revs`. Brief: `docs/DESIGN-ROADMAP-QUEUE-DELTA.md`. Deploy the upstream before its replicas: a replica facing an upstream without the `queue-delta` route (which sends no `queue_revs` either) keeps every entry in its journal, `queue_outbox.last_failure` reads `held: upstream queue revisions not adopted this pass (it is absent: the upstream predates queue-delta)`, and no rank written by `roadmap_update` is delivered, since the content push no longer carries one. Serving the replication routes (`pull|push|lock|queue-delta`) at all is an explicit, opt-in upstream role, not just a side effect of having a token: it requires `serve_replicas: true` (config) / `CLAUDE_PEERS_SERVE_REPLICAS=1` (env, same accepted spellings as `CLAUDE_PEERS_OFFLINE_REPLICA`) *and* a `broker_token` configured, each missing condition refused with a distinct message (`replica` / `serve_replicas` / `token`); `/health` exposes `serve_replicas`. A broker itself running in `replica` mode never serves these routes even if `serve_replicas: true` is also set on it (logged as a startup warning) -- no chaining, no cycle. The replica treats any such refusal as an unreachable upstream (same online/offline hysteresis as a network outage, logged once at startup) rather than a distinct status; `/roadmap/sync/status` carries no such extra requirement but is still gated by the broker's ordinary Bearer check like every other non-`/health` route. A push onto a card locked upstream by a peer this replica doesn't relay comes back 409 `reason: 'locked_upstream'`. A pushed `created_by`/`updated_by` naming a reserved identity (`deck`, `operator`) or a peer already registered upstream is rewritten `via:<replica8>:<name>`; that provenance is *asserted* by the relaying replica and trusted only at the same token level as the rest of this boundary, not independently verified, so the upstream separately refuses (400) any pushed author that already carries *another* replica's `via:` prefix, rewrites a pushed `lock-sweep` like a reserved name (`via:<replica8>:lock-sweep`, so a replica's own sweep travels but never qualifies for another broker's auto-resolution, which reads the raw `updated_by`), reapplies its own prefix idempotently rather than double-wrapping it, and stores a name unrecognized at push time verbatim (a TOCTOU if that peer registers upstream later: earlier rows stay unprefixed). Operator authority does not cross this boundary either: a push carries `replica_id`, the item and `expected_content_rev` under the Bearer, never an operator proof, so a card the operator signed on the replica lands upstream as `via:<replica8>:deck` with no `operator_id`. The replica's operator therefore needs an entry in the replica's own trust policy only; the upstream's operator routes accept that identity only if the upstream policy lists it too (see "Operator trust policy"). A push refused by a 4xx other than 409 is isolated per card (logged once, counted `refused` in status, excluded from the next push batch and retried on a slower cadence so it can't starve healthy rows) and never flips the connection offline; lock claims/releases refused the same way count `refused_locks`. Both counters are published as part of the same end-of-pass status snapshot as `online`/`last_error`, never mid-pass. Design brief: `docs/DESIGN-OFFLINE-REPLICA.md`.

**Offline lot facts.** An upstream serving replicas with `CLAUDE_PEERS_LOT_OFFLINE` on (off by default) announces `lot_offline_protocol: 1` on `/health` and `/roadmap/sync/pull`. `/roadmap/sync/push` then takes `{ replica_id, facts }` instead of a card: at most 500 public observations of executions, judged whole against the closed payloads of `shared/roadmap-lot-sync.ts` (an unlisted key, a mixed-case `project_key`, the default lot or an `origin_broker_id` claiming this broker refuses the batch, `lot_fact_invalid` or `lot_fact_origin`; with the flag off, `lot_offline_unsupported`). A fact is stored once per `fact_id` with its fingerprint and is its own receipt; a copy with another content leaves the stored one unchanged and records both in one provenance conflict per id, of 16 copies and 1 MiB at most (a batch that would pass either bound is refused whole, `lot_conflict_full`). The stored fact keeps the `replica_id` that relayed it first, which no answer serves. A pull sending `lot_offline_protocol: 1` gets the facts after `facts_since`, with `facts_next`. Facts grant nothing: no execution judge reads them. A broker that is not a replica also counts, in triggers and whatever the flag, a coordination revision per named lot in `roadmap_lot_sync_state`: it moves with the lot's name, colour or closure, with a card's lot or rank, with a ranked card turning terminal or back, and with a stored fact of the lot.

**Autonomous lot mutations.** Under the same flag, `/roadmap/sync/queue-delta` takes `version: 3`: `{ lots, meta, ops }`, each named lot carrying the base its author froze and the executions it knows, `meta` creating, renaming or closing lots, `ops` as in version 2 (`shared/roadmap-lot-sync.ts`; the flag off refuses it as an unknown version). The route stops reading a body past 2 MiB, whatever the envelope version, and the version 3 canonical text is bounded at 1 MiB (`lot_delta_too_large`). One transaction reads the receipt first, refuses unknown cards, a directive entering a named lot and operations the bases contradict without writing anything, then judges each lot: a tombstoned id, the three-way comparison, an execution of an ambiguous fact, an upstream execution or open send, a lock, a card found elsewhere than its source, a default rank moved without its current revision. With any of these, or a lot already in an open conflict, nothing is applied: one conflict covers every linked lot, the oldest surviving one revision up, the others marked `merged_into`, at most 16 branches and 4 MiB (`lot_conflict_full`). The answer, `applied`, `merged` or `conflict`, is stored whole as the receipt. `roadmap_lots.created_by` keeps the creator bases are compared with; lists, pulls and this answer show the relayed one, kept in `roadmap_lot_sync_state`, and a base naming either is accepted. A closed lot an open conflict names is not purged. A conflict is open while neither `merged_into` nor `resolution_id` is set, and `roadmap_sync_conflict_lots` indexes the lots each one names. Opening one is refused with 409 `lot_conflict_full`, whole and before any write, past 64 open shape conflicts per project or 32 per creating replica, and past 16 open provenance conflicts per lot or 256 per project (a facts batch then names the `fact_index`); joining or merging is never refused. `/roadmap/sync/status` of such an upstream adds `lot_conflicts` (`open_shape`, `open_fact`, `refused` since start). `/roadmap/lot/rename` and `/roadmap/lot/close` answer the relayed creator, `/roadmap/export` the canonical one. `replica_id` is not attested: beyond signing the relayed writes, it decides whether a fresh card lock yields to a mutation (`relayHoldsLock`), a limit accepted between cooperating brokers.

**Reading offline lots.** A pull sending `lot_offline_protocol: 1` also gets `broker_id`, `lot_states` (the named lots whose coordination revision moved after `lot_states_since`, 500 a page in change order up to `lot_states_high_water`, the mark captured on the first page of a reading and sent back until it ends, so that writes cannot keep it open and a lot moved past it comes in the next reading; a lot absent from a reading is not a deleted one), `lot_conflicts` summaries changed after `conflicts_since` (64 a page, cut earlier at 4 MiB of stored lists though never below one, with no bases or branches), `tombstones` after `tombstones_since` (500 a page) and `snapshot_complete`, true only when its card, fact, conflict, lot state and tombstone pages are all the last: bases and ranks are to be adopted from such a pull alone. Triggers number what the lot state and conflict cursors follow (`change_seq`) and what the tombstone one follows (`seq`). On the same upstream, `/roadmap/sync/conflicts` with that capability lists the open lot conflicts of a project in pages bounded as the pull's (`conflicts_since` in, `conflicts_next` and `complete` out), or serves one named by `conflict_id` whatever its state, each base and branch judged again by its grammar and rebuilt (`operator_id` dropped from fact copies, an entry its grammar refuses counted in `unreadable`), with `current`, the present state of every lot of the conflict, one purged or never held included, whose `upstream_rev` a resolution sends back as `expected_upstream_rev`, and `default_queue_rev`; without the flag or the capability it answers as a replica-only route. A conflict names 1000 lots at most: a mutation that would pass that, opening one or joining several, is refused 400 `lot_conflict_too_wide` and recorded nowhere. That reading asks for a configured `broker_token` like the other replication routes, and without one `/roadmap/sync/status` omits its lot conflict counts.

**Resolving a lot conflict.** On the same upstream, `/roadmap/sync/resolve` with `target: "lot_conflict"` takes the operator's decision `{ route, broker_id, project_key, conflict_id, revision, resolution_id, resolution, by: "deck", auth }`, the signed `route` and `broker_id` having to name this door and this broker; the flag off, the route answers as a replica-only one, and under it a body past 2 MiB is refused before it is parsed (`lot_resolution_too_large`). One transaction reads the receipt of `resolution_id` first (the same decision by the same resolver gets the stored answer, another is `lot_resolution_reused`), then the conflict (`lot_conflict_unknown`, `lot_conflict_merged` naming the last survivor, `lot_conflict_stale` on a resolved conflict or another `revision`, `lot_conflict_too_wide`), rereads the state from the tables and judges `resolution` with `validateResolution`. The broker then refuses (`lot_resolution_blocked` with `reasons`) a lot new to the conflict that another open conflict names, an open execution on a written lot, a closure or a move that strands an open send, a locked card moved or unqueued, and a closure over an ambiguous execution. Accepted, the planned lots and card places are written as judged: a lot new to the conflict is the operator's own, a lot of the conflict made offline shows the creator relayed by its replica, and a restored one comes back closed, kept (`kept_at`) and under the creator it showed. The conflict takes the `resolution_id`, leaves the index, and the answer `{ resolution_id, conflict_id, outcome, lots, default_queue_rev?, items, replayed }` is stored as its receipt.

**Peer federation.** A replica also relays its peers and their messages, so agents on different machines see each other in `list_peers` and reach each other with `send_message` through the upstream exactly as in `remote` mode, while every client keeps talking to its loopback broker only. The replica presents itself under its `replica_id` and designates each local peer by `relay_ref = sha256(instance_token)` hex truncated to 32 chars -- deterministic, non-invertible, stable across a resume; an `instance_token` never crosses the boundary in either direction. Upstream, a relayed peer is an ordinary `peers` row with `relay_id`/`relay_ref` filled (unique per pair), `via = <replica8>`, `pid = 0`, `client_pid = 0`, no `peer_sessions` row, and an internal `instance_token` minted by the upstream (FK of `messages`, key of `wsPool`) that is never returned to the replica; the upstream resolves that row first, then checks that the caller is its relay (`relay_id = replica_id`). The row gets `last_seen = now` on every sync it appears in, flips dormant at once when absent from its replica's list (this is how a local `/disconnect`, sweep or dead PID propagates, without a dedicated route), is excluded from the `cleanStalePeers` PID probe (`relay_id IS NOT NULL` -- `host` alone cannot tell a remote peer from a homonymous local one) and is reaped by the existing `sweepInactivePeers` when its replica falls silent (<= 180 s, no new clause). The replica writes the remote peers it receives into its own `peers` table as mirror rows -- `via` = `'upstream'` or the relaying replica's label, `upstream_peer_id` = their upstream name, keyed by `(group_id, upstream_peer_id) WHERE via IS NOT NULL`, a locally minted token never exposed nor accepted by any client route -- so `handleListPeers`, target resolution in `handleSendMessage`, `deriveDefaultId` and `set_id` see them without any query changing; the upstream never sends a replica its own relayed peers back, so an agent never sees itself under its alias. Two upstream routes, both behind `refuseWhenReplica`, `requireServeReplicas` and `requireBrokerToken` in that order after the ordinary Bearer (a replica never federates for another: no chaining): `POST /federation/sync`, called once per pass after the three roadmap passes (same timer, same hysteresis, same end-of-pass snapshot), whose peers list is register, heartbeat and disconnect in one message (each group goes through the TOFU of `/register`, but a group is only ever pinned when a presented peer belongs to it; a refused group lands in `refused_groups` and its peers are ignored; caps: 200 peers, 50 groups, group ids validated by shape, message text 64 KiB on both `/federation/send` and `/send-message`; a relayed row re-presented under another group is ignored with a warning rather than moved), whose response carries the directory of remote peers, the undelivered inbound messages addressed to this replica's relayed rows (`FederatedMessage`, cap 200 per pass, never `from_token`/`to_token`) and the names `assigned` upstream, and whose `ack` (ids inserted at the previous pass, filtered by `relay_id`) is the only thing that marks them `delivered = 1` upstream; and `POST /federation/send { replica_id, from_ref, to_peer_id, text }`, called SYNCHRONOUSLY from the replica's `handleSendMessage` when the target is a mirror, which resolves the sender as the row `(relay_id = replica_id, relay_ref = from_ref)` (404 otherwise), refuses `operator` (400) and reuses the upstream `handleSendMessage` with the row's internal token, its `{ ok, error? }` returned to the agent verbatim -- no local `messages` row is written for a relayed send, the sender's `last_activity_at` and the local mechanic A still apply. An inbound message is inserted locally by `insertMessage` (never `recordMessageTx`) with `federation_id` = `<upstream_id>:<id>` under a partial UNIQUE index (`INSERT OR IGNORE`: a batch re-pulled after a crash duplicates nothing; the `upstream_id` is a uuid every broker mints once and returns in the sync response, so an upstream whose database restarts its ids at 1 cannot shadow a different message -- delivered federated rows are purged after the message TTL like undelivered ones), `from_token` = the sender's mirror (created dormant if unknown), then WS-pushed; the three reception paths of `server.ts` are unchanged. Mechanic A (`ackPriorMessagesForSender`) is therefore exempted on both sides for a federated target: upstream it does not apply to messages addressed to a relayed row, on the replica an inbound insertion never marks the queued messages addressed to its sender's mirror -- "X replied, so X has processed its backlog" holds for a client reading its own broker, not for a peer whose messages are still waiting to be pulled by its replica. A `peer_id` already taken upstream (native peer, another replica's peer, reserved name) is suffixed like `deriveDefaultId` (`-2`, `-3`, sticky as long as the replica proposes the same name -- the proposal is kept in the retained `relay_base` column, so a peer genuinely named `x-2` that renames to a free `x` is followed rather than mistaken for a suffix; a local `set_id` is followed at the next pass when the new name is free); the replica persists the assigned name in `upstream_peer_id` on its local row and `formatPeer` shows it as `Federated as: <name>` while the local name is untouched; a mirror colliding with a local homonym is inserted under a suffixed local name, its `upstream_peer_id` keeping the true one, and the relay always translates to `upstream_peer_id`. Offline, one constant couples the visibility of remote peers and the lifetime of the outbound queue: `CLAUDE_PEERS_FEDERATION_GRACE_SEC` (default 600 = `LOCK_GRACE_SEC`, floor 1), measured from the offline transition. Within the grace, mirrors stay visible with a computed `link_down_since` (no column; `formatPeer` renders `Via: upstream broker (link down for Ns)` -- the remaining time is only said in the `send_message` ack, which carries `grace_left_sec`), their `last_seen` refreshed by every failed pass so the local sweep does not reap them, and a `send_message` to a remote peer is accepted `{ ok: true, queued: true }` -- the queue is nothing but the ordinary `delivered = 0` rows addressed to a mirror, drained in `id` order through `/federation/send` at the first successful pass (200 -> delivered, 4xx -> dropped and sender notified, network -> the pass fails and the row waits). Beyond it, in the same tick, every mirror flips dormant (the peer becomes "not found in your group"), the queue is deleted and each sender receives a local message from the `deck` sentinel naming the recipient and the duration: a queued message ends delivered, refused with a reason, or notified as dropped, never silently lost. Inbound messages emitted upstream during the cut wait there `delivered = 0` (TTL 7 d) and arrive at the first pass after reconnection, which also reactivates the mirrors and the relayed rows. The operator inbox and Deck announcements never cross the boundary, online or offline: an operator deposit (`notify_operator`, `ask_operator`) stays local, `/federation/send` refuses `operator`, `handleAnnounce` ignores mirrors (a broadcast does not count them, a targeted announce on one answers 404) -- the inbox is confined to the Kory session that drains it and the Deck only knows its own tiles. `toPublicPeer` is a pick-list (fail-closed, compared by a test to the live schema of `peers`): `via` and `upstream_peer_id` are published; `relay_id`, `relay_ref`, `instance_token`, `pid`, `client_pid`, `claude_cli_pid` are retained; `FederatedPeer` and `FederatedMessage` are pick-lists too. A 404 on `/federation/sync` (an upstream that does not serve these routes) is logged once, publishes `federation.active = false`, flips every mirror dormant and drops the outbound queue with the same sender notice as an expired grace, and is asked again at every pass so an upstream upgraded later is picked up without a restart; meanwhile a `send_message` to a remote name is refused, never queued. Any other failure counts for the online/offline hysteresis like a failed pull. Counters (`active`, `relayed`, `remote`, `queued`, `refused_groups`, `last_error`) are published in the same end-of-pass snapshot under the optional `federation` key of `RoadmapSyncStatus` (replica only; the Deck's `sanitizeSyncStatus` pick-list ignores it) and `/health` exposes `federation: 'on' | 'off' | 'unsupported'`. Design brief: `docs/DESIGN-PEER-FEDERATION.md`.

## Delivery hardening

Three cumulative mechanics in `broker.ts` eliminate the "backlog avalanche on
reconnect" pattern (a peer reopening on a known cwd receiving the entire
historical backlog at once):

- **A. Heuristic ack via `send_message`** (`handleSendMessage`, `ackPriorMessagesForSender`): when peer X posts a message in group G, all `delivered=0` messages addressed to X in G with `sent_at < now` are promoted to `delivered=1`. Rationale: if X replies, X has necessarily processed prior incoming messages.
- **B. Capped WS flush** (`flushPendingForToken`, `selectUndeliveredCapped`): the WS push replay at each auth is capped to `CLAUDE_PEERS_FLUSH_MAX_COUNT=20` most-recent messages within `CLAUDE_PEERS_FLUSH_MAX_AGE_HOURS=24`. Older or excess messages stay in DB; the LLM can still pull the full backlog via `check_messages` (`/poll-messages`, uncapped).
- **C. TTL purge** (`purgeOldMessages`): a sweep at boot and every `CLAUDE_PEERS_PURGE_INTERVAL_SEC=3600` (integer 60 to 86400: a lower integer is raised to 60, anything else falls back to 3600, both with a warning) deletes `delivered=0` rows older than `CLAUDE_PEERS_MESSAGE_TTL_DAYS=7`. `delivered=1` is never purged. Manual trigger: `GET /admin/purge-messages`.

The fire-and-forget contract stays intact: WS push never marks `delivered=1`. Only `check_messages` and mechanic A do, plus the TTL purge removes orphaned old undelivered rows. The four ENV vars are documented in `README.md`.

## Delegated tasks (ADR 002)

A delegator (Bob) can ask the broker to follow up a task given to a delegate (Alice): the broker wakes Bob when Alice has not closed it in time, then escalates to the operator inbox. Design and rejected options: `docs/adr/002-delegated-task-follow-up.md`. Only the local half exists: both participants must be local peers of the same broker.

- **Agent contract (MCP).** `send_message` with `deadline_sec` creates a task and returns its UUID, minted by the broker. Its label is derived from the message by `server.ts` (`taskLabelFromText`): control characters removed (newlines included), whitespace runs collapsed, trimmed, then cut to 30 code points, that is 29 plus an ellipsis when longer. It travels as `task_label`, which the broker revalidates. `task_id` alone cites the task: never a closure, never a new deadline. `task_id` + `deadline_sec` extends an `armed` task for its delegator without consuming a rearm, only when the new due time is later and within `max_deadline_sec`; it rearms an `overdue` task before its decision deadline when rearms remain. `task_id` + `task_action: "close"` closes it, by either participant: with a message and a recipient the report and the closure commit together; with neither, `server.ts` calls `/delegations/close` and reports that no message was sent. `deadline_sec` with `task_action` is refused. An ACK closes nothing. `check_messages(open_tasks_with=<peer_id>|"*")` lists the caller's non-closed delegated tasks without draining the mail. When the broker answers `ok` without a `task` to a call carrying `deadline_sec` or `task_action` (a broker that predates this feature), the tool returns an error rather than announcing a task.
- **Routes.** `/send-message` takes `deadline_sec`, `task_id`, `task_action`, `task_label`. `/delegations/list` `{ from_token, peer_id? }` (`peer_id` or `"*"`) returns the caller's non-closed tasks, ordered by due date then id. `/delegations/close` `{ from_token, task_id }`. `/delegations/attach` `{ from_token, message_id, deadline_sec }` attaches an ETA to an ordinary local message already sent by the caller; a retry returns the existing task with `already_tracked`. A task is resolved by `(task_id, caller's group)` first (404), then the caller must be one of its two participants (403). Creation requires a group that carries an operator inbox (a secret), two distinct local peers (relayed peers and sentinels refused) and at most 100 open tasks per delegator and group.
- **Storage.** `delegated_tasks`, without FK to `peers`: participants are bound by instance token, with peer-id snapshots for display, and each task freezes the policy in force at creation. `delegation_events` is unique per `(task, generation, kind)`. `messages.task_id` records the task a message validly cites (creation, citation, rearm, close with report).
- **Sweep** (`sweepDelegatedTasks`, at boot then every `CLAUDE_PEERS_DELEGATION_SWEEP_SEC`): an `armed` task past due becomes `overdue` with one `deck` alert to the delegator and one fixed reminder to the delegate per generation; the reminder carries no agent text, and a missing delegate receives none while the broker traces it. The decision window is `lead_silence_sec`. Two transitions settle a task, both through `settleTaskTx`: rearms exhausted or a window elapsed makes it `escalated`, and a participant token gone from `peers` makes it `orphaned`. Either one sends the same message to the group's operator inbox, a copy to the delegator if still registered, and sets `escalation_result` to `emitted`, `no_consumer` or `failed`. Every transition is a compare-and-swap UPDATE committed with its messages; pushes follow the commit.
- **Reminder at reception.** The broker projects `delegation_context` on every message it delivers to an agent (WS push, WS replay, `/poll-messages`, `/peek-messages`), recomputed at delivery and never stored: `task` (the task the message validly cites, with `recipient_side`) or `open_from_recipient_to_sender` (an uncited message from a delegate to its delegator: exact `total`, at most 5 tasks by due date). Participants are matched by token, never by name. A projection error is logged and the message is delivered without context. `renderDelegationNote` (`shared/inbound-framing.ts`) renders it on all four receive paths (WS push, fallback poll, `check_messages`, `wait_for_message`): the delegate gets the task id, label, due date, status and the close instruction (none once closed); the delegator gets the open list, the check instruction and a `check_messages(open_tasks_with=...)` pointer when the list is truncated. Neither note asks for a reply; a citation received by the delegator renders nothing.
- **Policy.** `max_rearms`, `lead_silence_sec`, `max_deadline_sec`: environment, then settings file, then default (`shared/config.ts`), bounded, read when the broker starts and exposed by `/health` as `delegation_policy`. An invalid value refuses new tasks only; messages, listing and closing keep working.
- **Untracked sends and ETAs after the fact (ADR 002, amendment H).** An untracked send is an ordinary `send_message` that expects a reply (`expects_reply` not `false`) with no `deadline_sec`, `task_id` or `task_action`, to a peer other than `operator` and `deck`. `server.ts` adds two internal fields to `/send-message`, built by the handler and never read from tool arguments: `untracked_reply_policy` (`lead` when the registered role is `team-lead` or `CLAUDE_PEERS_SUPERVISOR` is exactly `1`, otherwise `warn`) and `expects_reply` (boolean). The broker refuses an unknown policy and a non-boolean `expects_reply`; a client that sends no policy keeps its earlier contract. When the policy is `lead`, a reply is expected, the target is another local peer and tracking is available, the broker refuses the send unless the target has sent the caller a message since the caller's last message to it (ids, tokens and group compared in one transaction with the insertion); the refusal inserts and pushes nothing. An accepted ordinary local send returns `message_id`. When a policy was sent and the send cannot be tracked, the response carries `tracking_unavailable: "remote_peer" | "no_operator_inbox" | "self_target"` (either participant relayed, a group with no operator inbox, or a target equal to the sender). After an accepted untracked send, the tool appends one notice prefixed `[claude-peers:untracked-reply:v1]`: the repair call `send_message(message_id=<id>, deadline_sec=<seconds>)` when tracking is possible, otherwise the stable reason with no call to offer. `send_message(message_id, deadline_sec)` takes exactly those two arguments and calls `/delegations/attach` (routes above); before it, and before offering the repair, the MCP reads `/health` and requires `untracked_reply_version` >= 1 and `delegation_policy.available`, else it answers with an explicit refusal and arms nothing. The broker deposits one fixed `deck` notice to the delegate, "A deadline was attached to the sender's earlier request: task <uuid>."; the label, current due date and close instruction come only from the projected `delegation_context` note, which the Deck branch of `renderInbound` also renders, so an MCP that predates that branch sees the sentence and the task id alone. The warning switch is resolved when the MCP starts: `CLAUDE_PEERS_WARN_UNTRACKED_REPLY` (`0` or `1`, empty counts as unset), then the boolean `warn_untracked_reply` of the global settings file, then on. An invalid value keeps the warning on and logs a diagnostic in the MCP log. The switch only mutes the notice: it never changes `expects_reply`, the `lead` policy or the broker's refusal.

## Observability (PLAN-observabilite O1/O2)

Both core processes own a **rolling on-disk log** via `shared/logger.ts`
(5 MiB × 3 files, size rotation, sync appends): `broker.log` and `server.log`
under `<claude-peers config dir>/logs/` (override `CLAUDE_PEERS_LOG_DIR`).
This matters because the auto-spawned broker (`stdio` stdout ignored +
`unref()`) outlives its spawner's stderr — the file is its only durable trail.
Hardening invariants: `uncaughtException`/`unhandledRejection` log-then-exit(1)
in both processes; the four broker maintenance timers run through
`guardedInterval` (a SQLite error skips the iteration, never kills the
daemon); multi-statement sequences use `db.transaction`; handler 500s log the
stack broker-side. Conventions per layer: `.claude/skills/error-reporting/`.

## Deck announcements

The desktop Deck is a one-way (outbound-only) broker participant: it broadcasts but never reads inbound peer traffic (except the operator inbox drain).

- **Broker `POST /announce`** (`handleAnnounce`): body `{ group_id, group_secret_hash, text, exclude_peer_id?, to_peer_id? }`. TOFU-validates an existing non-default group's secret (401 on mismatch), then inserts one `delivered=0` message per active peer in the group (or the single `to_peer_id` target) from the reserved sender, WS-pushing each connected target (fire-and-forget, never marks delivered). `exclude_peer_id` skips a peer (used so a just-joined peer does not receive its own join announcement).
- **Reserved `deck` sender**: `DECK_INSTANCE_TOKEN='__deck__'` / `DECK_PEER_ID='deck'` (in `shared/types.ts`). `messages.from_token` has a NOT NULL FK to `peers`, so a permanently-`dormant` reserved peer row is seeded at boot. The row never surfaces in `list_peers`/`group-stats` and is exempt from the dormant TTL purge. `set_id` rejects the reserved names `deck`/`operator`/`system` (`RESERVED_PEER_IDS`).
- **Sentinel-shaped `instance_token` is never accepted as a client-declared identity** (card 37a2b8c7): a sentinel constant (`__deck__`/`__operator__`) is a PUBLIC value, not a credential, so every one of the NINE routes that trusts a client-supplied `instance_token` as identity proof (`/send-message`'s `from_token`, `/poll-messages`, `/peek-messages`, `/heartbeat`, `/set-summary`, `/disconnect`, `/unregister`, `/set-id`, `/list-peers`) refuses it by shape (`isSentinelInstanceToken`, `broker.ts`) before any DB lookup. Unguarded, `/unregister` in particular would let a caller destroy the sentinel's row and every undelivered operator-inbox message across all groups in one call; `/list-peers` would let it read another group's peer list the day `'default'` stops being secret-less (review pass 2 found this one by enumerating the request interfaces carrying `instance_token`, not by re-reading handlers -- the same discovery method any future audit of this list should use).
- **No-reply rendering** (`shared/inbound-framing.ts`, `isDeckSender`/`renderDeckAnnouncement`): any received message whose sender is the `deck` sentinel is rendered with a "do not acknowledge" framing in all four receive paths (WS push, fallback poll, `check_messages`, `wait_for_message`). Replies are also structurally impossible (the sentinel has no active target). The four paths share ONE enforcer, `renderInbound`, behind `formatInboundLine` for the two tool results -- by discipline, not by type: it is a plain function, so a caller can bypass it silently. What it closes structurally is divergence by sender CLASS, not by path. The note does not forbid messaging other peers: a *targeted* announce is how the operator hands one peer a task, and such a task routinely ends in a report to someone. What it forbids is the acknowledgement, and `send_message` toward the non-routable `deck` itself.
- **Peer-to-peer `expects_reply` waiver** (`shared/message-framing.ts`'s `composeOutboundMessage`, card 3d3c7d40): the `send_message` MCP tool takes an optional `expects_reply` boolean. Unlike the `deck`/`operator` framings above, this one is composed by the SENDER's `server.ts` at emission time, not by the recipient at render time -- the `messages` table stores only the already-framed text. The boolean also travels to `/send-message` as the internal `expects_reply` field, read by the broker for the untracked-send policy only (see "Delegated tasks") and never stored nor relayed. Strict boolean identity (`expectsReply !== false`) guards against a stringified `"false"` argument; omitting the field, or passing `true`, reproduces prior behaviour byte for byte. The appended note, `PEER_NO_REPLY_NOTE`, is a deliberately new wording (not a reuse of `DECK_NO_REPLY_NOTE` or `OPERATOR_ANSWER_NOTE`): it waives only the acknowledgement, not the recipient's freedom to message other peers, which `DECK_NO_REPLY_NOTE` wrongly forbade at the time this shipped -- card dd388182 has since removed that clause from the deck note too, so the three notes now agree on that property while staying three distinct constants for three distinct speech situations. It is never appended when the resolved target is the `operator` sentinel, since a reply is the whole point of that channel.
- **Peer inbound note** (`shared/inbound-framing.ts`'s `PEER_INBOUND_NOTE` / `renderPeerMessage`, spec_ec5cf671): an ordinary peer message is no longer returned byte-identical by `renderInbound`; it gains a fourth note, the only one silent on whether to reply. It governs the OTHER audience -- what the receiving agent tells the human: nothing about the exchange unless a decision is needed, it is blocked, or the outcome changes its plan or result. Replying stays settled by the MCP `instructions` block (reply, then resume) and by the emission-side `PEER_NO_REPLY_NOTE` (do not acknowledge), so a waived message arrives carrying both notes without contradiction (pinned by test). Same lot trimmed the `instructions` block and the roadmap tool descriptions to what changes a call (`tests/peer-mcp-surface-budget.test.ts` caps the per-turn surface); the singular `roadmap_list` filters left the schema only, the handler and the broker still take the union of both forms.
- **Operator inbox**: the reserved `__operator__`/`operator` sentinel receives the `notify_operator` and `ask_operator` deposits of a lead or supervisor (`send_message` to it is refused by `server.ts` before transport); the Deck drains `POST /operator-inbox` into its ✉ panel (the Deck journals drained batches to disk -- the drain is destructive broker-side). **It does not exist in the secret-less `'default'` group** (card 37a2b8c7 volet 1, `groupMayCarryOperatorInbox` in `broker.ts`): that group pins no secret by design, so any holder of the shared `BROKER_TOKEN` could drain it -- and the drain would MARK DELIVERED, hiding the messages from the real Deck. Authenticating it there is impossible without pinning a secret, which is exactly what makes the group a zero-config rendezvous, so BOTH ends are refused (the drain with 403, and the deposit) rather than one end secured. A Deck always pins a secret (`computeScope` returns `sha256(secret)`), so only bare-mode `claude-peers` without a group is affected -- where the inbox already had no consumer and messages sat undelivered forever.
- **Graph drafts**: an agent invited by the operator escalates a blocking question into the Deck's graph view. `graph_draft_prepare` runs a read-only pinned-haiku one-shot (`shared/graph-draft.ts`: CODE-CONSTANT system prompt, `--strict-mcp-config` + `--disallowedTools`, argv spawn) that compiles the question + strictly relevant context/`file:line` references; the agent reviews the draft and `graph_draft_send` posts it to the broker's `graph_drafts` table (scoped by `project_key`, roadmap-style durability: `POST /graph-draft/add|list|open`, listing is NON-destructive — only the operator's open flips `status`, opened drafts purge after `CLAUDE_PEERS_GRAPH_DRAFT_TTL_DAYS=30`, pending ones never). The Deck polls the pending list, glows its ✉ glyph, and opening a draft creates a graph doc with the pre-filled, unsubmitted prompt node — model choice and inference stay manual.

## Remote approvals (lots N0–N5)

A session blocks on a question; the broker parks it as an **approval** until
someone answers — the Deck, or (lots N3+) a notification channel on the
operator's phone. Durability follows the `graph_drafts` model: no FK to
`peers`, plain-text author snapshots, status flips, non-destructive listing.

**The broker is the sole arbiter.** `/approval/claim` is a conditional
`UPDATE ... WHERE status='pending'`, so exactly one caller wins and every
other gets **409**. That single line is what makes "answered in the Deck" and
"answered on the phone" mutually exclusive.

**Operator identity — a new axis.** `operator_id` names a PERSON, which
`host` cannot: two OS accounts on one machine share a hostname. A credential
is an **Ed25519 keypair**; the broker stores only the PUBLIC half and
`operator_id` is its digest, so the binding is self-certifying (presenting
another key for a known id would need a hash collision) and reading the broker
database lets nobody impersonate anyone. Proofs carry a nonce + timestamp and
are single-use — replays are refused, which closes backlog **B8** for this
endpoint family.

**Two credential classes, deliberately asymmetric.** The *operator key*
(Deck-only) has full scope and is alone in being able to `claim`. A *session
token*, minted per window and handed to spawned agents, may only `add` and
`wait` for its own session — never `claim`, never touch channels. That is what
makes it safe to project into a sandbox container: a compromised agent can
spam its own operator with notifications and nothing more.

**Operator trust policy (ADR 007).** Self-certification proves that a key
matches its `operator_id`, not that this key may act as the operator. Each
broker therefore reads a static policy, `operator-trust.json`, beside its
settings file (`operatorTrustFilePath`, `shared/config.ts`:
`%APPDATA%\claude-peers\` on Windows, `$XDG_CONFIG_HOME/claude-peers/` or
`~/.config/claude-peers/` elsewhere). It is read ONCE at startup
(`loadOperatorTrustSnapshot`, `broker.ts`): a change takes effect at the next
controlled restart, there is no watcher. `/health` publishes
`operator_trust_version` and `operator_trust_state`: `ready`, `unconfigured`
(no file) or `invalid` (unreadable or malformed, logged). `authenticateOperator`
(`shared/approval-scope.ts`) resolves an operator proof's key IN the policy
before checking signature and nonce: `503 operator-trust-unconfigured` /
`operator-trust-invalid`, `403 operator-not-trusted` for a key outside it,
`403 operator-key-mismatch` when the body carries another key, `401` for a bad
signature or a replayed nonce. Nothing is learned from a first call, and
`approval_operators` is only updated after that validation, never promoted into
the policy. A session token is honoured only while the operator who minted it
is still trusted.

Every operator route goes through that one function: the context transaction,
roadmap writes under a reserved author (`deck`, `operator`, lock force and
release included), approval claim and listing, channels, token mint and revoke,
and `POST /operator/check`, which answers only the caller's `operator_id` and
protocol version and is how a Deck learns that this broker accepts it. Derived
paths check the owner too: at startup the broker revokes the live session
tokens of operators outside the policy, a gateway or a pairing code belonging
to an untrusted owner is neither started nor redeemed, and an inbound gateway
answer settles nothing when the approval's owner is untrusted. The policy is
administered offline (`bun cli.ts operator-trust export|init|validate|fingerprints`);
provisioning per topology: `runbooks/operator-trust.md`.

Tables: `approval_operators`, `approval_session_tokens`, `approval_channels`,
`pending_approvals`. Routes: `POST /approval/{add,wait,claim,list,delivered,
token-mint,token-revoke}`. `/approval/wait` is a **long poll** parked in an
in-memory registry that a claim resolves. Env tunables:
`CLAUDE_PEERS_APPROVAL_NOTIF_TTL_HOURS` (24 — only the NOTIFICATION expires,
the session stays blocked and the Deck can still settle it),
`CLAUDE_PEERS_APPROVAL_TTL_DAYS` (30, settled rows; pending ones are never
purged), `CLAUDE_PEERS_APPROVAL_MAX_PENDING` (200, anti-flood bound).

**Two return paths (C-9).** `reply_route` on the approval says how the answer
gets back. `channel`: the broker delivers it as an ordinary claude-peers
message from the reserved `operator` sentinel (insert + WS push + poll
fallback, `resolveSenderMeta` already maps the sentinel), and `server.ts`
frames it with `renderOperatorAnswer` — a third framing family beside the deck
announcement, actionable but explicitly not to be acknowledged. A question
closed by `inbox_close` is pushed the same way, as a notice tagged
`[approval <id> closed]` (`shared/approval-notice.ts`), unless the closer is
the asker itself, whose own tool result is the delivery. The notice carries the
closer and its reason, which is another agent's text, so `renderInbound` frames
it `[Question closed -- not an operator answer]` (information, not an
instruction, not a refusal, ask again if it still matters) instead of the
operator-answer framing. `pty`: the Deck
types the answer into the tile. The split is not stylistic — a Claude Code
permission dialog is NOT closed by an incoming message (the UI loop is blocked
on a keypress, the message just queues), so modal prompts and CLIs without a
push channel keep the keystrokes. A `channel` route whose peer is not active
downgrades to `pty` at creation rather than accepting a route that can never
deliver. The routing token is resolved broker-side from a peer_id and never
crosses the wire.

Because the broker owns that delivery, a session the Deck does not own — a
plain `claude` in a terminal, or one on another machine sharing the broker —
can now be answered too.

**De-duplication.** A tile can only wait on one thing at a time, so a second
pending approval for the same `tile_ref` returns the first instead of creating
another: the hook's `agent_needs_input` and the Deck's attention detector both fire
on the same screen, and the operator's phone must ring once.

Agents reach it through the `ask_operator` MCP tool, which posts the question
and returns a ticket at once, never the answer. The outcome (the answer, or the
closed notice) arrives later as a channel message from `operator`; without a
WebSocket it rides the poll fallback and `check_messages`. No tool reads a
ticket.

**Information (`ask_operator` with `blocking: false`).** The same attested
channel question, stored with `pending_approvals.informational = 1` (signed
inside the body, so a relay cannot add or drop it). It keeps the channel route
because acknowledge, `inbox_close` and the run scoping all key on it;
`deliverApprovalAnswer` returns early on the flag, which is what keeps BOTH the
operator's acknowledgement and a lead's close from pushing anything to the
asker. `settleApproval` refuses every answer kind on it (`information-only`,
422): only the Deck's acknowledgement settles it. A phone shows it with no
button and no reply invitation, and refuses a reply typed there. `inbox_list` types it
`information`. Its pending rows are counted apart under
`CLAUDE_PEERS_APPROVAL_MAX_PENDING_INFO` (50), and excluded from the question
cap, so a burst of informations never refuses a real question with 429.

**Notification channels (N3–N5).** Three gateways implement one interface
(`notify/types.ts`: `post` / `settle` / `rejectLate`); `notify/registry.ts`
owns the two rules they share — fan-out **bounded to one `operator_id`**
(C-5), and rewriting every losing copy once one wins. An adapter never decides
whether an answer is valid: it calls `onAnswer` and renders the verdict (C-1).
Every transport leg is **outgoing** — Telegram long-polls `getUpdates`,
Discord holds a gateway socket, ntfy holds a streaming GET — so the broker
opens no port and publishes no address.

**A broker serves SEVERAL operators, and that shapes two things.**

*The gateway table is keyed by `(operator_id, kind)`.* Keyed by kind alone, the
second operator to enrol a channel replaced — and stopped — the first one's:
their notifications stopped, and on ntfy they arrived but their answers vanished,
because the reply topic came from somebody else's config. Availability only, never
confidentiality; but silent, which is worse.

*One gateway per TRANSPORT, shared when the transport is.* Two operators may
enrol the same bot token deliberately (one person, two OS accounts, one bot).
Telegram allows exactly one `getUpdates` consumer per token, so a gateway each
would make them fight forever. `broker.ts` therefore digests the sealed config
(`gatewayKey`) and registers one instance under both slots; stopping is
reference-counted, so disconnecting one operator never cuts the other. For ntfy
the digest covers the whole config, so two operators sharing an ntfy account
still get one subscription each — their topics differ.

**Authorisation is asked in the right direction.** An inbound answer resolves
the APPROVAL first, then asks "is this address paired *for that approval's
owner*" (`bindingFor(kind, address, operator_id)`). Resolving the address to
"its" operator and comparing was equivalent only while an address belonged to
one operator — which stops being true as soon as one person points two operator
identities at one chat account: `.get()` picked one row, so roughly half the
answers were refused as "already handled" in front of a perfectly valid request.
`isPairedAddress` survives as a cheap pre-filter for adapters dropping
strangers, and is documented as not being the gate. One ntfy-specific guard
comes with it: a pairing code is only redeemable on the topic it was issued for,
because there the address is a secret the broker minted — unlike a chat id,
which the provider supplies and any chat may legitimately present.

**ntfy, the channel of Parastatès — the Koryphaios companion app (N5).** Two topics, one direction each:
the broker publishes questions on `topic_notif` and subscribes to
`topic_replies`; the phone does the mirror image. Both are 24 random bytes,
minted by the broker at enrolment and **re-minted on every reconnect**, which
makes `Disconnect`/`Connect` the kill switch for a lost phone. The sealed
secret for this channel is a config object rather than a bot token
(`{server, topic_notif, topic_replies, token}`), and the server URL is vetted:
plain HTTP is accepted only towards a private address, so a question never
crosses the internet in the clear.

One behaviour differs from the other two and is visible in the design: **ntfy
cannot edit a delivered message.** `settle` therefore publishes a *closing*
message keyed on the approval id, at minimum priority, and the app cancels its
own notification on it — the equivalent of the rewrite Telegram and Discord
get. The wire format lives in `notify/ntfy-protocol.ts`, a dependency-free
module the Android app bundles as-is, so the two ends cannot drift; that is
also why `stripControl`/`truncate` sit in `shared/text.ts` rather than beside
`node:crypto`.

## Identity model

- `instance_token` (UUID v4, immutable) -- internal routing key. FK target for `messages`, key of the WebSocket pool, key of `peer_sessions`. Never exposed to Claude.
- `peer_id` (display, mutable via `set_id`) -- what `list_peers`, `whoami`, `send_message` speak. Unique per `(peer_id, group_id)`, all statuses included (renaming over a dormant peer's name is rejected with 409).
- A peer has NO portable identity: there is no per-peer key pair (Ed25519 is the OPERATOR credential of the approval tables only), and across brokers a relayed peer is addressed by `relay_ref`, the digest of its token, under the `replica_id` that relays it (see "Peer federation").
- The CLI has no peer identity, with one exception: a Kory launch's deposit capability proves "this launch" for `context-deposit` only (see "Context deposits").

The default `peer_id` is derived from `(host, cwd, group_id)` via `deriveDefaultId` with a `MAX_SUFFIX=1000` guardrail. Typical defaults look like `<host>-<dir>` (e.g. `dev-pc-my-project`, `dev-pc-my-project-2` on collision).

### What happens when there are two?

The broker may be a shared server serving several people, one person may run
several sessions across several PCs, and two OS accounts on one host are two
identities by construction -- so one human may hold two identities and one
identity may be reached at the same address twice. A `Map`, cache, table, lock
or `SELECT … LIMIT 1` keyed by too little fails SILENTLY. Authorise in the
direction that survives a second identity: resolve the OBJECT first, then "may
this caller act on THAT object", never "who does this caller belong to".
Shipped instances: a gateway table keyed by channel `kind` (second operator
replaced and stopped the first), an address→operator lookup whose `.get()`
picked one of two rows, `hostname()` used as identity.

### Deck-control : deux définitions de la tuile lead

Dans `desktop/src/main/deck-control.ts`, `callerForSession` résout le caller minté d'une tuile depuis `mintedCallerId`, puis `sessionMintedCallerId` ; ce rôle runtime est distinct du flag `lead`.
Pour un appelant team-lead, `deck_close_session` protège les tuiles portant `lead` ou `supervisor`, ainsi que sa propre tuile ; toute tuile verrouillée reste protégée.
Un autre team-lead minté au runtime sans ces flags reste donc fermable : le lead qui délègue une partie du travail à un second team-lead doit pouvoir fermer sa tuile, même si celui-ci gère sa propre équipe ; cette permission n'est pas conditionnée au fait d'avoir créé la cible.
`deck_close_all`, réservé au superviseur, utilise `isLeadTile` (`lead` OU `callerForSession` non nul) pour fermer les workers avant les leads, y compris ceux mintés au runtime ; les tuiles superviseur et verrouillées sont exclues, pas les leads runtime.
Dans `deck_run_directive`, la garde `clear_reload` d'un team-lead vers une AUTRE tuile applique le même prédicat élargi, écrit en ligne, et refuse aussi le superviseur : pas de repli permissif vers un worker ; la reprise de sa propre tuile est un cas distinct.

## Context deposits

A peer can leave a short summary of its working context in the broker before a
`/clear`, through `bun cli.ts context-deposit --input <file|->`. No MCP tool and
no read route exist: the buffer is meant to be pushed back to its author only.

- **Identity.** The Deck mints a 256-bit capability at every host Claude
  `startPty` and exports it as `CLAUDE_PEERS_DEPOSIT_CAPABILITY` (empty for a
  sandbox, a non-Claude launch or a utility PTY). The `server.ts` of that launch
  sends its sha256 in both `/register` bodies (boot and `switch_group`); the
  broker binds the hash, in RAM, to the `instance_token` it just returned. The
  CLI presents the raw capability and the broker hashes it. The name avoids
  every suffix `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` strips (`_TOKEN`, `_KEY`,
  `_SECRET`, ...).
- **Owner = (`instance_token`, epoch).** Every `/register` mints a new epoch
  for its token, so a relaunch, a reconnection or a resurrection drops the
  earlier deposits. An accepted resume by token (see "Resume flow") that
  presents the capability hash already bound keeps the epoch. Liveness is derived on every call (owner row active and
  local, epoch unchanged); nothing revokes it, so the sites that turn a peer
  dormant need no hook. `/disconnect` and `/unregister` free the RAM at once, a
  sweep on the `cleanStalePeers` cadence frees the rest. `peer_id` is never
  part of the key, so `set_id` detaches nothing.
- **Two peers behind one capability** (a nested `claude` or a teammate
  inheriting the tile's env) answer `409 contested` and nothing is stored,
  until one of them stops. A TOFU-exempt group never binds.
- **Bounds.** `CONTEXT_DEPOSIT_MAX_CHARS` code points per deposit, one named
  and tunable constant; quotas per owner, group and broker. Every bound
  refuses, never truncates or evicts; `--replace <deposit_id>` is the only way
  to remove one's own deposit. The body is bounded on `Content-Length` before
  any parse. Any invalid capability answers the same `401`.
- **Local by construction.** Deposits and bindings live in the broker's RAM
  only: never in SQLite, never federated or synced, never logged, gone at a
  broker restart (the next deposit then answers `401` until the session is
  relaunched).

## Resume flow

`session_key = sha256(host || \0 || cwd || \0 || group_id)`. On `/register`:
- body carries `resume_instance_token` -> looked up by the token, never by the session_key. Accepted when the row is local (neither relayed nor mirrored), in the same group and on the same host, `body.pid` equals the recorded pid, `pid_generation` matches (a row that stores one refuses a body without it), the pid is alive when the host is the broker's, and a bound row is proven by a signed body of its own run. The row is updated in place, `(peer_id, instance_token)` kept even when it is active, and the response carries `resumed: "token"`; the deposit epoch is kept when the bound capability hash is presented again. The session_key association moves to this token unless another token that holds the key has a live pid (or, on a host the broker cannot probe, an active row). Any refusal is logged with its reason, never the token, and the request goes on as below with `resumed: false`. `/health` announces `register_resume_version`.
- session_key exists, peer is dormant -> flips to active, returns the same `(peer_id, instance_token)`, unless the recorded pid is alive on the broker host and differs from `body.pid`: that row belongs to its live relay, so the newcomer takes the collision branch below. The same pid returning (a `switch_group` back to a group it left) resurrects its own row.
- session_key exists, peer is active but recorded `pid` is dead -> treat as dormant -> resurrect.
- session_key exists, peer is genuinely active (live pid) -> session_key collision: mint a fresh `(peer_id, instance_token)` with derived suffix; the original keeps the canonical session.
- session_key exists but the row was purged -> reuse the remembered `instance_token`, mint a fresh display id.
- Else -> fresh registration.

The heartbeat sweep (`sweepInactivePeers`) does not turn a local row dormant without heartbeat when it stores a `pid_generation`, its pid is alive on the broker host and the measured generation of that pid equals the stored one (so a reused pid keeps nothing), in `local` and `replica` modes. A row without generation, as `server.ts` registers, and `remote` mode keep the stale-heartbeat limit. One probe, `pidExists` in `shared/relay-liveness.ts`, serves every pid check of the broker: a pid that is not a positive integer is never alive, and `EPERM` counts as alive. A `/register` without `pid_generation` keeps the stored one for the same pid and clears it when the pid changes. The broker's timers (`guardedInterval`, `shared/guarded-interval.ts`) never overlap: a tick that finds the previous pass of the same timer still running is skipped with a log line.
