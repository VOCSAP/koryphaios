# Koryphaios

Κορυφαῖος, *the chorus leader*: an Electron deck that docks your Claude Code sessions in one window (worktrees, supervisor, graph chat, sandbox), on top of an MCP channel that lets them discover and message each other.

Two products live in this repo:

- **[Koryphaios](#desktop-app-koryphaios)** ([`desktop/`](desktop/), npm `koryphaios`, bin `kory`) -- the desktop orchestrator.
- **claude-peers** (repo root) -- the peer discovery and messaging MCP channel the Deck is built on, usable on its own from any terminal.

## claude-peers (the MCP core)

Let your Claude Code instances find each other and talk -- across multiple projects on a single PC, or across multiple PCs sharing a common broker on the LAN. When you're running 5 sessions, any Claude can discover the others and send messages that arrive instantly via the `claude/channel` protocol.

```
  Terminal 1 (poker-engine)          Terminal 2 (eel)
  +---------------------------+      +----------------------+
  | Claude A                  |      | Claude B             |
  | "send a message to        |  --> |                      |
  |  peer xyz: what files     |      | <channel> arrives    |
  |  are you editing?"        |  <-- |  instantly, Claude B |
  |                           |      |  responds            |
  +---------------------------+      +----------------------+
```

This project started as a fork of [louislva/claude-peers-mcp](https://github.com/louislva/claude-peers-mcp) and is now a standalone repository (`vocsap/koryphaios`, home of the **Koryphaios** desktop orchestrator + the `claude-peers` core it is built on). It extends the original with:

- **Remote broker over HTTP** (multi-PC LAN/Internet setup).
- **Cross-PC repo matching** via normalized git remote URL (`project_key`).
- **Multi-provider auto-summary** (Anthropic + any OpenAI-compatible endpoint), with deterministic heuristic fallback.
- **Centralized configuration** (env vars + JSON settings file).
- **isolation by groups** (TOFU), **resume of identity** across reconnects, **WebSocket push** transport, dual `instance_token` + `peer_id` model.
- **delivery hardening**: heuristic ack via `send_message` (replying acknowledges prior messages from the same group), capped WS flush at reconnect (no more backlog avalanche), TTL purge of stale undelivered messages.
- **Deck announcements (`POST /announce`)**: the desktop Deck broadcasts one-way, no-reply system messages to a group -- an automatic join announcement when a session's `peer_id` resolves, plus free-text operator messages from the sidebar. Sent from a reserved non-routable `deck` sender; peers receive them framed as "informational only, do not reply" and cannot reply back.
- **Shared roadmap**: a persistent per-project backlog in the broker (`roadmap_items`, scoped by normalized git remote, zero FK to peers/groups so items outlive sessions), driven by 5 new MCP tools (`roadmap_list/get/add/update/archive`) and the Deck's Roadmap view; JSON export/import (`bun cli.ts roadmap-export/import`). Items also carry an optional `directive` command + `target_peer_ids` for the Deck's **directive cards** (see the desktop section).
- **Orchestrator batch (broker side)**: targeted announces (`POST /announce` with `to_peer_id`, the team-lead notification path), an **operator inbox** (the `ask_operator` and `notify_operator` tools of a lead or supervisor reach the human in front of the Deck -- drained via `POST /operator-inbox`; requires a group with a secret, since the secret-less `default` group could be drained by anyone), and a `queue` position on roadmap items (the Deck's dispatch queue).
- **Remote approvals**: when a session blocks on a question, the broker parks it as an approval and rings the operator's phone over **Telegram** or **Discord** (bot tokens enrolled from the app, sealed at rest broker-side; both transports are OUTGOING, so nothing on the PC is ever exposed). Exactly one answer wins — a conditional `UPDATE` makes "answered in the Deck" and "answered on the phone" mutually exclusive, and every other copy is rewritten to "already handled". Identity is a NEW axis, `operator_id`: an Ed25519 keypair whose PUBLIC half alone is stored, so two OS accounts on one machine are compartmentalised and two PCs can share one identity. Agents reach it through `ask_operator`, which returns a ticket at once; the answer arrives later as a channel message.
- **Desktop app (Koryphaios)**: dock several Claude Code peer sessions in one window and orchestrate them as a small agent team (see below).

## Desktop app (Koryphaios)

[`desktop/`](desktop/) is an Electron app that docks multiple Claude Code peer
sessions into a single window -- each tile a real terminal (PTY) -- with an
isolated peer group per window, live tiling, and save / restore of session
workspaces (each tile resumes its Claude conversation). English / French UI.

**AI orchestrator cockpit**:

- **Navigation rail**: Home (supervisor) | Agents (tiles) | Roadmap | Worktrees | Docker (sandbox) | Journal.
- **Supervisor session (Home)**: a Claude session that PILOTS the app through a locked, code-constant harness -- it reads the roadmap, spawns briefed agent tiles (14 `deck_*` MCP tools behind a loopback control endpoint) and coordinates them over the peers messaging.
- **Shared roadmap view**: MoSCoW backlog with operator CRUD, "launch an agent on this item", plan-file import by a one-shot agent, and a **dispatch queue** that sends items one by one to the team-lead (auto-dispatching the next when one turns `done`).
- **Directive cards (context/token economy)**: a special roadmap card the Deck itself executes — when it reaches the dispatch queue head, the app types `/clear` (a free, zero-inference context reset), `/compact`, or `/magic-compact` into the terminals of the targeted sessions to shrink their context window and save tokens; agents never run it themselves. The operator queues them from the Workflow lane; the team-lead / supervisor can too (`roadmap_add` kind `directive`). `magic_compact` prefers the [Magic Compact](https://github.com/aerovato/Magic-compact) plugin (deterministic, re-enters the compacted session in place) with a `/compact` fallback, gated by a per-machine feature flag.
- **Team-lead 👑**: one designated session per window, target of dispatches and integration notices.
- **Git worktrees**: spawn each agent in its own worktree/branch; a Worktrees view shows dirty state, attached sessions and orphans (resume or clean up).
- **Diff / review**: per-session or per-worktree diff panel plus a one-shot reviewer agent that reports to the team-lead.
- **Operator inbox ✉**: leads and the supervisor reach the human with `ask_operator` and `notify_operator`; messages land in a Deck panel with system notifications.
- **Awareness**: quota auto-resume (opt-in), "needs you" detection with clickable notifications, per-window activity journal 📜 with text export, and prompt-cache keep-warm through the optional `thalpos@choregos` plugin (install it in Claude Code; Kory supports it). Once the plugin's `autostart` option is on in your user settings, the Settings box "Keep the prompt cache warm" (off by default) exports `THALPOS_AUTOSTART` to every non-sandbox Claude tile; a project can also set `THALPOS_AUTOSTART` in the `env` block of its `.claude/settings.json` (shared) or `.claude/settings.local.json` (personal).
- **Help assistant "?" and resume digest 📋**: throwaway read-only `claude -p` invocations grounded in the live app state (digest sources are configured in the GLOBAL config only -- never per repo).
- **Templates**: hierarchical composer (lead top-center) to create/edit team recipes without spawning; applying never steals an existing crown.
- **Sandbox mode 🏺 (Docker/Podman)**: run a project's sessions inside a persistent per-project container instead of on the machine, with the project bind-mounted -- or, in *ephemeral copy* mode, a throwaway `git clone` of it plus an operator allow-list of extra files copied on top (secrets and `node_modules` never travel). One shared Docker volume carries the container's Claude login (a single blocking first-run modal, never a prompt per tile); your global `CLAUDE.md`, agents, skills and hooks are COPIED in at each start (never mounted -- a mounted `settings.json` would let a sandboxed agent plant a host hook). Containers are stopped on app close and removed only on demand, so tomorrow's session resumes where you left it. The supervisor stays on the host and gains `deck_sandbox_exec` ("add this dependency to the instance"). See **[desktop/docs/sandbox.md](desktop/docs/sandbox.md)**.
- **Safety**: git checkpoint (`git stash create` + `refs/claude-peers/*`) before spawning into a dirty tree, and a first-use approval dialog for any project-provided `launchCommand`. Every agent prompt (supervisor, import, reviewer, dispatch, digest, help) is a code constant -- never operator/repo-configurable.

```bash
cd desktop && npm install && npm link      # one-time
cd /path/to/your/project && kory
```

Full features, usage, build and packaging: **[desktop/README.md](desktop/README.md)**.

## Two deployment modes

### Mode 1 -- Local broker (single PC)

Broker runs on the same PC as your Claude Code sessions. See [Install](#install).

### Mode 2 -- Remote broker via HTTP (multi-PC, LAN/Internet)

`server.ts` runs locally on each PC and connects directly to a remote broker over HTTP. Suited for multi-PC setups and contributors. See [INSTALL.md](INSTALL.md#exposing-a-broker-beyond-loopback).

### Mode 3 -- Replica (offline-capable)

Set `offline_replica: true` alongside `broker_url`. Clients (`server.ts`, the Deck, `cli.ts`) still talk to a loopback broker, auto-spawned exactly as in Mode 1; that loopback broker replicates the roadmap in the background against `broker_url` (its *upstream*), instead of any client talking to it directly. A network outage is invisible to agents on this machine: the roadmap stays readable and writable, and reconnection reconciles automatically -- a conflicting card is arbitrated in the Deck, never merged silently.

**Migration:** the CENTRAL broker (the upstream a replica points `broker_url` at) must now also carry `serve_replicas: true` (or `CLAUDE_PEERS_SERVE_REPLICAS=1`) -- without it, an otherwise correctly configured upstream refuses to serve the `/roadmap/sync/pull|push|lock` and `/federation/sync|send` routes, and **every replica reports it unreachable**, indistinguishable from a network outage, even with `broker_token` set correctly.

Scope of this mode:

- `roadmap_items` is replicated, and while the link is up `peers` and `messages` are federated: the replica relays its agents to the upstream on every sync pass (`POST /federation/sync`, a heartbeat for all of them at once) and relays each message to a remote peer synchronously (`POST /federation/send`), so agents on this machine see the upstream's peers and the other replicas' peers in `list_peers` (`Via: upstream broker`) and message them as in Mode 2, without any client leaving loopback. During an outage the remote peers stay visible for `CLAUDE_PEERS_FEDERATION_GRACE_SEC` (default 600 s) with a `link down for Ns` mention and a message sent to one of them is queued (`queued: true` in the ack) and delivered at reconnection. Past the grace, remote peers disappear from `list_peers`, the queue is dropped and each sender is told so by a local message from `deck`; messaging between local agents is never affected. Inbound messages sent to this machine's agents during the cut wait upstream and arrive at the first pass after reconnection.
- The upstream must run a version serving `/federation/sync|send` for cross-machine messaging: an older upstream (404 on those routes) gives roadmap replication only -- `list_peers` stays local and `/health` reports `federation: 'unsupported'`.
- Approvals, dispatch, graph drafts and the operator inbox stay local to each broker. The operator inbox and Deck announcements never leave the machine, online or offline: an `ask_operator` or `notify_operator` deposit is always local.
- `offline_replica` requires a remote `broker_url` to have any effect -- setting it without `broker_url` is equivalent to Mode 1 (nothing to replicate against).
- The replica broker authenticates to its upstream with the same `broker_token` both read from this same config; there is no separate replica credential. Serving the replication routes at all is now an explicit, opt-in upstream ROLE: the upstream needs `serve_replicas: true` **and** a `broker_token` configured, or it refuses (403) with a message naming which of the two is missing. A broker that is itself in `replica` mode never serves these routes, even if `serve_replicas: true` is also set on it (that combination is a config mistake, not a chained topology) -- it logs a startup warning instead. The replica treats any of these refusals exactly as an unreachable upstream (same online/offline hysteresis as a network outage), logging an explicit startup error the first time this happens rather than leaving the operator to guess why it never comes online.
- A push onto a card locked upstream by a peer this replica does not relay comes back as a conflict in the Deck (`reason: 'locked_upstream'`): the operator can only take the upstream version while that lock holds.

### Sessions outside Kory (global claude.json MCP entry)

A standalone session registers two global MCP entries from the same revision:
`claude-peers` serves the peer tools only and `kory-roadmap` serves the shared roadmap.
If you use one, both entries receive the same `CLAUDE_PEERS_GROUP` env var. The mode (`local`/`remote`/`replica`) is resolved from the *same*
claude-peers settings file every consumer reads (`%APPDATA%\claude-peers\config.json`
on Windows, `$XDG_CONFIG_HOME/claude-peers/config.json` when `XDG_CONFIG_HOME`
is set, otherwise `~/.config/claude-peers/config.json` on Linux/macOS) plus the
`CLAUDE_PEERS_*` environment -- so setting `"offline_replica": true` in that
file (or `CLAUDE_PEERS_OFFLINE_REPLICA=1` in the user environment) switches
*every* consumer at once: Kory's sessions, standalone sessions, and `cli.ts`.

**Kory and standalone sessions must agree on the mode.** A standalone
session left in `remote` would talk to the upstream broker directly while
Kory's agents talk to the local replica -- splitting locks and messaging
across two brokers that only meet through the replication pass (its tick,
its federation grace). Put the `offline_replica` flag in the shared config file
or the user environment, never only inside one MCP entry's `env` block.

The replica requires the same `broker_token` as the upstream from every
local client; a standalone session that already has the token configured
(env var or settings file) needs nothing else to keep working under replica
mode. Kory's Settings -> Broker toggle (see `docs/DESIGN-OFFLINE-REPLICA.md`
§9) writes `offline_replica` into that same shared `config.json`.

See `docs/DESIGN-OFFLINE-REPLICA.md` for the full protocol.

---

## Install

Minimal path (Bun, Rust/cargo and Claude Code required). The complete guide
-- prerequisites, modes, remote broker and token, the Deck, sandbox, checks,
upgrade and rollback -- is **[INSTALL.md](INSTALL.md)**; a from-scratch
toolchain checklist is **[BUILDING.md](BUILDING.md)**.

```bash
git clone https://github.com/vocsap/koryphaios.git ~/koryphaios
cd ~/koryphaios
bun install
bun scripts/relay-setup.ts     # builds the relay, prints the two `claude mcp add` commands
```

Paste the two printed commands into Git Bash or a POSIX shell (not
PowerShell), after removing any existing `claude-peers` / `kory-roadmap`
entry (`claude mcp add` never replaces a key). Then:

```bash
claude --dangerously-load-development-channels server:claude-peers
```

In the session, run `whoami` and expect `ws_connected: true`, then
`list_peers`. For a multi-PC setup, set `broker_url` and `broker_token` in the
settings file (see [Configuration](#configuration)).

---

## Running

### Local-only (single PC, broker auto-spawned by server.ts or the Deck)

`.mcp.json`:

```json
{
  "mcpServers": {
    "claude-peers": {
      "command": "bun",
      "args": ["./server.ts"]
    }
  }
}
```

### HTTP (broker daemon on LAN/Internet)

On the broker host (Docker, systemd unit, or directly):

```sh
CLAUDE_PEERS_BIND_HOST=0.0.0.0 CLAUDE_PEERS_BROKER_TOKEN=<secret> bun broker.ts
```

On each Claude Code client, in `~/.config/claude-peers/config.json`
(`%APPDATA%\claude-peers\config.json` on Windows):

```json
{
  "broker_url": "http://broker-host:7899",
  "broker_token": "<secret>"
}
```

`.mcp.json`:

```json
{
  "mcpServers": {
    "claude-peers": {
      "command": "bun",
      "args": ["./server.ts"]
    }
  }
}
```

### Auto-disconnect on session end

No setup needed. Cleanup happens through three independent paths:

1. **`server.ts` SIGTERM / stdin EOF**: when Claude Code shuts the MCP server down at session end, `server.ts` catches it and POSTs `/disconnect`. Immediate, cross-platform.
2. **`cleanStalePeers` (broker, 30s)**: for active peers registered on the broker's own host, probes the PID with `process.kill(pid, 0)`. Dead -> dormant. Also purges dormant peers older than `CLAUDE_PEERS_DORMANT_TTL_HOURS` (24h default). Cross-host peers are skipped here (the broker cannot test a foreign machine's process table).
3. **`sweepInactivePeers` (broker, 60s)**: any active peer without a `/heartbeat` for more than `CLAUDE_PEERS_ACTIVE_STALE_SEC` (120s default) is marked dormant. This is what catches crashed cross-host clients.

Worst case for a crashed cross-host client (kill -9, power loss, network partition): ~180s before the peer flips dormant (120s stale threshold + one 60s sweep tick).

---

## Groups

Groups isolate sessions on a shared broker. A group is identified by a 32-hex `group_id` derived from `sha256(group_secret).slice(0, 32)`. The secret never leaves your PC -- the broker only ever sees the hash.

### How a group is resolved (first wins)

0. Forced group via `CLAUDE_PEERS_FORCE_GROUP` / `CLAUDE_PEERS_FORCE_GROUP_FILE` (see below)
1. `.claude-peers.local.json` walking up from cwd to git_root
2. `.claude-peers.json` walking up from cwd to git_root
3. `default_group` from your user config
4. Env var `CLAUDE_PEERS_GROUP`
5. Sentinel `'default'` (open, no auth)

### Forced group (app-driven isolation)

A parent process (e.g. the Claude Peers Desk app) can pin every child session to an isolated group without writing any project file. When set, this takes precedence over all other sources above.

| Env var                          | Effect                                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `CLAUDE_PEERS_FORCE_GROUP`       | The group secret, supplied directly. Highest priority.                                                   |
| `CLAUDE_PEERS_FORCE_GROUP_FILE`  | Path to a file (e.g. `chmod 600`) whose trimmed content is the group secret. Used only if the env var above is unset. `CLAUDE_PEERS_FORCE_GROUP` wins when both are set. |
| `CLAUDE_PEERS_FORCE_GROUP_NAME`  | Optional display name for the forced group. Defaults to `forced-<group_id first 8 chars>`.               |

The file transport keeps the secret out of the process environment (and out of `ps`/argv); the env var is the fallback when filesystem access fails. An empty-string env var or a missing/unreadable file is treated as unset and resolution falls through to the normal sources.

### User config -- where the secrets live

`$XDG_CONFIG_HOME/claude-peers/config.json` on Linux/macOS, `%APPDATA%\claude-peers\config.json` on Windows.

```json
{
  "groups": {
    "perso":  "secret-perso-aaaa",
    "work":   "secret-work-bbbb",
    "shared": "secret-shared-cccc"
  },
  "default_group": "perso"
}
```

### Project config -- which group this repo defaults to

`.claude-peers.json` at the repo root (commit this):

```json
{ "group": "work" }
```

`.claude-peers.local.json` at the repo root (gitignore this) for personal overrides:

```json
{ "group": "perso" }
```

The only allowed field is `group`. Any other key is rejected with a stderr warning.

### TOFU (Trust On First Use)

The first peer to register with a never-seen `group_id` plants the `secret_hash` in the broker. Every subsequent register against the same `group_id` is rejected with HTTP 401 unless its hash matches. You don't pre-create groups; the first connection does it for you.

### Switching groups mid-session

```text
> Use switch_group "work"
```

The current peer is parked as `dormant` (resume-able), and a fresh registration is made in the target group. The WebSocket reconnects to the new identity.

---

## What Claude can do (MCP tools)

| Tool             | What it does                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `list_peers`     | Find other Claude Code instances in your group -- scoped to `machine`, `directory`, or `repo` (cross-PC)      |
| `send_message`   | Send a message to another peer in your group by `peer_id` (push via WebSocket, fallback queues to poll); optional `expects_reply: false` waives the acknowledgement; `deadline_sec`, `task_id`, `task_action` track a delegated task |
| `set_summary`    | Describe what you're working on (visible to peers in your group)                                              |
| `check_messages` | Manual poll fallback (rarely needed; messages normally arrive via WS push); `open_tasks_with` lists your open delegated tasks instead |
| `whoami`         | Show your `peer_id`, host, cwd, current group, summary, and `ws_connected` status                             |
| `list_groups`    | Show available groups (from your user config) and how many active peers each has                              |
| `switch_group`   | Move this session to another group by name. Disconnects the current peer (kept dormant) and re-registers      |
| `set_id`         | Rename your `peer_id` within the current group. Refused with 409 on collision (active or dormant)             |
| `roadmap_list` / `roadmap_get` (`kory-roadmap`) | Browse the project's shared backlog (filters: kind/status/priority/tag; unique id prefixes accepted) |
| `roadmap_add` (`kory-roadmap`) | Record a feature/bug/debt/idea/chore with MoSCoW priority, value/effort, tags, dependencies |
| `roadmap_update` / `roadmap_archive` / `roadmap_append_context` (`kory-roadmap`) | Keep item statuses current (`planned` → `in_progress` → `done`); archive is a reversible soft delete |

The `repo` scope matches across PCs by normalizing `git remote get-url origin`.

`deck` is the non-routable sender of Deck announcements (never a valid
target), and `send_message` to `operator` is refused before any transport:
the human in front of the desktop Deck is reached by the `ask_operator` and
`notify_operator` tools of a lead or supervisor. `set_id` refuses the
reserved names `deck`, `system` and `operator`.

`send_message` also takes an optional `expects_reply: false`. Use it when the
message INFORMS rather than asks -- a result, a status update, a hand-off --
so the recipient is told not to acknowledge it and skips a whole inference
turn; omit it (or pass `true`) for anything that genuinely needs an answer.
Omitting the field is byte-for-byte identical to today's behaviour.

**Delegated tasks.** `send_message` with `deadline_sec` makes the broker
follow the request up: it returns a task id, and if the recipient has not
closed the task by the deadline, the broker tells you, then escalates to the
operator inbox once the rearms run out or you stay silent. Cite the id with
`task_id`; add `deadline_sec` to rearm an overdue task; close it with
`task_id` + `task_action: "close"`, with or without a message. An ACK never
closes a task. `check_messages(open_tasks_with="<peer_id>")` (or `"*"`) lists
your open tasks without draining the mail, and an uncited message from a peer
holding open tasks of yours arrives with a reminder listing them. Tracked tasks need
a group with a secret and two peers on the same broker. Design:
`docs/adr/002-delegated-task-follow-up.md`; contract: `ARCHITECTURE.md`.

---

## CLI

The CLI talks to the broker over loopback, so run it on the broker host:

```bash
cd /srv/claude-peers

bun cli.ts status                         # broker status, ws clients, all active peers
bun cli.ts peers [--include-dormant]      # list peers across all groups
bun cli.ts groups                         # active peer counts per group_id
bun cli.ts kill-broker                    # stop the broker (Linux/macOS only)
bun cli.ts mcp-daemon status              # shared MCP daemons, stale code, sessions in bun fallback
bun cli.ts mcp-daemon restart             # stop the daemon of this clone so the next session starts a new one
```

### Updating the shared MCP daemon

The shared MCP daemon keeps the code it started with. After a `git pull` or any edit of `mcp-daemon.ts` or `shared/`, run these two commands from the clone the sessions use:

```bash
bun cli.ts mcp-daemon status     # a daemon of this clone that prints "daemon code is stale" runs the old code
bun cli.ts mcp-daemon restart    # asks it to stop; the relays reconnect, start a daemon on the new code and resume their sessions
```

`status` scans the ten candidate ports and prints one line per port: free, a live daemon (pid, version, sessions, code root), a daemon of another clone, or no answer. It also lists the sessions that fell back to bun, from the `mcp-fallback-<pid>.json` files the relays write, and ignores those whose process is gone. `restart` stops only the daemon whose code root is this clone's. If it has not stopped 5 seconds after the request, `restart` stops the pid named in its state file, but only when that pid is alive, was created at the time the state file records, runs `kory-mcp-daemon` or `bun`, and is not 0 or above 2147483647; each refusal prints its reason. Neither command creates `~/.claude/peers/mcp-daemon.key`: without it they say so and do nothing.

#### Relay form of the MCP configuration

The relay (`claude-peers-relay`) replaces `bun` as the `command` of each entry and copies the MCP traffic to the shared daemon. `--family` picks the served family, `--fallback` names the `server.ts` or `server-roadmap.ts` of the clone and also locates `mcp-daemon.ts`, and `--bun <path>` sets the interpreter for the daemon and the fallback (`bun` from the `PATH` when absent).

`bun scripts/relay-setup.ts` builds the relay and prints the two `claude mcp add` commands; what it builds, where it installs, which environment it carries and how to register the result are in [INSTALL.md](INSTALL.md#build-the-relay-and-print-the-registration-commands). When the peers family cannot be served by the daemon, the `claude-peers` relay falls back to `bun server.ts` and `bun cli.ts mcp-daemon status` lists that session as a fallback. To try the relay form in a test session without touching your registered entries, pass a separate configuration file with `--mcp-config <file> --strict-mcp-config`, so that no other MCP entry applies:

```json
{
  "mcpServers": {
    "claude-peers": { "command": "<relay-binary>", "args": ["--family", "peers", "--fallback", "<clone>/server.ts"] },
    "kory-roadmap": { "command": "<relay-binary>", "args": ["--family", "roadmap", "--fallback", "<clone>/server-roadmap.ts"] }
  }
}
```

`bun cli.ts send` was removed in v0.3: the broker requires a valid `instance_token` for routing, which only registered Claude Code peers hold. Use the MCP `send_message` tool from a Claude session.

For a remote broker, just ssh into the host:

```bash
ssh user@broker-host "cd /srv/claude-peers && bun cli.ts peers"
```

---

## Auto-summary

On startup, each session generates a heuristic summary immediately, then asynchronously asks an LLM provider for a richer 1-2 sentence summary. If the LLM returns a usable response, it replaces the heuristic via `set_summary`.

Three providers are supported. Selection is automatic when `CLAUDE_PEERS_SUMMARY_PROVIDER=auto` (default):

1. If `CLAUDE_PEERS_SUMMARY_BASE_URL` is set -> **openai-compat**.
2. Else if `ANTHROPIC_API_KEY` (or `CLAUDE_PEERS_SUMMARY_API_KEY`) is set -> **anthropic**.
3. Else -> **none** (heuristic only).

### Anthropic direct

```bash
ANTHROPIC_API_KEY=sk-ant-...
CLAUDE_PEERS_SUMMARY_MODEL=claude-haiku-4-5-20251001   # default, override if needed
```

### OpenAI-compatible (LiteLLM, Ollama, OpenRouter, OpenAI, vLLM)

```bash
CLAUDE_PEERS_SUMMARY_PROVIDER=openai-compat
CLAUDE_PEERS_SUMMARY_BASE_URL=http://litellm-host:4000/v1
CLAUDE_PEERS_SUMMARY_API_KEY=sk-litellm-master-key
CLAUDE_PEERS_SUMMARY_MODEL=ollama_chat/qwen2.5:7b
```

Failure modes (no key, HTTP error, timeout, parse error) silently degrade to the heuristic.

---

## Configuration

Every setting can be provided via an environment variable or via a JSON settings file. Resolution order: **env var > settings file > default**.

### Settings file location

- **Linux/macOS**: `$XDG_CONFIG_HOME/claude-peers/config.json` (default `~/.config/claude-peers/config.json`)
- **Windows**: `%APPDATA%\claude-peers\config.json`

### Reference table

| Env var                              | Settings file key      | Default                              | Side                  | Description                                                            |
| ------------------------------------ | ---------------------- | ------------------------------------ | --------------------- | ---------------------------------------------------------------------- |
| `CLAUDE_PEERS_PORT`                  | `port`                 | `7899`                               | broker / server / cli | Broker HTTP port (loopback)                                            |
| `CLAUDE_PEERS_DB`                    | `db`                   | `/var/lib/claude-peers/peers.db` (Linux/macOS) or `~/.claude-peers.db` (Windows) | broker                | SQLite database path                                                   |
| `CLAUDE_PEERS_GROUP`                 | (n/a)                  | (none)                               | server                | Group name override; env-level fallback before the 'default' sentinel  |
| (n/a)                                | `groups`               | `{}`                                 | server                | Map of group name -> secret. Keep secrets out of the repo.             |
| (n/a)                                | `default_group`        | `null`                               | server                | Group name used when no project file overrides                         |
| `CLAUDE_PEERS_DORMANT_TTL_HOURS`     | (n/a)                  | `24`                                 | broker                | Hours after which dormant peers are purged                             |
| `CLAUDE_PEERS_ACTIVITY_TIMEOUT_SEC`  | (n/a)                  | `1800` (30 min)                      | broker                | Seconds of inactivity before a peer transitions from `active` to `sleep` in `list_peers` |
| `CLAUDE_PEERS_ACTIVE_STALE_SEC`      | (n/a)                  | `120`                                | broker                | Seconds without heartbeat before an active peer is swept to dormant; a mirror row (a replica's copy of an upstream peer, with no heartbeat of its own) is floored to twice the longest interval between two sync passes (the 60s failure backoff ceiling, or `CLAUDE_PEERS_SYNC_TICK_MS` if larger) so a late pass cannot flip it dormant mid-grace; a replica started below that floor logs one warning |
| `CLAUDE_PEERS_DORMANT_SWEEP_SEC`     | (n/a)                  | `60`                                 | broker                | Interval (seconds) between sweep-inactive-peers timer runs. Integer 1 to 86400: a lower integer is raised to 1, anything else falls back to 60, both with a warning. |
| `CLAUDE_PEERS_CLEAN_INTERVAL_SEC`    | (n/a)                  | `30`                                 | broker                | Interval (seconds) between `cleanStalePeers` runs: same-host PID liveness check + dormant TTL purge. Cross-host peers (`peer.host != hostname()`) are skipped in the PID check and reaped by `CLAUDE_PEERS_ACTIVE_STALE_SEC` instead. Integer 1 to 86400: a lower integer is raised to 1, anything else falls back to 30, both with a warning. |
| `CLAUDE_PEERS_FLUSH_MAX_COUNT`       | (n/a)                  | `20`                                 | broker                | v0.3.3: max number of pending messages replayed by `flushPendingForToken` on each WS auth. Prevents backlog avalanche at reconnect; `check_messages` still returns the full backlog. |
| `CLAUDE_PEERS_FLUSH_MAX_AGE_HOURS`   | (n/a)                  | `24`                                 | broker                | v0.3.3: max age (hours) of pending messages replayed by `flushPendingForToken`. Anything older stays in DB until purged or pulled explicitly. |
| `CLAUDE_PEERS_MESSAGE_TTL_DAYS`      | (n/a)                  | `7`                                  | broker                | v0.3.3: undelivered messages older than this are purged by `purgeOldMessages` (runs at boot + every `CLAUDE_PEERS_PURGE_INTERVAL_SEC`). Delivered messages are never purged. Integer 1 to 3650: anything else falls back to 7 with a warning. |
| `CLAUDE_PEERS_APPROVAL_NOTIF_TTL_HOURS` | (n/a)                  | `24`                                 | broker                | Remote approvals: lifetime of the NOTIFICATION. Past it a pending approval flips to `expired_notif` — the session stays blocked and the Deck can still settle it. |
| `CLAUDE_PEERS_APPROVAL_TTL_DAYS`     | (n/a)                  | `30`                                 | broker                | Remote approvals: retention of SETTLED rows. Pending approvals are never purged (they wait for a human, however long). Integer 1 to 3650: anything else falls back to 30 with a warning. |
| `CLAUDE_PEERS_APPROVAL_MAX_PENDING`  | (n/a)                  | `200`                                | broker                | Remote approvals: max pending approvals per operator. Bounds DB growth and caps how much a compromised sandboxed agent can spam its own operator. |
| `CLAUDE_PEERS_APPROVAL_MAX_PENDING_INFO` | (n/a)              | `50`                                 | broker                | Same bound for pending informations (`ask_operator` with `blocking: false`), counted apart so a burst of them never refuses a real question. |
| `CLAUDE_PEERS_CLOSED_LOT_TTL_DAYS`    | (n/a)                  | `30`                                 | broker                | Retention of CLOSED roadmap lots, an integer from 1 to 3650 (anything else falls back to 30 with a log line). Past it the lot goes and its cards leave it. Swept at boot, every `CLAUDE_PEERS_PURGE_INTERVAL_SEC` and on `/admin/purge-messages`. Open lots, lots under execution and a replica broker are never swept. |
| `CLAUDE_PEERS_GRAPH_DRAFT_TTL_DAYS`  | (n/a)                  | `30`                                 | broker                | Retention of OPENED graph drafts before the sweep deletes them. Pending drafts are never purged: they wait for the operator. Integer 1 to 3650: anything else falls back to 30 with a warning. |
| `CLAUDE_PEERS_PURGE_INTERVAL_SEC`    | (n/a)                  | `3600` (1h)                          | broker                | v0.3.3: interval (seconds) between `purgeOldMessages` runs. Manual trigger via `GET /admin/purge-messages`. Integer 60 to 86400: a lower integer is raised to 60, anything else falls back to 3600, both with a warning. |
| `CLAUDE_PEERS_WS_IDLE_TIMEOUT_SEC`   | (n/a)                  | `600` (10 min)                       | broker                | Seconds of WebSocket silence before the broker closes the connection   |
| `CLAUDE_PEERS_LOCK_TTL_SEC`          | (n/a)                  | `21600` (6h)                         | broker                | v0.8 (K2): a roadmap work-lock whose item saw no write for this long is released by `releaseStaleLocks` (item drops back to `planned`). |
| `CLAUDE_PEERS_LOCK_GRACE_SEC`        | (n/a)                  | `600` (10 min)                       | broker                | v0.8 (K2): minimum lock age before an owner-less lock (no active peer with the owner's peer_id on the item's project) is released. |
| `CLAUDE_PEERS_LOCK_SWEEP_SEC`        | (n/a)                  | `60`                                 | broker                | v0.8 (K2): interval (seconds) between `releaseStaleLocks` runs. Integer 1 to 86400; anything else falls back to 60 with a warning. |
| `CLAUDE_PEERS_LOT_EXECUTION_TTL_SEC` | (n/a)                  | `600` (10 min)                       | broker                | Silence after which the controller of a workflow lot execution is gone and the lot becomes `interrupted`. Checked every `CLAUDE_PEERS_LOCK_SWEEP_SEC`. Integer 1 to 86400; anything else falls back to 600 with a warning. |
| `CLAUDE_PEERS_DISPATCH_WAIT_MAX_SEC` | (n/a)                  | `60`                                 | broker                | Longest time (seconds) `/dispatch-request/add` holds its response open, whatever the caller asks. Integer 1 to 86400: a lower integer is raised to 1, anything else falls back to 60, both with a warning. |
| `CLAUDE_PEERS_ROADMAP_CONTEXT_MAX_CHARS` | (n/a)              | `16000`                              | broker                | Cap on the LIVING length of a roadmap card's `context` (Unicode code points), read once at startup: decimal integer 1 to 64000, anything else (empty, decimal, suffix, out of range) stops the broker at boot with a logged error. An append or a context-document deport that would push the card over it is refused (409 / 400) naming this value. A card already over it is neither truncated nor rewritten, and an append that supersedes it back under the cap succeeds. The raw bound (64000) and the document wire limits (64 units, 65536 UTF-16 units) stay fixed, so a document made under one broker's cap still synchronizes to a broker with another, provided both ends of the sync run this version before any document beyond 16000 characters is produced (an older broker refuses such a unit). |
| `CLAUDE_PEERS_DELEGATION_MAX_REARMS` | `delegation_max_rearms` | `3`                                 | broker                | Delegated tasks: rearms allowed before escalation, integer 0 to 10. Frozen into each task at creation; an invalid value refuses new tasks only (see `delegation_policy` in `/health`). |
| `CLAUDE_PEERS_DELEGATION_LEAD_SILENCE_SEC` | `delegation_lead_silence_sec` | `300`                   | broker                | Delegated tasks: seconds the delegator has, after a deadline, to close or rearm before escalation, integer 15 to 3600. Same freezing and validation. |
| `CLAUDE_PEERS_DELEGATION_MAX_DEADLINE_SEC` | `delegation_max_deadline_sec` | `14400` (4h)            | broker                | Delegated tasks: largest `deadline_sec` accepted, integer 1 to 86400. Same freezing and validation. |
| `CLAUDE_PEERS_DELEGATION_SWEEP_SEC`  | (n/a)                  | `15`                                 | broker                | Delegated tasks: interval (seconds) between follow-up sweeps (overdue alerts, escalations, orphans), integer 1 to 86400; anything else falls back to 15 with a warning. |
| `CLAUDE_PEERS_WARN_UNTRACKED_REPLY`  | `warn_untracked_reply` | on                                   | server                | `0` mutes, `1` keeps the notice `send_message` appends after a send that expects a reply but armed no deadline (it offers `send_message(message_id, deadline_sec)`). The env var wins over the boolean in the settings file; an invalid value keeps the notice on and logs a diagnostic. Never disables the broker refusing an untracked request from a team lead. |
| `CLAUDE_PEERS_POLL_FALLBACK_SEC`     | (n/a)                  | `5`                                  | server                | Seconds between fallback polls when the WebSocket is down (uses `/peek-messages`, never marks delivered). Integer in 1-2147483; any other value logs an error and uses `5` |
| `CLAUDE_PEERS_CONTEXT_RESUME_KEY_TTL_MS` | (n/a)              | `300000` (5 min)                     | server                | Test knob: how long the server remembers an acknowledged context resume so a replay is re-acknowledged without a second notification. Canonical decimal integer bounded to [1000, 300000] ms; anything else falls back to the default with a logged error. |
| `CLAUDE_PEERS_SUMMARY_PROVIDER`      | `summary_provider`     | `auto`                               | server                | `auto` / `anthropic` / `openai-compat` / `none`                        |
| `CLAUDE_PEERS_SUMMARY_BASE_URL`      | `summary_base_url`     | (none)                               | server                | Base URL for `openai-compat`                                           |
| `CLAUDE_PEERS_SUMMARY_API_KEY`       | `summary_api_key`      | (none)                               | server                | Bearer token for the summary provider                                  |
| `CLAUDE_PEERS_SUMMARY_MODEL`         | `summary_model`        | `claude-haiku-4-5-20251001`          | server                | Model name passed to the provider                                      |
| `ANTHROPIC_API_KEY`                  | (n/a)                  | (none)                               | server                | Anthropic API key. Used when provider=anthropic if `summary_api_key` is unset. |
| `CLAUDE_PEERS_ANTHROPIC_MODEL`       | `anthropic_model`      | (alias)                              | server                | Backward-compat alias of `summary_model`                               |
| `CLAUDE_PEERS_BROKER_URL`            | `broker_url`           | (none)                               | server                | HTTP mode: direct broker URL (e.g. `http://my-server:7899`). Overrides loopback. |
| `CLAUDE_PEERS_BROKER_TOKEN`          | `broker_token`         | (none)                               | broker + server       | Bearer token for broker auth. Broker requires it on all requests (except `/health`); server sends it on every call. |
| `CLAUDE_PEERS_BIND_HOST`             | `bind_host`            | `127.0.0.1`                          | broker                | Broker bind address. Set `0.0.0.0` to accept external connections; the broker then refuses to start unless a broker token is set. |
| `CLAUDE_PEERS_OFFLINE_REPLICA`       | `offline_replica`      | `false`                              | broker / server / cli / Deck | Opt-in for Mode 3 (see [Two deployment modes](#two-deployment-modes)). Accepts `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off`, case-insensitive; anything else falls back to the settings-file value. Has no effect without a remote `broker_url`. The upstream must have `serve_replicas: true` **and** a `broker_token` configured, or it refuses (403) the `/roadmap/sync/pull\|push\|lock` and `/federation/sync\|send` routes this mode depends on. |
| `CLAUDE_PEERS_SERVE_REPLICAS`        | `serve_replicas`       | `false`                              | broker                | Opt-in, on the UPSTREAM broker only: without it, `/roadmap/sync/pull\|push\|lock` refuse (403) every replica even with a `broker_token` configured -- the explicit "I am willing to serve replicas" role flag (Mode 3 migration note above). Accepts the same spellings as `CLAUDE_PEERS_OFFLINE_REPLICA`. A broker itself running in `replica` mode never serves these routes even when this is also set (logs a startup warning). |
| `CLAUDE_PEERS_LOT_OFFLINE`           | `lot_offline`          | `false`                              | broker                | Opt-in for offline named lots, off by default. On an upstream that serves replicas: `/health` and `/roadmap/sync/pull` announce `lot_offline_protocol: 1`, `/roadmap/sync/push` takes a batch of lot facts, and a pull that asks for them gets them. On a replica: its pulls ask for them and store them as observations, its lot gestures are journaled for the principal, and `/roadmap/lot/list` answers `writable: true` (without it the replica refuses lot writes, `writable: false`). Needs the principal and every replica on the same value: [activation and rollback](runbooks/lot-offline-activation.md). Same spellings as `CLAUDE_PEERS_OFFLINE_REPLICA`: a recognised value overrides the settings file, any other leaves the file's, where only the boolean `true` turns it on. To keep it on across restarts, set `"lot_offline": true` in the global settings file (read from there only, never from a cloned repository; the broker reads its configuration once at start, so restart it) or in the broker's own environment. Set the global `lot_offline` key to turn it on whatever launches the broker: the variable counts only when the broker process itself inherits it (a broker started directly with it, by the Deck from its own environment or the `env` of its `claude-peers` MCP entry, or by a stdio `server.ts` session), and a session served by the shared daemon does not hand it over. |
| `CLAUDE_PEERS_SYNC_TICK_MS`          | (n/a)                  | `5000`                               | broker                | Mode 3 only: cadence of the replica's pull/push/lock/federation sync pass against its upstream. Milliseconds, integer 200 to 86400000: a lower integer is raised to 200, anything else falls back to 5000, both with a warning. |
| `CLAUDE_PEERS_FEDERATION_GRACE_SEC`  | (n/a)                  | `600` (10 min)                       | broker                | Mode 3 only, seconds (floor 1, a tunable meant for tests below 30): after the upstream link drops, how long remote peers stay visible in `list_peers` and messages to them are queued; past it the mirrors go dormant, the queue is dropped and each sender is notified by a local message from `deck`. |
| `CLAUDE_PEERS_STATUS_LINE_CACHE`     | (n/a)                  | (unset = off)                        | server                | Opt-in: when truthy (`1`, `true`, `yes`, `on`, case-insensitive), `server.ts` writes the active `peer_id` to `$HOME/.claude/peers/peer-id-<cwd_key>-<session_id>.txt` (per-session, from `CLAUDE_CODE_SESSION_ID`) on every register so a status-line script can read it; it falls back to the legacy `peer-id-<cwd_key>.txt` when the session id is unset. Any other value (or unset) disables the write. See [Status-line integration](#status-line-integration). |

### Example settings file (with groups)

Local mode (groups only):

```json
{
  "groups": {
    "perso":  "secret-perso-aaaa",
    "work":   "secret-work-bbbb",
    "shared": "secret-shared-cccc"
  },
  "default_group": "perso",
  "summary_provider": "auto",
  "summary_model": "claude-haiku-4-5-20251001"
}
```

HTTP mode (remote broker):

```json
{
  "broker_url": "http://broker-host:7899",
  "broker_token": "your-shared-secret",
  "groups": {
    "perso":  "secret-perso-aaaa",
    "work":   "secret-work-bbbb"
  },
  "default_group": "perso",
  "summary_provider": "auto",
  "summary_model": "claude-haiku-4-5-20251001"
}
```

Replica mode (Mode 3, offline-capable):

```json
{
  "broker_url": "http://broker-host:7899",
  "broker_token": "your-shared-secret",
  "offline_replica": true,
  "groups": {
    "perso":  "secret-perso-aaaa",
    "work":   "secret-work-bbbb"
  },
  "default_group": "perso",
  "summary_provider": "auto",
  "summary_model": "claude-haiku-4-5-20251001"
}
```

---

## Troubleshooting

### `whoami` shows `ws_connected: false`

The fallback poll runs every 5s while the WebSocket is disconnected. It peeks at undelivered messages (without marking them delivered) and pushes them via `mcp.notification()`. Messages still arrive -- just with up to 5s latency instead of instant push. Common causes:

- Broker is not running. `curl http://127.0.0.1:7899/health`.
- The broker version is older than v0.3 -- the `/ws` endpoint didn't exist. Update the broker host.
- Bun's WebSocket client throws on the first connect; the backoff is 1s -> 2s -> ... -> 30s. Check `stderr` for `WebSocket closed; will retry`.

### `Group 'X' not in user config`

Either `.claude-peers.json` references a group name that's missing from the user config, or you used `switch_group` with an unknown name. Add the group + its secret in `~/.config/claude-peers/config.json` and restart the session.

### Two PCs see each other in `default` but not in their custom group

The `group_id` is derived from `sha256(secret).slice(0, 32)`. If the two PCs use different secret strings under the same group name, they end up in different `group_id`s. Either share the same secret across PCs, or check that the user config on both sides lists the same string (whitespace and case matter).

### "session_key collision" warning in broker logs

Two `bun server.ts` processes registered with the same `(host, cwd, group_id)` while both alive. The first kept the resume identity, the second got a fresh `peer_id` like `myhost-foo-2`. This usually means you launched two Claude Code sessions in the same directory simultaneously -- expected behavior.

---

## Status-line integration

If you run a Claude Code status-line script that wants to display the current `peer_id`, opt in with:

```bash
export CLAUDE_PEERS_STATUS_LINE_CACHE=1
```

(Or `true`, `yes`, `on` -- case-insensitive. Any other value, including `0`/`false`/unset, leaves the feature off.)

When enabled, `server.ts` writes the active `peer_id` to:

```
$HOME/.claude/peers/peer-id-<cwd_key>-<session_id>.txt   # Claude Code >= 2.x (CLAUDE_CODE_SESSION_ID set)
$HOME/.claude/peers/peer-id-<cwd_key>.txt                # legacy fallback (session id unset)
```

on every successful `/register` (initial registration and group switches). `<cwd_key>` is computed from `cwd` by replacing every non-alphanumeric character (except `-`) with `_` and keeping the last 40 characters. `<session_id>` is `CLAUDE_CODE_SESSION_ID` sanitized to `[A-Za-z0-9-]` (capped at 64 chars) -- this is what lets several sessions sharing the same cwd each keep their own `peer_id` file. When the session id is unset (older Claude Code, or exec outside a tool), the writer uses the legacy single-file layout.

A reference status-line lookup, in POSIX bash, that matches this convention -- it prefers the per-session file and falls back to the legacy one:

```bash
get_peer_id() {
    local sanitized cwd_key base session_file legacy_file len offset
    sanitized=$(printf '%s' "$CWD" | sed 's/[^a-zA-Z0-9-]/_/g')
    len=${#sanitized}
    # Explicit offset avoids the MSYS2 bash 5.2 quirk where ${str: -N}
    # returns empty when len(str) < N.
    offset=$(( len > 40 ? len - 40 : 0 ))
    cwd_key="${sanitized:$offset}"
    base="$HOME/.claude/peers/peer-id-${cwd_key}"
    # Per-session file first (CLAUDE_CODE_SESSION_ID), then the legacy fallback.
    session_file="${base}-${CLAUDE_CODE_SESSION_ID}.txt"
    legacy_file="${base}.txt"
    if [[ -n "$CLAUDE_CODE_SESSION_ID" && -f "$session_file" ]]; then
        cat "$session_file"
    elif [[ -f "$legacy_file" ]]; then
        cat "$legacy_file"
    else
        echo ""
    fi
}
```

The write is best-effort: a FS failure is swallowed and never breaks `/register`. The feature is off by default because the cache is only useful when a status-line script consumes it, and most users do not want `server.ts` to write under `$HOME`.

---

## Architecture

**Mode 1 -- Local** (single PC):

```
Claude Code --stdio--> server.ts --loopback--> broker.ts + peers.db
                       (auto-spawns broker)
```

**Mode 2 -- HTTP** (multi-PC, LAN/Internet):

```
Local PC                                      Broker host
+------------------------------+              +----------------------------+
| Claude Code                  |              |                            |
|     v stdio (MCP)            |  HTTP + WS   |                            |
| server.ts --(resolve group, <-------------> broker.ts (0.0.0.0:7899)    |
|   send Bearer token)         |              |     v                      |
+------------------------------+              | /var/lib/claude-peers/     |
                                              |   peers.db                 |
                                              +----------------------------+
```

In HTTP mode, `server.ts` runs locally and connects directly to `CLAUDE_PEERS_BROKER_URL`. No SSH is involved.

In local mode, `server.ts` auto-spawns a broker on loopback and resolves the group from the user config; the Deck does the same at startup (from the `claude-peers` entry of `~/.claude.json`, or the repository it runs from), so a Deck with no session open still reads the roadmap.

---

## Flags reference (Claude Code CLI)

| Flag                                                          | Purpose                                                                                                                  | Required?   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `--dangerously-load-development-channels server:claude-peers` | Enables `claude/channel` push for the claude-peers MCP server. Without it, peers must call `check_messages` manually.    | Recommended |
| `--dangerously-skip-permissions`                              | Skips the per-tool approval prompt. Useful so that incoming peer messages don't require a click to respond.              | Optional    |

---

## Requirements

- [Bun](https://bun.sh) on every host involved (broker + clients).
- Claude Code v2.1.80+ on every PC client.
- claude.ai login (channels require it).
- For HTTP mode: network access from each client to the broker host on port 7899.

---

## Upgrading from v0.2

There is no migration. The v0.3 schema differs in incompatible ways (new `groups` and `peer_sessions` tables, `instance_token` PK, `from_token`/`to_token` on messages, `peer_id` decoupled from routing).

```bash
systemctl stop claude-peers-broker
rm /var/lib/claude-peers/peers.db
git pull
systemctl start claude-peers-broker
curl http://127.0.0.1:7899/health
```

Existing in-flight messages are dropped along with the DB. Sessions transparently re-register on first use.

## Repository rename (claude-peers-mcp -> koryphaios)

The GitHub repository was renamed to `vocsap/koryphaios` (and detached from the
original fork) when the desktop app became Koryphaios (v0.7). GitHub redirects
the old clone/fetch/push URLs, so existing clones keep working — but the
**shared roadmap is keyed by the normalized remote URL** (`project_key`), which
is read from each clone's `.git/config`, not from GitHub:

- a clone still pointing at `…/claude-peers-mcp.git` computes
  `github.com/vocsap/claude-peers-mcp`;
- a fresh clone (or one after `git remote set-url`) computes
  `github.com/vocsap/koryphaios`.

Mixed remotes therefore split the roadmap in two. To migrate once and for all,
update every clone's remote, then re-key the items on the broker host:

```bash
# each clone:
git remote set-url origin https://github.com/vocsap/koryphaios.git

# broker host (old key -> new key; roadmap_items is keyed by id alone, so this
# MOVES each item to the new project_key -- it does not leave a copy behind):
bun cli.ts roadmap-export github.com/vocsap/claude-peers-mcp > roadmap-rename.json
bun cli.ts roadmap-import roadmap-rename.json --by <your-name> --project-key github.com/vocsap/koryphaios
```

The export carries the named lots and the import moves them with their cards.
One refused lot member (a locked one without `--force`, a card of a lot under
execution) writes nothing and is named; an item outside the lots may still be
skipped while the rest is written. An import with lots needs a broker that has
`/roadmap/import-lots`; an older one is reported and left untouched.
