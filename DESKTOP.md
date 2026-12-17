# Desktop (Koryphaios) overview

Electron + React 19 + zustand, xterm terminals over node-pty. Sources in
`desktop/src/{main,preload,renderer,shared}`; `@shared` maps to `src/shared`
(types and pure logic shared across processes). Highlights:

- **Sessions**: PTY tiles wrapped in a login shell (`shell-command.ts`),
  workspaces (save/restore) and portable templates; per-session worktrees
  (`worktree-service.ts`); git checkpoints before spawning into a dirty tree.
  Per-session PTY-output detectors run on every tile: thinking (`thinking.ts`),
  usage-limit + auto-resume (`quota.ts`), "needs you" (`attention.ts`), and the
  dev-channels warning auto-ack (`startup-ack.ts` — issue #42486: the launch
  command's `--dangerously-load-development-channels` raises a full-screen
  warning before Claude's UI on EVERY spawn; the Deck acknowledges its OWN flag
  by typing one Enter on the dialog's default accept option, once per process
  run, re-armed on restart, journaled via the `startup-ack` event. The
  project-sourced MCP-server consent dialog is deliberately NOT auto-acked —
  that trust decision stays with the operator). **Every xterm the Deck hosts
  must wire `terminal-clipboard.ts`** (Ctrl+C copies a selection, right-click
  copies-or-pastes) and the `WebLinksAddon`: a terminal without them has NO
  copy path, and the failure is silent — the sandbox login terminal shipped
  that way, so the OAuth URL could not be moved to the host browser while the
  CLI's own "Copied!" (written to the CONTAINER's clipboard) said otherwise.
  A tile marked `bridge: 'clodex'` resolves its actual launch command at
  SPAWN time (`session-service.ts`'s `resolveBaseCommand`, rewritten by
  `withClodexWrapper` in `session-kind.ts`), never at create time — so it
  still follows a launch-config change made after the tile was created.
- **Session status (model badge + context ring)**: each non-sandbox Claude
  Code tile launches with one `--settings` path pointing at a content-addressed
  `deck-tile-<sha12>.json` (`statusline-settings.ts`). The file always sets
  `tui: "default"`, `env.CLAUDE_CODE_NO_FLICKER: "0"` and
  `env.CLAUDE_CODE_NATIVE_CURSOR: "1"`, and adds a
  `statusLine` which runs `desk-statusline.mjs` every 5 s when live status is
  enabled. The process environment of a host tile also forces both variables
  (a sandbox tile carries them through its inline `--settings` only).
  The hook writes the statusLine stdin
  fields (model, `context_window.used_percentage`, window size) to
  `~/.claude/peers/desk-status-<token>.json`, then chains the operator's
  statusLine from the GLOBAL `~/.claude/settings.json` only (hostile input #1).
  The 4 s peer poll decodes that file strictly (`session-status-file.ts`,
  `shared/session-status.ts`: no symlink, size cap, charset-restricted model
  strings, pct clamped) into `SessionRuntime.liveStatus`, rendered in the
  Sidebar row as a model badge and `ContextRing.tsx` (70/90 bands, dashed when
  unknown). A `/model` switch shows within ~5 s + one poll. The chained
  output is cached per tile (`desk-statusline-cache-<token>.json`, keyed on the
  payload minus `cost.total_*duration_ms`): the operator command re-runs only
  on a key change or when its own `refreshInterval` elapses (any completed
  run is cached whatever its exit code; a timed-out or unstartable command is
  backed off for 30 s); an output over 32 KiB is printed but not cached, so
  that command re-runs on every 5 s tick. Status/cache
  leftovers of unknown tiles older than 24 h are swept at start/restore (the
  peers dir is shared with other live Decks). Settings > General
  `liveStatusLine` (default on) controls only the `statusLine` member: turning
  it off retains the tile settings file and omits that member.
- **Sandbox mode (🏺 Docker rail view, SBX1–SBX5)**: per-project
  toggle that runs NEW sessions inside a persistent Docker/Podman container
  (`kory-sbx-<hash12>`, project bind-mounted at `/work`, `sleep infinity` +
  one `docker exec` per session via a launch script under `/kory-run` — no
  PowerShell→bash double quoting). Sandbox Claude launches receive their tile
  settings as inline JSON quoted for that POSIX script, never as a host path or
  mount. Deterministic per-project naming, shared
  `kory-claude-auth` volume on `~/.claude` (one CLI login for every project,
  done in a blocking first-run modal with an embedded auth terminal — agents
  cannot spawn until authenticated, `sandboxGate` in create-session.ts). That
  volume is app-wide, so the login, its probe and its wipe all run in a
  THROWAWAY `--rm` container mounting only `kory-claude-auth`: no project
  container is involved, only the (also app-wide) image that carries the CLI.
  The broker is bridged through `host.docker.internal`, supervisor exempt
  (host-side pilot). Containers are STOPPED on app close, never removed — lifecycle
  (start/stop/rebuild/remove) lives in the Docker rail view, guarded by
  `hasLiveSessions()` exactly like the toggle. Settings in app-state
  `sandbox.json` (operator-owned, never the repo). Design + jalons M2/M3:
  commits `32d2249` (M1) and `959c98f` (M2/M3); operator docs:
  `desktop/docs/sandbox.md`.
- **Context deposit capability**: every host Claude `startPty` mints a fresh
  `CLAUDE_PEERS_DEPOSIT_CAPABILITY` (`deposit-capability.ts`), held only in the
  spawn env, never in the workspace or a log. Sandbox, non-Claude and utility
  PTYs get `''`, and `pty-manager.ts` blanks a value inherited from the Deck's
  own environment. The broker side is in `ARCHITECTURE.md`, "Context deposits".
- **Remote approvals (opt-in, `mobileApprovals`)**: when a session blocks, the
  question is parked broker-side and can be answered from elsewhere; the Deck
  holds the ONLY credential able to settle one. Three producers, because the
  kinds of question differ: the embedded plugin's blocking `PermissionRequest`
  command hook (`desktop/hooks/approval-hook.ts`, timeout 2 147 400 s in
  `desktop/deck-plugin/hooks/hooks.json`), the `ask_operator` MCP tool (open
  questions: no hook covers `AskUserQuestion` or plan approval, and the
  answer comes back as a channel message, so free text reaches the agent with
  no keystrokes), and `attention.ts` as the fallback for non-Claude CLIs.
  Answering IN the Deck settles the approval, which invalidates the remote
  notification (and vice versa: the broker's conditional update makes them
  exclusive). The initial credential expires after 24 h. When the broker
  advertises `renew_only` and returns a valid future expiry, the Deck renews
  it every 6 h for another 24 h; a missing capability or an invalid expiry
  keeps the initial credential with no renewal timer.
  **Permissions are served by the hook, not by `tool.check`.** Documented as
  of 2026-10-07 (sources in ADR 005): `PermissionRequest` fires only when a
  native dialog is about to open, unlike `PreToolUse` which fires on every
  tool call, hence after the rules, the `PreToolUse` hooks and the auto-mode
  classifier, so the Courrier receives what the terminal would have asked.
  A `tool.check` mod answers BEFORE that classifier and would short-circuit
  it; it only emits telemetry
  (`desktop/hooks/kory-approvals.ts`). The hook does not read
  `KORY_APPROVAL_MODULE`: it serves as soon as an approval credential exists.
  Flow: `add` (row routed `hook`), then a `wait` loop (25 s per poll,
  monotonic deadline of 2 147 350 s derived from the runner timeout minus 20 s
  withdrawal grace and 30 s margin), `verdictOf`, then a single `allow` or
  `deny` JSON on stdout with a fixed deny message (never `answer_text`, never
  permission suggestions). The durable deadline uses no long `AbortSignal` or
  timer; only the short polls observe it. Only an `ok` answer for the expected
  id, routed `hook`, `answered`, with kind `allow` or `deny` settles the
  permission (`desktop/hooks/approval-verdict.ts`). Anything else, any failure
  or a spent deadline triggers a bounded `withdraw` and an exit 0 with no
  stdout: the native menu decides. A `wait` `HTTP 401` or `HTTP 403` does not
  retry: it withdraws once and exits with no verdict, whatever the withdraw
  returns. Outside this authentication-failure path, a `withdraw` refused
  with 409 is followed by one last bounded read, so an already accepted verdict
  is not lost. In the MAIN session the native menu stays up while the hook
  waits and the first answer, terminal or Courrier, wins (documented concurrency
  plus our PTY race probe). For background subagents the hook is awaited BEFORE
  the dialog is built, so there is no native menu during the wait, up to the
  runner timeout (https://github.com/anthropics/claude-code/issues/82150, open). This path types
  nothing: the Deck classifies its answer `settle`, not `apply`
  (`classifyVerdict`, `desktop/src/main/approval-service.ts`).
  A host Claude tile grants the hook a local, cooperative lease before it can
  add an approval. A tile end revokes it; after the hook observes that loss, it
  emits neither `allow` nor `deny` and attempts to withdraw an already-created
  local row with a two-second deadline. The lease is not a security boundary and cannot remove an
  interprocess race or a Bun or Bash process orphaned by a hard kill. A failed
  lease write starts the tile without a lease and falls back to the native menu.
  `AskUserQuestion` and `ExitPlanMode` are never served. Before any `add`, a
  guard sends the call back to the native menu, posting nothing to the
  Courrier, when `tool_input` holds a `Cc`, `Cf`, `Zl` or `Zp` character,
  recursively and keys included; `\n` and `\t` are allowed in values only.
  `tool_name` and `cwd` are checked with no exemption, and a non-string field
  counts as unsafe. The question carries the tool name, the JSON input, then
  the working directory, capped at 4000 code points with a visible cut marker,
  so it is not guaranteed whole (`shared/approval.ts`, `shared/text.ts`).
  Broker side, a `hook`-routed permission has no absolute deadline. The broker
  considers its producer gone only when no waiter is parked and `last_wait_at`
  is stale beyond `HOOK_WAIT_STALE_MS` = 45 s. `expired_notif` is notification
  expiry, not hook expiry, so a hook may still wait and the Deck may still
  settle that row. A ghost row can outlive a terminal answer (measured on card
  `b29a4ea4`, race probe): on No or Esc the hook process tree is killed in
  about 200 ms, so `hookProducerGone` retires the row about one minute later
  (parked waiter up to 25 s, then the stale period), swept on `/approval/list`
  and on claim; on Yes the hook is neither killed nor notified and keeps polling
  until a valid result, its deadline or credential expiry. On authentication
  expiry it stops without a verdict; stale liveness then retires the row (zero
  ghosts: card `56689093`, tile-close lease: card `6dbebca2`).
  Known Claude Code limits, documented as of 2026-10-07: `PermissionRequest`
  carries no `tool_use_id`; a `permissions.ask` rule opens the dialog, the
  hook answers it and its `allow` IS applied (command runs, no native menu;
  measured with a rule set through `--settings`), whereas a `deny` rule opens
  no dialog so the hook should not see it (DEDUCED, not measured); with `--bg` the
  hook served and its verdict was applied (measured twice, daemon started by
  the client; issue
  https://github.com/anthropics/claude-code/issues/88698 not reproduced, a
  daemon already running from another env is untested); agent-teams teammates never dispatch
  it (https://github.com/anthropics/claude-code/issues/82418, seen by
  cross-reference only). In a SANDBOX tile the hook path is unavailable: the
  approval credential (`CLAUDE_PEERS_APPROVAL_FILE`) reaches the container as
  a HOST path whose folder is not mounted (`ApprovalRuntime.env()`,
  `sandboxifyEnv`), so the hook finds no credential and exits without stdout.
  The native menu that follows is served by the screen-guard fallback: the
  attention detector sees the numbered chooser and, when remote approvals are
  enabled, the main listener raises a `question` row in the Courrier, answered
  through the resolved peer channel, or by keystrokes typed into the terminal
  when no peer is resolved.
  The `Notification` hook raises a non-blocking question with no `hook` route,
  so it is routed `pty`. Verdicts that must be typed go through
  `buildKeystrokes`, which is deliberately conservative (allow = a bare Enter
  on the highlighted option, deny = Escape rather than guessing a "no" index
  that could land on "yes, and don't ask again") and appends the submitting
  Enter itself, so a remote answer can never carry its own; it types only after
  the dialog check (`matchPermissionDialog`, `permissionDialogShown`; verdict
  poll in `desktop/src/main/index.ts`). Decision and limits:
  [ADR 005](docs/adr/005-module-answered-approvals.md).
  An `ask_operator` with `blocking: false` reaches the Courrier as an
  **Information** (`Approval.informational`): listed under the blocking
  questions, absent from the attention glow (`inboxAwaitsAction`), counted in the
  Courrier badge like an unread message, and offering only Acknowledge and
  Close (no Decline, no reply field). Acknowledging it tells the asking agent
  nothing.
  A quota episode (one or more live tiles `rateLimited`) adds one local Courrier
  event, "Quota expired - see the X peers", derived in the renderer store
  (`desktop/src/shared/quota-notice.ts`), never sent to the broker or a phone.
  It is listed after 30 s of continuous episode, X is recomputed, it leaves when
  X is 0, and its id carries the episode start so an acknowledgement hides that
  episode only.
  Three channels are enrolled from `Settings > Notifications`: Telegram and
  Discord take a bot token, the **Parastatès** row takes an ntfy relay
  address (the broker mints the topics) and answers with a QR that is a
  CREDENTIAL — it carries the topics and the access token, so it is shown
  under a danger-coloured warning and dropped on Done. `approvals:connect`
  stays in `REMOTE_BLOCKED_CHANNELS`: a paired phone must never enrol a
  channel, and now even less so.
  Enabling is `global AND NOT project-opt-out`: a project can restrict, never
  enable. Identity lives in the app-state dir, which is per OS user, so two
  Windows accounts on one machine are compartmentalised without a line of code
  deciding it. Hooks fail CLOSED: no credential, broker down, an unusable
  answer or a spent budget yields no decision at all (exit 0, no stdout),
  leaving the native dialog up.
- **Notification sound** (`main/notification-sound.ts`, wired in
  `main/index.ts`, played by `renderer/src/notification-sound-player.ts`): the
  Deck alone plays, from the main window's renderer; the Avatar plays nothing
  and only contributes its settings. Three sounds, by what awaits the operator:
  `permission` for an approval row of kind `permission`, `question` for any
  other open row (question, plan), `attention` for a tile's needs-you edge.
  Every open, non-informational row rings by its own kind, whatever its
  `tile_ref`; several rows in one tick play one sound, `permission` over
  `question` over `attention`. A row rings once and rings again only after it
  left the list and came back.
  Three cuts, any of which silences it: the `notifySound` setting
  (a checkbox in the Settings view, beside `notifyAttention`; on by default), the **Sound** box of the Avatar
  tray menu (`sound` in `avatar-appearance.json`, on when absent or invalid),
  and the Avatar Do Not Disturb (`dndUntil` in the same file, read when a sound
  is requested or about to play, so a DND started while a sound waits drops it).
  Rules that are not obvious:
  - The needs-you edge rings `attention` only if the tile has no open row once
    the wait is over: the decision re-polls the approvals every
    `ATTENTION_POLL_MS` for at most `ATTENTION_WAIT_MS`, first waiting for the
    fallback row still being created for that tile (`tileQuestionRaises`). A
    row that appears rings by its kind instead; a tile that stops waiting rings
    nothing. The pending-approvals tick shows its list to the sound decision
    (`observePending`) before it raises needs-you.
  - Two sounds are never closer than `MIN_SOUND_GAP_MS`: a sound requested
    inside the gap is deferred to its end, not dropped, and judged again then
    (a row resolved meanwhile plays nothing). A clock set back does not mute.
  - A sound is held, as one kind, until the renderer has sent
    `notify:sound-ready` (sent once the store subscribes to `notify:sound`).
    The main window's `did-start-loading` and `render-process-gone` mark it not
    ready again, so a reload or a crash holds the next sound until the new
    renderer signals.
  - A sound the renderer cannot play is reported through `window.api.reportError`.
  `notify:sound` goes main to the main window only, never broadcast.
  `notify:sound-ready` is tier 1 and in the remote-blocked floor
  (`desktop/src/shared/companion.ts`), so a paired phone can neither play nor
  flush a sound.
- **Operator identity and broker trust**: one Ed25519 identity per OS user,
  `operator.json` in the app-state dir (`operator-identity.ts`), shared by
  approval arming and roadmap signing. It is created once and published by an
  exclusive link, so two processes sharing one `userData` keep the same key; an
  existing file that does not decrypt or parse yields `identity-unreadable`,
  never a new key. Creating it authorises nothing: its public key must be
  listed in the broker's `operator-trust.json` (`bun cli.ts operator-trust
  export` prints it; broker side in `ARCHITECTURE.md`, "Operator trust policy").
  `ApprovalRuntime.arm()` runs `checkOperatorTrust` (`/health` protocol version
  and state, then a signed `POST /operator/check`) before minting any session
  token, and only `compatible` arms. The verdict reaches the renderer as
  `operator-trust:status` and `StatusBanner` shows `unconfigured`,
  `not-trusted` (with the key fingerprint), `incompatible`,
  `identity-unreadable`, `invalid` or `unreachable`, below broker-down,
  conflicts and refused pushes. A context clear (`/clear` with a deposit,
  `runClearReloadInTurn`) asks `ApprovalRuntime.checkTrustNow()` afresh, before
  reserving the deposit and before any keystroke: arm's verdict does not
  survive a broker respawned or adopted after an outage. Anything but
  `compatible` refuses the clear through `reportError`. A failed request
  publishes nothing, so a transient outage never pins the banner; the other
  states are published because they hold until the broker restarts. `clear` and
  `clear_reload` without a deposit stay outside this lock: they use no broker
  authority and put no deposit at stake.
- **Supervisor (Home rail)**: a Claude session piloting the app through a
  loopback deck-control endpoint + dependency-free MCP stdio bridge, injected
  only into the supervisor via a generated `--mcp-config`.
- **Operator notes (`kory-notes`)**: a third MCP family (`note_create`,
  `note_update`, `note_read`, `note_close`), mounted like `kory-operator` in the
  same generated `--mcp-config` of a lead or the supervisor, under its own mount
  ceiling (`KORY_NOTES_TOOLS`). The tools post to `POST /notes` on deck-control,
  which refuses an `author` caller and resolves the project key main-side from
  the cwd of the caller's own tile, never from the body. Notes live in the
  Deck's userData (`<userData>/config/notes/<digest>/<uuid>.json`, the digest
  being that of the project key), changed under a per-note lock with an integer
  revision check; a stale revision is refused with the current one and a closed
  note cannot change. A note may carry the 8-hex id of a roadmap card: a link
  only, nothing is written to the card. The operator reads them in ONE Notes
  window, opened by the rail button (`DeckApi.openNotes`, never offered to a
  paired phone): non-modal, parentless, its own sandboxed preload and an
  ephemeral partition, every IPC handler answering only that window's main
  frame. The window does not outlive the Deck: closing the main window closes
  it too. The window names a note by its id alone; main finds the project among
  the Deck's own and those of its live tiles, so no project key or path crosses
  from the renderer. The operator ticks a step and writes comments; the Copy
  buttons put on the clipboard a command or card id that main reads back from
  the stored note, never a text the window supplies. Note and comment text is
  data written by an agent or the operator, never executed. The rail button
  counts the open notes of the allowed projects and glows while one of them was
  created or updated by an agent and not yet selected: the note carries
  `unseenRev`, which main clears on a read into the focused Notes window, without
  moving `rev`, and the window marks those rows. The count is re-read on a local
  write, on window focus and when the set of live tile directories changes, so a
  write by another Deck on the same project shows at the next focus. Waking the
  author on an operator's reply, the phone view and images are later lots.
- **Team spawn (TS1–TS5)**: the supervisor composes and spawns
  whole agent teams. `deck_team_playbook` serves the hardcoded team-building
  skill (consent rule, roadmap/prompt decomposition, sizing, briefing/ack
  contracts) and `deck_team_agents` a 6-role embedded fallback catalog
  (`team-embedded.ts` — team-lead/developer/reviewer/explorer/debugger/
  test-engineer, code constants referenced BY ID, injected via
  `--append-system-prompt-file`, read-only roles hardened with
  `--disallowedTools`; an embedded team-lead takes the window crown only when
  none is live). `deck_spawn_session` gains `cli` (contract-frozen, only
  `claude` accepted until the multi-CLI lot), `embedded_agent` and
  `wait_for_peer` (default true: the call returns the peer_id);
  `deck_spawn_team` spawns a whole plan in one call with async acks — the
  Deck (script, not inference) watches `peer-resolved` and taps the
  supervisor with a targeted CODE-CONSTANT announce as each session connects
  or fails to (120 s timer, early-fail on exit). Spawns pass the operator
  trust-mode gate (`config.supervisorSpawnMode`, Settings > General):
  `hands-free` (default, consent rule enforced at system-prompt level),
  `team-review` (one native recap dialog per plan), `full-control` (one
  dialog per agent). The broadcast fired when a fresh session's peer_id
  resolves is separately gated by `config.joinAnnounceLevel` (Settings >
  General, card `8cb54a0f`): `off` (default, no announce), `lead` (only the
  active team-lead session(s) by `role`, falling back to the active
  supervisor(s), silent if neither exists), `all` (the historical
  broadcast-to-everyone). Resolved per this Deck window's own `service.list()`
  only, same locality as the spawn-ack tap above.
- **Locked harnesses (C8 rule)**: every agent prompt (supervisor, plan import,
  reviewer, dispatch, digest, help assistant, context wand, graph chat/merge/
  judge) is a CODE CONSTANT, never operator- or repo-configurable. One-shot
  helpers (help, digest, wand — `utility-inference.ts`) target any catalog
  model (`config.helpTarget` / `config.wandTarget`) and run read-only per
  CLI: `claude -p --strict-mcp-config --disallowedTools` (Read/Grep/Glob
  stay), `codex exec --sandbox read-only`, `gemini --approval-mode plan`,
  `agy -p` (Antigravity — context via a "read this file" instruction +
  `--add-dir`, `--print-timeout` bound, run under a PTY via `pty-run.ts`
  because agy misbehaves without a TTY); local endpoints are pure chat
  (no tools).
- **Graph chat (🕸 rail view)**: per-project chat graphs where every exchange
  is a node and the graph is the source of truth — each assistant node is ONE
  stateless headless invocation whose context is recompiled from its
  ancestors (`graph-engine.ts`, `shared/graph.ts`). DAG: branch anywhere,
  cross N nodes into a fresh prompt node; multi-parent nodes get a
  documentary three-way merge rendering (common trunk once + labeled
  divergent branch sections — never a fake linear history). Fan-out targets
  `claude -p` / `codex exec --sandbox read-only` / `gemini` / local HTTP
  endpoints, the compiled context traveling by FILE
  (`--append-system-prompt-file` or stdin — never the command line). Battle
  mode adds a 🏆 judge node arbitrating the anonymized answers. Persistence
  is desktop-local per project_key (`graph-store.ts`), encrypted at rest via
  the safeStorage-backed cipher (K8: envelope with a base64 payload; legacy
  clear files are re-encrypted on first list; clear-text fallback when the OS
  keychain is unavailable so the feature never breaks). Graph drafts: the
  main process polls the broker's pending `graph_drafts` (agent-escalated
  questions, see ARCHITECTURE.md) — they surface as action cards in the ✉
  inbox with a pulsing rail glyph (`is-glowing`), and "Open in graph" creates
  a doc with the pre-filled unsubmitted prompt node, flips the draft
  broker-side, and navigates the graph view onto it (`graphFocus` in the
  store). The inbox itself is persisted to `inbox-history.json`
  (`inbox-store.ts`), under this window's session dir (see "State scopes"
  below), because the broker drain is destructive.
- **Roadmap (🗺 rail view)**: kanban board over the broker's shared roadmap —
  one column per status (idea/planned/in_progress/done, + archived behind the
  toggle), MoSCoW priority as a colored chip + in-column sort, native HTML5
  drag & drop between columns (`RoadmapView.tsx`). Dropping on done asks for
  confirmation; a card locked by an agent (K2 work-lock: the broker locks an
  item whose status an agent set to in_progress) is greyed, non-draggable and
  carries a 🔒 `locked_by` badge. Clicking a card opens a foreground detail
  modal (`RoadmapItemModal.tsx`) rendering description/rationale/context
  through the injection-safe markdown tokenizer (`markdown.ts` — token tree,
  React escapes every text node; agent links are shown, never navigated).
  The ⏹ Stop button on a locked item routes a CODE-CONSTANT stop notice
  through the live supervisor when there is one (report back via the operator
  inbox) or broadcasts it to the group, then unlocks the item back to planned
  (`stopRoadmapItem`, `composeStopText`). An idle-lock watcher releases locks
  held by local tiles whose PTY printed nothing for 2 h; the broker's
  TTL/owner-gone sweep covers everything the Deck cannot observe. Right-click
  on a card opens a context menu (edit / queue-or-unqueue / process-now /
  delete-as-archive); "Process now" targets one live agent with a CODE-CONSTANT
  announce (`composeAssignText`, IPC `roadmap:assign`) or spawns a fresh one.
  **Named lots** are driven through IPC `roadmapLot:*` (`main/lot-gestures.ts`):
  each handler re-validates its renderer arguments, takes project, group, run
  and lead from main, and resolves `{ok:true, ...}` or `{ok:false, code}`, so
  no broker body or message crosses IPC. All but list and state are tier 3,
  refused to a paired companion. `roadmap:assign` stays open to a companion,
  but refuses it a card of a named lot (`lot_remote`).
  `roadmapLot:dispatch` sends a lot's head wave;
  a manual click during an automatic run waits for it and runs once after it
  when it ended with nothing sent. Each queue holds its own lot's cards
  (`laneItems`, `enqueueClosure`, `lotQueueSource`), and a directive card in a
  lot's head wave is refused as `lot_directive`.
  Below the board, the **Workflow lane** (`WorkflowLane.tsx`) draws the
  dispatch queue as a left-to-right chain of cards, GraphView-style (manual
  camera, SVG edges, no library): every position is DERIVED
  (`shared/workflow.ts`), wave-first: the column is the WAVE (cards sharing
  one `queue` value), and the members of a wave stack vertically in it.
  Nothing visual is persisted, so the lane always agrees with the kanban.
  Cards drag in from the board (HTML5 DnD) or reorder in place (insertion
  caret between columns); dropping a card clearly above/below another
  (grid-assisted dashed slot) makes it a PARALLEL SIBLING. Stacking declares
  that no order constraint exists between the two cards: with no dependency
  to share, the dragged card joins the target's WHOLE wave
  (`buildStackIntoQueue`, a pure merge that copies no dependency; it leaves
  its previous wave, other waves stay intact). The card's unmet unqueued
  dependencies are queued first, as solo waves dependency-first, right before
  the wave the card lands in: before the target's wave when it joins it, before
  its own solo wave otherwise (a directive card, or a target outside the
  queue). A directive card lands in its own solo wave, after its closure.
  When the target has
  dependencies, the dragged card, queued or not, adopts them (`siblingDeps`,
  sanitized + cycle-checked), the closure follows the adopted dependencies,
  and it joins the target's wave. Commits go through ONE atomic `roadmap:reorder`
  IPC → broker `/roadmap/reorder`. Dependency-RELATED cards can never be parallel: the
  stack slot is not offered between them (`dependsRelated` — the card slides
  sideways instead), and while a drag hovers an insertion that would
  wrong-side a link, the link and both cards' borders turn red live
  (`slotConflicts`). Dragging a card's port onto another card wires a
  `depends_on` link (cycle-checked); into the void, it opens the create form
  pre-wired (nothing exists until Save). Edges turn red when the queue order
  breaks a dependency — clicking one explains why and offers to drop the
  link; a warning badge flags dependencies neither scheduled nor done.
  Locked cards are frozen here too; zoom wheel/buttons + auto-fit down to a
  floor, then a thin proportional scrollbar takes over; an expand button
  blows the lane up into a fullscreen foreground modal (same component,
  `fullscreen` prop).
- **The Deck starts the loopback broker itself** (`main/broker-spawn.ts`,
  local and replica modes): at startup, before any poller, and again on a
  broker-health down-flip (throttled to once a minute), `ensureLoopbackBroker`
  probes `/health` and, when nothing answers, spawns `broker.ts` detached
  and waits up to 6 s for it -- so a Deck opened with no tile still reads the
  roadmap and a replica replicates and federates on its own. The script is
  located from GLOBAL configuration only: the `claude-peers` MCP entry of the
  user's `~/.claude.json` (the very server.ts every session launches, so the
  Deck runs the same version; its `command` is reused, `~/.bun/bin` is added
  to PATH for a GUI launch), else `broker.ts` next to the repository the Deck
  runs from; a project's `.mcp.json` is never read. Remote mode never spawns
  (a loopback process would not serve that URL). Every outcome is journaled;
  a missing script or a broker that never answers is reported through
  `reportError`, not swallowed.
- **Offline lots in the Deck** (`CLAUDE_PEERS_LOT_OFFLINE` on the brokers,
  activation in `runbooks/lot-offline-activation.md`; the Deck has no switch of
  its own and only reads what the broker answers):
  - *Gestures on a replica.* The lane asks `/roadmap/lot/list` for `writable`
    and gates on it the lot picker's create and rename, the card move, and the
    gestures of `lotGates`: order, start and send, resume, close of the
    execution, delete of the lot and removal of a send. A replica with offline
    lots answers `writable: true`, so the Deck composes the gestures there and the broker
    journals them for the principal; a replica without them answers `false`
    and the lane says "Read only" with the hint that lots are managed on the
    principal (a refused write reads the same, `lot_replica_read_only`).
  - *Roadmap calls.* `roadmapPost` and the atomic dispatch follow no redirect
    (a 3xx is a final error, `Location` never quoted) and read the answer as a
    bounded stream; a redirected sync read parks the poll, asked again at a
    slow cadence. A signed lot gesture carries the route and the `broker_id`
    it is for.
  - *Conflict dialog.* Each open lot conflict opens `LotConflictDialog`: the
    principal's current state of its lots, the common base, every branch, what
    the facts held of the executions tell (`effects`, or its omission said),
    and, read from a replica, the facts it wrote that the principal has not yet
    acknowledged ("Awaiting confirmation from the principal"), shown apart and
    never part of what is signed. The branches listed under "Changes made
    elsewhere" are numbered `#n` in their headings, and the Adopt and new-lot
    options of a branch carry the same `#n` (Keep has none). In the resolution
    panel, the lines naming the kind of change a mutation branch makes in each
    of its lots (name, colour, closure, cards added, cards removed, waves, new
    lot, cannot be compared with the base, no change from the base) appear once
    per branch, after its last option; a fact branch has none. Dates are shown
    in the configured locale (`lotWhen`; a text that is no date is shown as
    received) and every string that came from a broker or an agent is shown
    with its hidden characters revealed.
  - *Composer.* `LotResolutionPanel` offers keep, adopt one branch, or a new
    lot where a lot closed or purged on the principal calls for one; a choice
    the broker would refuse is disabled and the reasons are listed under it.
    "Show the result" composes in the main process from the principal's
    reading (including `card_places`: a card the principal holds in a lot that
    resolution may not take it from is refused at composition as
    `card_elsewhere`, a cited card whose placement is unknown as `card_unknown`)
    and keeps the preview under a handle; "Sign this resolution" sends the
    handle alone and main reads and composes again, refusing if the reading
    moved. In a window reached from a paired phone the panel offers "Propose to
    the Deck" instead of composing. A send with no
    answer locks the choice and is resent unchanged with a fresh proof. The
    two channels are tier 3 and remote-blocked. A replica answers `pending`:
    the decision is relayed, nothing is applied there.
  - *Phone proposals.* A paired phone lists the lot conflicts and may deposit a
    proposal (keep, adopt, new lot, with the branch named by its identity and
    the reading it was made on) on a closed grammar with no free text. The Deck
    keeps it in memory for the run and nothing in it is signable; the dialog
    shows "Proposal received" and "Take up" fills in the choice only on an
    explicit click. The operator composes and signs on the Deck.
  - *Branch confirmation.* A lot started on two brokers holds every send until
    the operator confirms the branch. The confirmation dialog lists each
    foreign execution as declared by its origin broker (execution, origin and,
    when the start fact carries it, the declared start date, in the configured
    locale) and the Deck confirms with the digest of the list the operator
    read; a list the broker cut (more foreign executions than it listed) shows
    the chip but no confirm button. While a lot is suspended by unconfirmed
    branches, the automatic wave advance and a send hold. A lot quarantined
    for one execution under two origins takes no send, start, resume or
    confirmation, shows a quarantine chip and a warning banner (dismissable
    until the list moves); close of the execution and send removal stay.
  - *Finished elsewhere.* Cards the upstream holds done or archived while the
    lot runs here are badged on their lane node, or listed under the sends band
    when neither the lane nor an open send shows them.
  - *Not shared yet.* In the lane head of each named lot (and the default
    queue), badges count the mutations awaiting the principal's confirmation,
    those never sent again, those unreadable, "unknown" when the broker's list
    was cut; nothing shows at zero, and never an "all shared". The Deck names
    the project once a previous poll saw a replica. The local side of a
    conflict is named by this machine's host name (fallback "this machine"),
    cleaned of hidden characters and cut.
  - *Phone.* The phone shows, read-only, a row per lot that has branches to
    confirm in the Deck, cards finished elsewhere or an unreadable state
    (`LotMobileNotices`); it never confirms, resumes, closes or moves.
- **Replica mode in the Deck (offline replica)**: when the local broker
  replicates a distant one, the Deck reads the replication state off its OWN
  broker and never addresses the upstream — pushing, pulling and relaying
  locks are the local broker's job, so a network cut is invisible to the
  tiles. `/roadmap/sync/status` is read on every `INBOX_POLL_MS` tick in every
  mode; only a broker that positively answers `replica` also gets its card
  conflicts read for the current project, and any broker whose status carries
  `lot_conflicts` or `lot_offline` gets its lot conflict list read too. A
  conflict read that fails keeps nothing from the status: the last read of the
  project is broadcast as stale. The replica's lot status is cut to the current
  project before it leaves the main process. Outside a replica a failed status
  read goes to the log file, not the journal. Blocked or unreadable lot facts
  raise a dismissable amber banner, below conflicts and refused pushes, and a
  dot on the inbox rail entry. The
  `roadmap:sync` broadcast fires on a signature change only (health fields +
  each conflict's upstream `content_rev`, so an edit landing on an already
  conflicted card is not mistaken for "nothing moved", + the lot status and
  each lot conflict's revision). Lot conflicts count beside card conflicts on
  the badge and the banner, one per conflict; a read that may miss some marks
  the count, and with none known raises an error banner. A broker with no
  `/roadmap/sync/status` route at all is a VERSION gap, not an outage: the
  404 parks the poll on a terminal internal `legacy` mode (never a protocol
  mode, never broadcast) and pushes one inert `{ mode: 'local' }` state, and
  only a broker-health up-flip re-arms the probe (`roadmap-sync-poll.ts`). Renderer side: a
  numeric badge on the Roadmap rail entry (this project's conflicts, never
  the broker's cross-project counter); ONE status banner over four
  overlapping states, arbitrated by the pure `bannerKind`
  (`shared/status-banner.ts`) since the bar is a fixed overlay — local broker
  down (red) > conflicts awaiting arbitration (amber, and the only banner
  carrying an action, "open the Roadmap": they appear exactly when the
  offline banner disappears) > pushes the upstream REFUSED, `last_error` as
  the detail (amber) > upstream unreachable (neutral info tone: the local
  broker is up, work continues, only the sharing is paused); a red ring + a
  clickable badge on a conflicted
  card, an amber ring on a contested lock, the lock glyph with a "remote
  lock" title for one held upstream, and `RoadmapConflictDialog` listing ONLY
  the content fields that differ (lifecycle `status`/`deleted_at` first) with
  the three arbitrations `remote` / `local` / `merge_reopen`. The choice is
  re-validated main-side against `ROADMAP_SYNC_RESOLUTIONS` before it reaches
  the broker, and every broker response goes through the pick-list sanitizers
  of `roadmap-service.ts` whose defaults are inert: an unreadable status reads
  as a non-replica broker, an unknown `sync_state` as `clean`, an unknown
  `lock_scope` as null. The opt-in itself is reachable from **Settings >
  Broker**: a read-only report of the resolved mode (the three shapes
  explained side by side), the broker URL, whether a bearer token is
  configured (yes/no — the value never crosses the IPC boundary) and which
  `CLAUDE_PEERS_*` variable is deciding instead of the file, plus the
  `offline_replica` checkbox. No token is a WARNING, never a disable (the
  operator can add one right after ticking): the upstream's replication routes
  answer 403 without one, and that surfaces as "upstream unreachable", a
  symptom saying nothing about its cause. A read that fails renders an explicit
  error with a re-read button — a category rendering nothing reads as a broken
  app, and the main-side `reportError` is invisible to the operator. The panel
  is `BrokerSettings.tsx`, mounted only while the category is open (so the file
  is re-read on every visit) and driven by the pure `brokerPanelState`
  (`shared/broker-panel.ts`) over four states: a COMPANION client gets a
  host-only message and issues no read at all — `peersConfig:get` is a tier-0
  read that the EXPLICIT remote-block floor refuses anyway, since the broker
  topology of the host (URL, token presence, which `CLAUDE_PEERS_*` variable
  forces it) is host configuration a paired phone has no use for, and the
  refusal would otherwise land in the error state as an alarm about a file that
  is none of that device's business. The same helper gates the read, so the
  guard on the call and the guard on the rendering cannot disagree. Blocking
  the invoke is only two thirds: `peersConfig:summary` is PUSHED unasked after a
  host write, so it sits on a second floor, `REMOTE_BLOCKED_EVENTS`, consulted
  with the light-mode rule by the pure `shouldForwardEvent`; and `roadmap:sync`
  is an ordinary forwarded event no floor refuses, so the Deck's
  `RoadmapSyncStatus` simply does not declare `upstream_url` — the sanitizer
  never maps it and the offline banner carries no `title`. The guarantee is
  therefore **no companion-reachable payload carries a broker URL or the token
  presence**, and the host operator reads both in Settings > Broker, which is
  host-only. That panel also reports `serve_replicas` (file key, or
  `CLAUDE_PEERS_SERVE_REPLICAS`, same flag vocabulary, env over file) read-only:
  an upstream that answers 403 surfaces as "upstream unreachable", and this line
  is where the real cause becomes visible. That
  checkbox writes the claude-peers CORE
  config (`peers-config-store.ts`: read-modify-write preserving every other
  key, atomic, 0600, and a file it could not parse is never overwritten) —
  the same file `server.ts`, `cli.ts` and every non-Kory session read, so the
  channel is tier 3 / remote-blocked and the help text says plainly that the
  change only reaches sessions and brokers started afterwards. Two Kory windows
  writing it at once is closed by `withFileLock` (`file-lock.ts`, shared with
  `avatar-settings.ts`): SQLite's write lock on a sibling
  `config.json.lock.sqlite`, taken by `BEGIN IMMEDIATE` around the whole
  read-modify-write. The OS drops that lock when its holder dies, so there is
  no stale lock to take over and nothing ever deletes another writer's lock --
  which a pathname-based takeover could not guarantee (two writers judging the
  same dead lock, the second deleting the first one's fresh lock). A
  DECK-SIDE convention, not a property of the file format: `cli.ts` and
  `shared/config.ts` never write this file, and any future core writer would
  need to take the same lock. The wait is bounded by `busy_timeout` (1 s),
  then an explicit refusal ("another process is writing …; retry in a few
  seconds" -- it reaches the operator verbatim, since `guarded()` toasts the
  IPC error raw). A lock file that is not a SQLite database is never deleted
  automatically: the refusal names it for the operator to delete. A nested
  lock of the same file in one process throws at once instead of waiting on
  itself. `node:sqlite` in Electron, `bun:sqlite` under the bun test runner;

  `writeFileAtomic` names its temp file `<file>.<pid>.<random>.tmp` so a lost
  race cannot publish another process's buffer. A queue position lost to the
  upstream order (`queue_replaced`, cumulative and part of the broadcast
  signature) is toasted as the DELTA between two polls — the first observation
  only sets the baseline, so a Deck restart never replays the lifetime count.
  The toast throttle DROPS a repeat rather than queueing it, so deltas are
  accumulated (`pendingQueueReplaced`) and the pending count is cleared only
  once `showToast` reports it actually displayed: no loss goes unannounced.
- **Files & Git rail views (GX1–GX9)**: two READ-ONLY rail
  views. 📁 Files: lazy explorer + plain-text viewer (line-number gutter, no
  highlighting in v1 — shiki/highlight.js noted for v2) over roots the main
  process re-validates on EVERY call (project dir, worktrees, live session
  cwds; `explorer-service.ts` — realpath containment incl. symlinks, 512 Ko
  cap, binary sniff). ± Git: SCM-style diff browser per worktree/session dir
  (`collectDiff` + per-file `collectFileDiff`, repo-relative path enforced),
  DiffPanel's colorizer reused, one-shot reviewer button. Viewer selection
  flows to the help assistant (`HelpSelection` → `code_selection` in the
  system snapshot, `helpSeed` in the store) or prefills a roadmap draft
  (`roadmapSeed`, wand-style: saving stays manual). NO stage/commit/branch
  action, even delegated — operator decision; both views are desktop-only on
  mobile (`mobile-views.ts`).
- **Browser REC -- screen recording (🌐 toolbar)**: the
  embedded browser's REC button records a demo-ready video (MP4 when the
  runtime muxes it, else WebM; saved under app-state `recordings/`) of the
  browser pane (canvas crop, `shared/recording.ts`) or the whole window —
  `getDisplayMedia` is answered main-side with the Deck's OWN window only
  (`setDisplayMediaRequestHandler`, no OS picker). A scripted demo is driven
  by the embedded `demo` agent tile a lead spawns (`demo-driver.ts` mints one
  loopback endpoint + token per TILE, `demo-control.ts`, never the
  supervisor's deck-control token) with five `demo_*` tools
  (read/navigate/click/type/wait — real `sendInputEvent` clicks/keystrokes,
  `browser-drive.ts`; agent strings enter page scripts JSON-encoded only,
  `browser-drive-scripts.ts`); the operator records the pane with REC.
  Docs: `desktop/docs/browser-design.md`.
- **Unified model picker** (`ModelPicker.tsx`, `shared/models.ts`,
  `model-registry.ts`): provider accordion + star-pinned favorites, shared by
  the graph fan-out and the agents' create menu. Frontier providers
  (Anthropic/OpenAI/Gemini/Antigravity — bins `claude`/`codex`/`gemini`/`agy`)
  appear only when their CLI is detected
  (login-shell probe, cached); their model lists are curated in code
  (`FRONTIER_CATALOG` is the one constant to bump). Local OpenAI-compatible
  endpoints (Ollama, LiteLLM…) are configured in Settings > Models and
  discovered dynamically (`/v1/models`, `/api/tags` fallback); their API keys
  are encrypted at rest via safeStorage (`provider-secrets.ts` — the renderer
  only ever sees a `hasKey` marker). A third kind, `bridge`, covers
  [clodex](https://github.com/bman654/clodex): OpenAI models reached THROUGH
  the `claude` CLI by its `clodex-claude` wrapper (`main/clodex-bridge.ts`
  probes the wrapper, its proxy and its patch freshness against the installed
  `claude`). Its "OpenAI · clodex" section appears in the create menu next to
  Anthropic, hidden while the wrapper is absent and greyed while installed but
  idle; headless inference points (help, wand, graph judge) always spawn the
  plain CLI, so they exclude bridge sections from their picker
  (`excludeKinds={['bridge']}`) and clamp any stored target main-side
  (`sanitizeUtilityTarget`).
- **Usage limits (amphora rail button)**: the amphora's liquid level IS the
  mean remaining session (5 h) quota of the providers this run draws down —
  live tiles + inference targets marked via `markProviderUsed`, math in
  `shared/usage.ts`, 5-min renderer poll — and the glyph's tone shifts green /
  amber (≤30 % left) / red (≤10 %). Clicking opens a foreground modal
  (`UsageLimitsModal.tsx`, IPC `usage:read`, `main/usage-service.ts`) stacking
  the subscription quota gauges of the DETECTED frontier CLIs — Claude Code
  (`api.anthropic.com/api/oauth/usage` with the token from
  `~/.claude/.credentials.json`; UA `claude-code/<version>` mandatory), Codex
  (`codex app-server` JSON-RPC `account/rateLimits/read`, fallback: the
  rate_limits snapshot persisted in the newest `~/.codex/sessions` rollout,
  flagged stale) and Antigravity (`cloudcode-pa` `retrieveUserQuotaSummary`
  pools gemini/3p × 5h/weekly, OAuth blob read from the OS keyring, in-memory
  refresh). Gemini CLI is intentionally NOT a provider (individual accounts
  cut 2026-06-18, migrated to Antigravity). All three mechanisms are
  reverse-engineered (operator-approved risk): every failure degrades to a
  per-provider status, never a throw; tokens never cross the IPC boundary
  (reports carry percentages only); snapshot cached 3 min main-side because
  the Anthropic endpoint rate-limits aggressive polling.
- **State scopes**: `userData` is shared by every Kory window on the machine
  (no single-instance lock, by design), so before writing a file under
  `userData/config` ask one question: *must two Kory windows see the same
  value?* Three answers, three scopes -- **SESSION** (what THIS window lived
  through: keyed by `group_id`, written under `sessions/<groupId>/` through
  `sessionStateDir()` in `session-state.ts`, removed at exit for every scope
  kind and swept at startup when older than `KORY_SESSION_STATE_TTL_DAYS`,
  default 7 -- never "every group I do not know", a second live window owns
  one), **PROJECT** (belongs to the repo whatever the window: keyed by
  `project_key` like `approvals.json`, `graph-store.ts`, `review-pending.json`),
  **MACHINE** (the operator and the workstation: `config.json`,
  `operator.json`). A session-scoped file whose key is absent is not "global
  by default", it is a leak: the inbox journal used to be one. Every file name
  written under the state dir is classified with a reason in
  `tests/desktop-state-scope.test.ts`, which also requires session files to
  be reached through the per-group dir; a new store fails that test until it
  is classified. Keying is not locking: two windows on the SAME repo writing
  one project file still last-writer-win (`config.json` alone holds the
  inter-process lock).
- **Security gates**: any value that comes from a CLONED REPO (project
  `.claude/koryphaios/config.json` or the older `.claude/claude-peers/config.json`,
  project-local `templates/*.json` under either folder) and
  reaches a shell / spawn is an RCE vector, so it is either GLOBAL-config-only
  or approval-gated. Reuse `launch-approval.ts` (sha256 per project_key,
  one-time operator dialog) — never invent a new trust store, and never put the
  trust decision in the repo. Currently gated: project `launchCommand`, project
  `worktreeInit`, and a repo-local template's shell-bearing `command`/`args`
  (`resolveTemplateInputs` in `index.ts`) — a session/workspace's `bridge`
  marker is shell-bearing the same way (it swaps the launch binary at spawn)
  and folds into the same approval hash (`sessionsHaveShellFields`); the
  wrapper is a host binary, so sandbox mode ignores a tile's `bridge` marker
  outright, tracing the drop rather than launching it unbridged. GLOBAL-only
  (never read from a repo):
  resume-digest sources. Separately, `agent`/`model` interpolated into the
  login-shell command line are allow-listed (`sanitizeFlagValue`) and
  double-quoted, and a claude tile's free `args` go through the closed grammar
  of `session-argv.ts` (`parseArgvText`, then `renderArgvForShell` token by
  token; a non-claude base keeps them as shell text). Add new interpolated
  fields the same way, never raw. `config:set` refuses a `projectDir` override (it would
  repoint every project-scoped resolver past the boot gate).
- **Companion LAN access (MB1–MB6)**: the 📱 button starts an
  HTTPS+WebSocket server (`main/companion-server.ts`) that serves the built
  renderer bundle to a phone on the LAN and bridges the DeckApi protocol
  (`shared/companion.ts` manifest → `main/api-registry.ts` handler table →
  `renderer/src/remote-api.ts` shim). Web-remoting, NOT pixel streaming: the
  phone runs the same renderer, flipped to a mobile layout (`.is-mobile`, only
  ever for a remote coarse-pointer client — the desktop window is untouched).
  Ephemeral session model: a phone is its device key (mTLS). The listener asks
  every client for a certificate (`main/companion-tls.ts`); the key is read from
  the TLS socket only (`identityFromSocket`), the one producer of a
  `CompanionTransportIdentity`. A one-shot QR token (`CompanionInfo.qr`, QR v2,
  with an optional display-only `label: {project, host}` built by
  `companionQrLabel`, any other label refusing the code)
  only creates a CANDIDATE key over `POST /companion/v2/propose`; the operator
  confirms that exact key at the Deck (`companion:candidates|confirm|reject`,
  tier 3 and on the explicit remote-blocked floor, `main/companion-ipc.ts`,
  failed attempts bounded per arming), then the key's credential is read with
  `POST /companion/v2/status`. Closing the app revokes. `CompanionPairingAuth` (`shared/companion-pairing.ts`) is the single
  state: the operator's device list and revoke (`companion:devices`/`revoke`/
  `revoke-all`) read its admissions. A client without an admitted key gets an
  explanatory page and nothing else; `isCurrentlyAdmitted` runs on every GET and
  upgrade, `isSessionLive` on every frame sent or received after the hello.
  Revocation blocks the next message; it does not undo an effect already inside
  `invokeRemote`, so a verdict already dispatched is applied.
  An admitted companion holds the operator's authority over verdicts: the
  `approvals:*` channels of `VERDICT_CHANNELS` are off the remote-blocked floor,
  and what stands for the operator is the confirmed device key, its credential
  and a live admission. `dispatch` journals each remote verdict
  (`requested`, then `settled`, `not settled` or `failed`) with the channel, the
  approval id, the admission id and the address, never the answer. On a failure
  the phone receives the fixed code `verdict-failed` and the detail stays in the
  log file, since a paired phone reads the journal.
  A viewer attaches after most of a tile's output was produced, so the Deck
  keeps it per tile (`main/pty-replay-ring.ts`): whole output events with the
  terminal geometry of each, bounded in bytes and in line feeds (the
  `PTY_REPLAY_*` constants), emptied by a restart, by erase-scrollback and by a
  full reset, kept after a crash and dropped with the tile. All records share a
  byte budget, a crashed tile's record giving way first. Only tiles are
  recorded, never a utility terminal. Each live `pty:data` of a tile carries a
  `seq`; `pty:replay(id, afterSeq, skip)` (tier 0) returns what follows it in
  pages, an output larger than a page being cut between two of them. The host
  answers `replay-busy` while the client has a replay pending or its socket is
  over the backpressure cap, and the viewer asks again a bounded number of
  times. The viewer (`renderer/src/pty-replay-feed.ts`) follows
  only a tile it shows, writes each segment at its recorded geometry (raw bytes
  at another width garble), queues live output meanwhile,
  holds back the terminal's answers to replayed queries, and asks again on a
  gap, on the return from light mode and after a reconnection. The Deck window
  never replays.
  A PTY has the size of the Deck window and a viewer never changes it:
  `pty:resize` is on the explicit remote-blocked floor, and a viewer's
  `TerminalTile` keeps the replayed geometry, only lowering its font
  (`shrinkToGrid`, down to `REMOTE_MIN_FONT_SIZE`) until the host holds every
  column and every row; below that size the host scrolls. The geometry follows
  the Deck window live: `PtyReplayRing.stamp` sets `cols`/`rows` on each
  recorded `PtyDataEvent`, and the replay feed resizes the xterm when they
  change, then lays it out again. The docked terminal of `BrowserView` only
  stops resizing the PTY in a viewer: it has no replay feed and does not follow
  the geometry.
  A utility terminal (the sandbox sign-in) stays on the Deck: `CompanionServer`
  asks `SessionService.isUtilityPty(id)`, a set fed by `spawnUtility` and
  cleared after the terminal's exit event, before it forwards a `pty:data` or a
  `pty:exit` and before it dispatches a `pty:input`, and treats an id that is
  not a string as one.
  `companion:changed` and `companion:device-connected` are
  host-only events. When adding a DeckApi method, touch ALL of: the `DeckApi` type
  (`shared/types.ts`), `COMPANION_MANIFEST` (a `satisfies` clause makes a miss a
  compile error), `CHANNEL_TIERS` (every invoke/send channel needs a tier), the
  `preload/index.ts` bridge — and add it to `REMOTE_BLOCKED_CHANNELS` if it is
  host-only or trust-changing (a paired phone must never call it). State events
  reaching the phone must go through
  `broadcast()` (not `mainWindow.webContents.send`); window-only events
  (menu:*, design:pick, session:focus, inbox:open) stay on the window.
  `CompanionInfo.certFingerprint` (SHA-256 of the served certificate) rides in
  the QR beside the endpoint origin so the Android shell can PIN this host.
- **Companion v2 wire contract** (normative; the reference for the Deck and
  native client). Access requires an admitted device key over mTLS; there is
  no token-only or ordinary-browser fallback.
  - **Endpoint descriptor:** the producer emits one LAN endpoint followed by
    an optional VPN endpoint, at most 2. Parsers accept 1 through 4 endpoints
    in descriptor order. Each is `{origin, serverCertFingerprint}`: a normalized
    HTTPS origin with a private IP literal and the SHA-256 pin of its server
    certificate. Duplicate origins or any invalid endpoint refuse the whole
    descriptor. The ordered list, origins, ports and pins are immutable within
    an `armEpoch`; another list requires a new arming and QR. Origins identify
    transports, never separate Decks or admissions.
  - **Local selection:** the operator chooses LAN and optional VPN interfaces
    for this start, without persisting the choice. A VPN need not be Tailscale.
    Main must re-enumerate and validate each selected interface/address at
    Start: present, private, non-internal IPv4, distinct and explicitly bound.
    A stale or invalid choice fails visibly, without substituting an interface
    or binding a wildcard. Selection and Start are local-only operations.
  - **Listener ownership:** one `CompanionServer` owns all listeners, one
    `deckId`, one `armEpoch` and one admission machine. Each listener obtains an
    ephemeral port. All serve the same certificate, whose SAN contains every
    selected IP; its cache identity includes the normalized address set, not
    its order or ports. Bind all selected listeners before arming or publishing
    the QR. If any bind fails, close every partially created listener and
    associated resource; leave no arming or partial QR. Serialize lifecycle
    changes so an abandoned start or rebind cannot reopen a stopped server.
  - **Interface changes:** disappearance closes only that endpoint's listener
    and sockets, retaining the descriptor and admissions. Return of its exact
    address permits rebinding only the same port, with the same certificate
    and epoch. If that port cannot be rebound, report the endpoint unavailable;
    do not allocate another silently. A new address or added interface requires
    an explicit Start and new QR. Never regenerate the certificate or expand
    the descriptor during an epoch. Stop cancels pending rebinds, closes all
    resources and disarms once, even when every endpoint is unavailable.
  - **Native Open:** enrolment uses the first, LAN endpoint and saves the full
    confirmed descriptor. Open receives only `deckId`, `armEpoch` and an
    optional validated navigation target from the shell; it reads origins,
    pins and the credential exclusively from the native admission store. Try
    endpoints sequentially in descriptor order, with a bounded deadline per
    attempt and a fresh WebView and `ViewerGate` for each. Keep JavaScript and
    DOM storage disabled until that endpoint's pin is verified. Only then seed
    the credential into that exact HTTPS origin, including its port; never use
    wildcard or multi-origin seed rules, or pass the credential to shell JS.
    Before another attempt, destroy the old view and cancel or invalidate all
    its callbacks and timers. Only a qualified main-document transport failure
    before seeding permits fallback. A recoverable self-signed certificate
    warning may proceed only after its pin matches. A failed TLS handshake,
    wrong pin, invalid device identity, admission refusal or unpinned document
    terminates Open visibly; an unclassified TLS error must not become a
    retryable network error.
    Sub-resource errors never select another endpoint. After seeding, no
    automatic endpoint switch or command replay is permitted. **Reopen with
    Open without a new QR while the admission lives; transparent handover of
    an already open page is outside this contract.**
  - **Native admissions:** keep `companion-admissions.json` under
    `noBackupFilesDir`, keyed by `deckId`. Each new entry is
    `{version: 2, armEpoch, endpoints, credential, lastUsedEpochMs}`; its
    endpoints follow the descriptor validation above. Keep one credential per
    admission and the shared device key, not one per origin. Read an unversioned
    legacy `origin`/`serverCertFingerprint` entry as a validated singleton;
    never enrich it from the shell's JS registry. Upgrade entries on write,
    atomically, not as a side effect of reading. Refuse unknown versions or
    invalid entries without silently dropping endpoints. Preserve native
    eviction and deletion semantics, including interrupted-write files.
    Derive the file byte bound from the maximum permitted entry count,
    endpoint count and serialized field sizes. Check the complete serialized
    store against that bound before writing; a successful write must remain
    readable at those maxima. Oversize or failed migration must leave the
    prior store intact and report failure, never acknowledge a partial save.
  - **Network setup:** VPN installation, reachability and access policy are
    external prerequisites. This contract changes neither Tailscale settings
    nor firewall rules and requires no fixed port or router forwarding.
  - Transport: HTTPS, a client certificate requested, TLS 1.2 or later. The
    identity is the SHA-256 of the client certificate's SPKI (DER) plus the
    socket address, never a header or a JSON field. The native client checks the
    server pin carried by the QR. Every JSON response is `no-store`.
  - `POST /companion/v2/propose`, body `{token}`. 200
    `{ref:{deckId, armEpoch, candidateId, clientKeyFingerprint},
    expiresAtEpochMs}` (a Unix date in ms, not a delay); a repeat from the same
    key returns the same `ref`. Errors: 400 `{error:'bad-request'}` (JSON, body
    or token malformed), 400 `{error:'bad-identity'}`, 403
    `{error:'bad-token'}`, 409 `{error:'not-armed'}`, 429
    `{error:'locked'|'busy'|'full'}`.
  - `POST /companion/v2/status`, body `{ref}` (four strings). 200
    `{state:'pending', expiresAtEpochMs}`, `{state:'admitted', credential}` or
    `{state:'gone'}`. `admitted` returns the SAME credential for as long as that
    key's admission lives. `gone` covers a wrong ref, key or epoch, an
    expiry, a rejection and a revocation. 400 `{error:'bad-request'}`.
  - Common to both POST routes: an address outside the allow-set gets 403 with
    no body, checked before anything else; no TLS identity gets 401
    `{error:'no-client-certificate'}`; a body over 4096 bytes gets 413
    `{error:'bad-request'}` with `Connection: close`; an internal error gets 500
    `{error:'internal'}`; a timeout or a cut connection may produce no JSON.
    The POST paths are exact: any other request goes to the bundle (admitted
    key) or to the explanatory page.
  - WSS `/ws`: the upgrade is refused (socket closed) for an absent or
    non-admitted key. The client sends `{t:'hello', cred}` and receives
    `{t:'welcome', cred:''}`; the credential is never born of the hello. Close
    4401: hello timeout, wrong sequence or invalid frame, resume refused. Close
    4403: the admission is lost; the page shows its revoked screen and does not
    reconnect.
  - The native client must check `deckId`, `armEpoch` and `ref` against the QR
    and against the fingerprint it computes locally from its own Keystore key.
  - Confirmation code, computed on both sides and never sent: the first 8 bytes
    of `SHA-256(UTF-8("koryphaios-companion-code-v1\n" + clientKeyFingerprint +
    "\n" + candidateId))` read as an unsigned big-endian integer, modulo 10^6,
    on 6 digits (`companionDeviceCode`, one in TypeScript and one in Kotlin,
    identical by test vectors). The phone shows it above the 16 groups; the
    operator compares the groups and types the code on the Deck, which never
    displays it. A QR code that sends the phone to another server lets that
    server choose the `candidateId`: only comparing the groups covers it.
- **The Android shell (`mobile-shell/`, N5)** carries TWO features that must
  not be merged: *companion* (the mirror of a Deck over Wi-Fi or a VPN, a LIST
  of paired Decks with a selector, each Deck keeping its own server) and
  *approvals* (ntfy, reachable anywhere, tied to an operator identity, and it
  must work with no Deck reachable at all). Separate storage, separate
  lifecycles, separate threat models. The shell's logic is pure TypeScript
  under `bun test`; it keeps the public descriptor of each Deck and hands the
  native side a `deckId` and an `armEpoch`. The companion Kotlin in
  `mobile-shell/android/` decides the rest (enrolment, the admission store, endpoint
  order, pins, the client key) and has its own JVM tests. Resuming a host needs
  no change on this side: `connectRemoteApi` boots from a stored credential,
  which the native viewer seeds into the pinned page under
  `COMPANION_CRED_STORAGE_KEY`; the shell never holds it.
- **Guard rules (TTSR, `docs/DESIGN-TTSR-RULES.md`)**: a `PreToolUse`/
  `PostToolUse` hook (`desktop/hooks/ttsr-hook.ts`) matches a tool call's
  input against a regex and denies it or injects the rule's message, paid in
  tokens only the day it fires. Three sources: Kory built-ins
  (`shared/ttsr-builtin.ts`, read-only), the operator's global file
  (`<globalConfigDir>/ttsr-rules.json`), and a repo file
  (`<projectDir>/.claude/koryphaios/rules.json`, else the older
  `<projectDir>/.claude/claude-peers/rules.json`; agent- or human-authored).
  Shared engine (`shared/ttsr-rules.ts`, node builtins only): validator,
  field extraction, evaluation, hash. A repo file is a cloned-repo value
  (hostile input #1): the hook never sees it until approved
  (`main/ttsr-approvals.ts`). Each canonical project root records the ONE
  hash it applies; any other content there, an older approved version
  included, is pending again (a dialog, at most one open per root and one
  per minute, showing every field of every rule in full, or only "Open
  Settings" when too long). A root with no hash yet (new worktree) applies
  and adopts a hash already approved for its project key. An applied file
  that changes or disappears is journaled and traced once
  (`reportError('ttsr')`); `rules:list` then carries `file.previousHash`
  and, for a deletion, `file.removedApproved`. Every read of a file an
  agent can write (repo rules, sandbox hook logs, Write targets in the hook)
  goes through `shared/ttsr-fs.ts` `readBounded`: one open, no follow, no
  block, checks on the descriptor, capped. `main/ttsr-service.ts` compiles
  one effective file per tile (`CLAUDE_PEERS_TTSR_FILE`), never a
  per-project file (two worktrees may diverge), and rewrites it if touched
  outside the Deck. Settings > Rules (`RulesSettings.tsx`) lists the three
  sources, toggles them (`rules:set-enabled`), edits/approves a file
  (`rules:save-global`/`save-repo`/`approve-repo`), and tests a draft rule
  against a sample (`rules:test`, a worker with a deadline). A save carries
  the hash the editor opened (`null` = absent): refused `stale` if the file
  changed, `pending` if the repo file holds unapproved content; saving over
  an invalid repo file writes it but leaves it pending. The `kory-rules`
  CLI (`desktop/cli/kory-rules.ts`) and the `repo-rules` skill let an agent
  author a repo rule without touching the Deck; it stays inactive until the
  operator approves it here.

## Error reporting & logs (PLAN-observabilite O3–O6)

- The main process logs to a rolling `main.log` under `app.getPath('logs')`
  (`desktop/src/main/log.ts`); `reportError(scope, msg, err)` is the single
  sink (file + console in dev + a journal `error` entry). The renderer reaches
  it via `window.api.reportError` / the store's `guarded()` wrapper.
- Process nets live in `index.ts`: `uncaughtException`/`unhandledRejection`
  (log-and-continue once the app is ready; dialog + exit before),
  `render-process-gone` (reload offer), `child-process-gone`.
- Every top-level view is wrapped in an `ErrorBoundary` (App.tsx) — a render
  crash falls back per-view, terminals survive. Wrap new views the same way.
- Broker reachability: `BrokerHealthTracker` (broker-client.ts, fed by the
  inbox poll, 2-failure hysteresis) → `broker:status` → the renderer's red
  `StatusBanner`. Outages are a banner (state), never toasts (events).
- Toast policy: `showToast` is reserved for direct user-action outcomes,
  throttled per key; `error` variant carries raw text (`{ raw: true }`).
- The activity journal synchronously appends each entry to a run-specific
  `logs/journal-<timestamp>-<uuid>.log`; journal files rotate at 5 MiB x3 and
  expired runs are pruned after 7 days.

## Renderer view conventions (canvas views especially)

Micro-conventions inferred from the existing views — follow them when
touching `GraphView.tsx` or building anything canvas-like:

- **Dependency-free rendering**: SVG edges + absolutely-positioned divs,
  manual camera (`translate/scale` on a world div). No graph/layout library.
- **Pure logic goes to `desktop/src/shared/`**: anything main AND renderer
  need (or that deserves a bun test) lives there with no electron/node
  imports — e.g. grid constants, `layoutGraph`, `outlineOrder` in
  `shared/graph.ts`. The renderer imports via the `@shared/` alias.
- **Persistence pattern**: clone-and-replace the doc in local state, then
  save through one `mutateDoc(next, debounce?)` helper (400 ms debounce for
  keystroke/drag streams, immediate otherwise).
- **Canvas overlays** (toolbars, panels floating over the canvas) must
  `stopPropagation` on `mouseDown`/`click` (and `wheel` if scrollable),
  otherwise the canvas pan/deselect handlers swallow the interaction.
- **Reuse the app chrome**: `btn`, `icon-btn` (+ `.is-active`), CSS variables
  (`--bg*`, `--fg*`, `--accent`, `--selected`, `--border`). Node-kind colors
  are centralized in the `--graph-k-*` variables (styles.css) — timeline
  bullets, card accents and edges must all read from them.
- **i18n**: no hardcoded UI strings — see "Adding a UI string" in
  `TESTING.md` (three files, parity-tested).
