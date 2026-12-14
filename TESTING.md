# Testing & pre-commit checks

## Who runs what (read this before running anything)

The full gate -- `bun test`, the smoke build, `bun run typecheck` (root) and
`npm run typecheck` in `desktop/` -- is run **once, by whoever sequences the
commits**, immediately before committing.

If you are not the one committing, run only the targeted file:

```bash
bun test tests/<your-file>.test.ts
```

and report that exact command with its result. The full suite takes minutes
("Cost budget" below) with a large output; replaying it after every edit, or to
re-confirm a green someone else already reported, buys nothing. A targeted run
does miss cross-file breakage: that is deliberate, and the batch gate restores
the guarantee before anything lands. If you suspect a cross-file breakage,
raise it as an open item rather than running the full suite to find out.

A `PreToolUse` hook enforces this. `.claude/hooks/no-full-suite.sh` refuses a
Bash call that runs the whole suite and allows it as soon as something is
staged, staged content being the signal that you are the one committing. Do not
stage merely to unlock it: on a shared checkout that is a louder violation, and
every other session sees it in `git status`.

The hook is allow-list shaped -- it requires an argument naming a test FILE,
rather than listing forbidden spellings -- so an invocation it does not
recognise is refused rather than waved through. Verify it with:

```bash
bash .claude/hooks/no-full-suite-probe.sh    # 28 cases, ~14s
```

**After a fresh clone the hook is inert.** The scripts are versioned but its
registration is not: `.gitignore` excludes `.claude/settings.json`. Re-add a
`PreToolUse` entry with matcher `Bash` running
`bash "${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/no-full-suite.sh"`. The probe's
last block checks exactly this and fails if the hook is unregistered or its
path does not resolve. Hooks are loaded at session start, so an already-running
session picks up the change only after a restart.

Use `bun test` to run tests.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Checks before committing

- `bun scripts/check-commit-closure.ts --staged`. "If I commit right
  now, does this commit stand on its own?" See "Commit closure check" below.
- `bun test` -- the full suite (core broker/server + desktop pure modules).
  Broker suites spin up an ephemeral broker on a random port via
  `tests/_helper.ts` (env-scrubbed so developer-side `CLAUDE_PEERS_*` vars do
  not leak in) and tear it down in `afterAll`. Desktop suites test the pure
  modules (no electron import: dirs and ciphers are injected).
- Smoke check: `bun build --target=bun broker.ts server.ts cli.ts
  --outdir=/tmp/cp-check` bundles all entrypoints and fails on an unresolved
  import (`Could not resolve`) or a missing named export (`No matching
  export`). It does NOT type-check: a file with `const n: number = "a"`
  bundles with exit 0. Types are the job of the two typecheck lines below.
- `npm run typecheck` in `desktop/` (tsconfig.node + tsconfig.web).
- `bun run typecheck` (root) -- `tsc --noEmit -p tsconfig.core.json`, scoped to
  `broker.ts`, `server.ts`, `cli.ts` and `shared/**/*.ts` (a glob, so it grows
  on its own when a file is added to `shared/`). The plain root
  `tsconfig.json` covers the same domain but pulls in every `tests/*.test.ts`
  and, transitively, most of `desktop/src/**`, so it reports far more errors
  than the scoped domain -- do not point the gate at it.
  Card 15fa65cd: this domain had no typecheck anywhere, local or CI, before
  this line existed. The scoped count moves as `broker.ts` changes hands
  between sessions -- do not treat any specific number here as current,
  re-run `bun run typecheck` for the live count.
- Locale parity: `desktop/locales/en.json`, `fr.json` and the embedded
  `EN_DEFAULTS` (`desktop/src/main/i18n.ts`) must carry the same key set
  (enforced by `tests/desktop-i18n.test.ts`).

The `desktop-precommit` skill (`.claude/skills/`) walks this checklist with
the workarounds for the known environment quirks below.

### Replaying the CI test steps locally

`bun scripts/ci-replay.ts [--docker] [--no-native] [--split N] [--all-steps] [--keep] [--json <file>]`
replays, on the CURRENT working tree, the test steps of
`.github/workflows/desktop-build.yml`: the steps are parsed from the workflow
(a step added there runs here by default; the typechecks and the node-pty ABI
gate run only with `--all-steps`). A workflow key the replay does not model
(`if:`, `env:`, `continue-on-error:`, a job `env:` or `defaults:`) stops it with
an error instead of replaying something else. Natively the pure partition runs
at the same time as the integration partition, which is shared between `N`
(default 6) `bun test` processes balanced by file size, CI order kept inside each
process (the weights become measured durations once a run has covered every
file; they are cached under the git dir). `--split 1` reproduces the CI
arrangement: one process for the integration partition.

`--docker` also replays the job in a Linux container (`scripts/ci-replay/Dockerfile`,
bun from `.bun-version`) at the same time as the native run, with half the
processes. The container gets a tar of the working tree (tracked and
untracked-not-ignored files, so uncommitted work is replayed and an ignored file
such as `.claude/settings.local.json` stays out) and nothing else from the host.
The tar is the first `tar` on the PATH of the host: the GNU tar of Git for Windows
under Git Bash, the System32 bsdtar otherwise; the file list is NUL-separated,
which both read alike. A Windows checkout under `core.autocrlf=true` is CRLF while
a runner extracts LF, so the container strips the CRLF after extracting, from every
file, including the three the repo stores with CRLF or mixed endings (`.gitignore`,
`LICENSE`, `tsconfig.json`) that a runner keeps as is; the native run sees the checkout as it
is. The container runs the steps in the workflow order (`--ci-order`): the pure
partition at its place, before `Install desktop deps`, as on a runner.

Two differences from a runner remain. The native run shares the checkout, which
already holds `desktop/node_modules`, so a pure test that imports a desktop
dependency is green natively and red on a runner: only the container can show
it. And `shell:` is ignored: every step runs under Git Bash, while on a Windows
runner a step without `shell: bash` (the desktop install, typecheck and build)
runs under pwsh.

The output is one PASS/FAIL line per step, with the log folder, then the failing
tests; exit code 1 when anything is red. It runs with `CI=true`, the Deck env
purged (`DECK_CONTROL_*` included), without the variables that change what
`bun test` prints (`AGENT`, `REPL_ID`, `FORCE_COLOR`). Each `bun test` step
writes its reporter to `*.stderr.log` and its stdout to `*.log`, and a step whose
reporter log is incomplete is red (`LOG INCOMPLETE`). The run has a temp folder of its own (`CI_REPLAY_TMP=<dir>`
to name one), and a neutral `core.hooksPath`. A step that changes a tracked file
turns the run red (hash of `git diff HEAD --binary` before and after), and so does
an edit made by another session while the replay runs: re-run when the shared tree
moved. It installs dependencies, so it is not a read-only probe of `node_modules`.
Not covered: macOS, and anything a GitHub runner has that the image lacks.

`--json <file>` also writes a structured result that attributes each failure to
its step and its test file, and keeps the logs it names: contract in
`docs/ci-replay-json.md`.

## Gate in a throwaway clone (dokimasia)

`dokimasia.toml` describes the gate for the `dokimasia` CLI. It clones the
checkout's `HEAD` (or `--base <sha>`) into a work folder, copies the lot over it
and runs there, so nothing is installed into the shared checkout. A change that
is neither committed nor part of the lot is not seen.

```bash
dokimasia doctor                        # CLI version, toolchain, gh
dokimasia lot freeze <lot> <file>...    # the files to commit
dokimasia gate --manifest <lot>         # or --files <file>..., or --no-lot
```

| Check | In `dokimasia gate` |
|---|---|
| Steps of the `build` job of `desktop-build.yml`, on the host OS: installs, core, mobile shell and desktop typechecks, both test partitions, node-pty ABI rebuild, electron-vite build | yes, through `scripts/ci-replay.ts --all-steps` |
| Smoke build | yes, its own step |
| `cargo test --locked` in `desktop/tile-launcher` | yes, its own step |
| Commit closure check | no: run `bun scripts/check-commit-closure.ts --staged` |
| The other operating systems of the CI matrix, the Linux container (`ci-replay.ts --docker`) | no |
| `desktop-release.yml` (installers, packaging) | no |
| Rust tests of `relay/` | no, and no workflow runs them |
| Probes of "Sondes hors gate" | no |

The machine needs what the replayed job needs, including the native toolchain
for node-pty (`desktop/README.md`, "Windows build gotchas") and `rustup` for the tile
launcher. A failed test file is run again alone, outside the replay: a test that
depends on the `claude` CLI the workflow installs then gets the host's, so read
its class with that in mind.

`dokimasia affected <file>...` lists the tests a change reaches. It narrows a
targeted run and does not replace the gate.

## Cost budget (measured 2026-10-18)

Every file of `tests/` run in its own `bun test` process on a Linux
container (HEAD 3899f02), so the per-file figures include ~100 ms of process
start and the sum overstates the shared-process gate; the RANKING is what
matters. CLAUDE.md, "Rules for tests", holds the rules this table justifies.

| Family | Files | Tests | Wall | Per test |
|---|---|---|---|---|
| `broker-*`, `server-*`, `approval-hook`, `mcp-roadmap-ack` (spawn a broker) | 93 | 1 108 | 535 s | 483 ms |
| everything else (pure modules, happy-dom, hooks) | 370 | 9 481 | 118 s | 12 ms |

Of the 370 pure files, 315 finish under 300 ms (18 s in all); eight files
(`desktop-ttsr-*`, `desktop-statusline-hook`, `desktop-commit-closure-check`)
cost 65 s, all by spawning child processes or measuring wall-clock budgets.
Of the 93 broker files, ten cost 330 s; the slowest have the fewest tests:

| File | Wall | Tests | Why |
|---|---|---|---|
| `broker-delegated-sweep` | 65 s | 22 | fresh broker per test + waits on a 1 s sweep tick |
| `broker-roadmap-replica` | 48 s | 47 | one shared pair already; ~25 s is the replica noticing an outage then waiting out its retry backoff, which no env caps |
| `broker-approvals` | 39 s | 92 | fresh broker per test |
| `broker-sweep-inactive` | 38 s | 4 | `Bun.sleep(12_000)` twice on a 10 s dormant sweep |
| `broker-status` | 30 s | 3 | real-time waits on the status clock |
| `server-deck-token-authz` | 28 s | 6 | 30 s polling deadline on a spawned `server.ts` |
| `broker-peer-federation` | 21 s | 10 | one shared topology already; the federation grace is checked on failed passes, so the long-outage test waits for the backoff |
| `broker-roadmap-sync-offline-reason` | 15 s | 5 | 2 s sync tick, waited for in real time |
| `broker-roadmap-lock-sweep-replicated` | 14 s | 5 | two brokers + sweep tick |

The same measurement on CI (run 426, the last green one): the pure-module
step takes 1.5 min (ubuntu) to 3 min (windows); the integration step 8 min
(ubuntu) to 17 min (windows). The integration step, not the number of tests,
is the length of the gate.

**After the rework of 2026-10-18** (same container, CI partition scripts,
`desktop/node_modules` installed): the integration step 541 s → 359 s
(1 135 tests, 102 files, the "before" run having its 8 electron files red
for lack of desktop deps, which fail fast); the pure-module step 89 s for
49 invocations (8 738 tests in the shared batch). Per file, the ten slowest
above went: delegated-sweep 65 → 59 s (ticks already at their 1 s floor),
replica 48 → 48 s (retry backoff, no env), approvals 39 → 15 s,
sweep-inactive 38 → 6 s, status 30 → 1 s, deck-token-authz 28 → 2 s,
peer-federation 21 → 15 s, sync-routes 19 → 4 s, sync-offline-reason
15 → 6 s, lock-sweep-replicated 14 → 9 s. The remaining cost is now in
`broker.ts` knobs, not in test shape (`BACKLOG.md` §4.0).

**What the measurement rules out.** The volume of pure tests is NOT the
problem: 9 500 of them run in two minutes, and `desktop-avatar-*`'s 44
files are one file per source module, the shape to keep. Cutting test COUNT
buys nothing; cutting real-time waits and brokers-per-test buys most of the
gate.

**Rework, cheapest first (open items, `BACKLOG.md` §4):**

1. `broker-delegated-sweep` already polls the CONDITION with a bounded
   deadline (its `waitFor` helper); the cost left there is the sweep tick
   itself. A test-only `CLAUDE_PEERS_DELEGATION_SWEEP_MS` with a low floor
   would shorten it (`BACKLOG.md` §4.0).
2. `broker-roadmap-replica` and `broker-peer-federation` share their broker
   pair across the file; their remaining cost is the sync retry backoff
   (`SYNC_BACKOFF_MAX_MS`, not settable by env). A
   `CLAUDE_PEERS_SYNC_BACKOFF_MAX_MS` floored at the tick would shorten the
   reconnection after an outage.
3. `desktop-ttsr-budget-margin` and `desktop-ttsr-rules`'s "past its time
   budget" block measure wall-clock regex budgets; they are benchmarks, not
   regressions, and belong behind an opt-in env or in the integration step.

**What a new test must not add**: a `--tsconfig-override` child probe that
imports the renderer tree. The pure-module job installs no desktop deps, so a
test importing `App.tsx` (which needs `qrcode-generator` from
`desktop/node_modules`), such as
`tests/desktop-operator-trust-dialog-app.test.ts`, is listed in
`scripts/pure-module-partition.ts`'s `EXEMPTIONS` with the native-deps
marker, or the probe is rewritten against an importable module.

## Reviewing a commit and auditing a guard

Moved here from `CLAUDE.md` (2026-09-01): these rules bite when you write a
test, a validator, a discipline check or review a diff, not on every task.

- **Coverage rule: a gating mechanism (discipline test, validator, CI glob,
  allow-list, deny-list, parser feeding a decision) needs its COVERAGE
  audited, not just its sensitivity.** Ask two halves: what degradation
  yields a SUBSET rather than an error, and what growth of the DOMAIN slips
  through untouched? An allow-list shrinking fails CLOSED (surfaces the same
  day); deny-lists and omit-projections fail OPEN, silently -- audit those
  first. Canonical fail-open shape: `toPublicPeer` in `broker.ts`
  rest-spreads three fields out and projects the rest, so a new `Peer` field
  ships publicly with nothing failing; a pick-list would fail closed. Shipped
  green: a discipline test whose hardcoded list covered 4 of 8 handlers, a CI
  glob running 78 of 116 collected files ("Cross-platform tests" below).
  Corollary on the PROOF: a probe measured red-first and left out of the
  commit is not a guard, since nothing replays it -- ask of any "proved it
  bites": is that probe in the diff?

- **A class that ASSERTS a guarantee must be wired to it.** `PinnedTrust.kt`
  implemented pinning and was instantiated by nothing; a `DeckApi.onX`
  declared, multiplexed and subscribed tests green with NO producer. Grep that
  the emitter is called (`broadcast('<channel>'` / `send('<channel>'`), not
  just that a listener exists.

- **A comment never carries a guarantee.** "X is enforced by `pty.on('exit',
  ...)`" is a pointer that goes stale the day the field moves, and a reader
  who finds nothing at the cited spot stops trusting the comment even when
  its conclusion holds. Delete the comment and write the guarantee as a test
  whose assertion message names what it guards.

- **A new validator needs every call path enumerated**: live gesture,
  persisted-state restore/load, automatic-placement heuristic, IPC entry
  point -- wire or consciously exempt each. Numeric validators must reject
  `NaN` explicitly: every `<`/`>` against `NaN` is `false`, so it passes any
  comparison-based clamp silently.

- **Extracting logic into a pure module makes its CALL SITE invisible.** The
  tests prove the function; nothing proves it is CALLED, with which
  arguments, so the suite gets GREENER as the guarantee gets weaker
  (measured: 12 of 13 mutations of a wiring `case` stayed green after
  extraction). Three remedies, by increasing power: a SOURCE SCAN
  (`toContain("fn(")`) is the weakest and fails open (result DISCARDED,
  argument swapped for a literal -- presence is not contract); a BEHAVIOURAL
  probe (real input into the real exported function, require the real
  effect) is the right default; DEPENDENCY INJECTION closes by construction
  (make the wiring itself pure and executable). When two call sites of one
  module carry different disciplines, the exception is the bug. Plumbing for
  a mutation probe without touching the shared tree: `mirror-probe` skill.

- **Review against what a commit SHOULD contain, not just the diff it
  shows.** Costliest defects are invisible in the diff: a commit referencing
  a file that only existed in the working tree; a millisecond-resolution sort
  key dropping rows on tie; a validator wired to one of two callers; a prop
  default de-flagging a confirmation outside the hunks. Hence: stage
  explicitly by filename, `git show --stat` after every commit, `cat-file -e`
  on imports touching co-edited files (automated by the commit closure check
  below).

## Commit closure check (import closure + control bytes)

`scripts/check-commit-closure.ts` answers two questions a diff review and
`bun test` both miss, because both read the WORKING TREE while the thing
that ships is a TREE OBJECT:

1. **Import closure.** Every relative (`./` `../`) and `@shared/*`-aliased
   import in a scanned file must resolve, against the tree being checked,
   to a real file that actually exports the named symbol. Catches "this
   commit references code that only exists in the working tree" -- it
   builds for the author and breaks for the next person who checks the
   commit out clean. `@shared/*`'s target is read from
   `desktop/tsconfig.web.json` / `desktop/tsconfig.node.json` AT THE REF
   being checked (not off disk), and the two tsconfigs disagreeing on that
   target is itself reported.
2. **Literal control bytes** (NUL, ESC, BEL) in a committed/staged blob --
   the defect that makes git classify a whole file BINARY: no diff, no
   blame, no 3-way merge, ripgrep refuses to show it. Every file is scanned
   EXCEPT a deny-list of known-binary extensions (`BINARY_EXT_RE`: images,
   fonts, archives, compiled/native artifacts, ...). This was inverted from
   an allow-list on purpose: an allow-list of what to inspect fails OPEN as
   the repo's domain grows -- measured on this tree, the allow-list scanned
   only 391 of 401 tracked files, silently skipping 5 `.kt`, 4 `.gitignore`
   (the leading dot read as an extension) and 1 `.example`. The deny-list
   scans 401 of 401 today; a newly added binary format is a loud red
   finding on the commit that adds it, not a silent coverage gap.

Two modes, same logic underneath:

```bash
bun scripts/check-commit-closure.ts --staged        # the index: pre-commit
bun scripts/check-commit-closure.ts <sha> [repo]     # a real commit: audit / CI
```

`--staged` is the cheap (~2 s), everyday check -- see the `desktop-precommit`
skill. `<sha>` mode is what CI runs across a PR's commit range, so a commit
that only ever went through someone's local `--staged` check (or was never
checked at all) still gets caught before merge.

**The two gaps that decide whether the fast check is enough, or you need the
slow path instead** (the script's own header comment is the complete,
current list of every known gap -- restated here only for these two,
because a duplicated full list drifts out of sync with the code the moment
either changes; these are singled out because they change what you should
DO next, not just what the tool cannot see):

1. Only scans files IN the commit/stage being checked -- a commit that
   renames or deletes an export breaks already-committed importers
   elsewhere in the tree, and none of those files are in this commit's
   file list. Not caught.
2. Checks that a same-NAME export exists, not that its SHAPE still matches
   -- a signature/type change under the same name stays green. This is
   exactly when to escalate to the slow path: a full checkout of the
   commit into a clean tree + `npm run typecheck` (minutes, mostly
   `desktop/`'s own `npm install`) -- run it when doubt remains after the
   fast check passes, not on every commit.

Sensitivity and specificity are both proven, against real git repos built
by `scripts/fixtures/make-closure-sensitivity-repo.ts` (ships in the same
commit as the checker on purpose -- a proof nobody can replay after the
next refactor is not a proof), by `tests/desktop-commit-closure-check.test.ts`.

## Sondes hors gate

`scripts/probe-askuserquestion-hooks.py` measures what the Claude Code CLI does
on an `AskUserQuestion`: which hooks fire and in which order (`--hooks`), whether
a `PreToolUse` deny naming `ask_operator` redirects the agent (`--redirect`), and
what typed keys select in the native menu (`--type '2\r'`, `--type 'Beta\r'`).
It drives a real authenticated CLI and a real model, so it is NOT in `bun test`.

Replay it on every Claude CLI bump used by the Deck and after any change to the
hook set (`desktop/deck-plugin/hooks/hooks.json`,
`desktop/hooks/approval-hook.ts`). It runs on Linux/macOS/WSL only (stdlib
`pty`); on this Windows workstation it runs in the WSL distro `NVIDIA-Workbench`
(user `nemo`, `claude` in `~/.local/bin`, hence `bash -lc`), with the token
injected by `cred` and never written:

```bash
WSLENV=CLAUDE_CODE_OAUTH_TOKEN/u cred exec claude-code token --env CLAUDE_CODE_OAUTH_TOKEN -- \
  wsl.exe -d NVIDIA-Workbench -- bash -lc 'python3 <repo-as-seen-from-wsl>/scripts/probe-askuserquestion-hooks.py --hooks'
```

It prints `CLI <version>`, one line per hook payload and a `VERDICT <M1|M3/M4|M5|M6>
<PASS|FAIL|INCONCLUSIVE>` line; exit 0 pass, 1 fail, 2 usage or missing token, 3
inconclusive (login, onboarding or trust screen, or the menu never appeared).
Work files live in an OS temp directory, removed at the end; `--keep-workdir DIR`
keeps them in `DIR` (never inside the repository, symlinks and case aliases
included) to inspect `hooks.log`. Typed keys keep their backslash through
`wsl.exe` in this form:
`bash -lc "python3 .../probe-askuserquestion-hooks.py --type '2\r'"`.
`claude auth status` does NOT validate a token: a revoked one still prints
`loggedIn: true`, and the probe then reports INCONCLUSIVE with the 401 on the
screen.

`tests/probe-askuserquestion-hooks.test.ts` runs only `--selftest` (secret
scrubbing, generated hook files, verdict table) and checks that the tool name
the probe cites is the one `server.ts` registers. It detects no CLI drift: that
needs the replay above.

## Environment quirks (remote/proxied sessions)

- Fresh container: run `bun install` (root) before the smoke check, and
  `npm install` in `desktop/` before the typecheck. Since Electron 42 the
  `electron` package no longer downloads its binary in postinstall (it
  downloads on first launch; `ELECTRON_SKIP_BINARY_DOWNLOAD` is gone), so a
  plain install works behind the proxy. The desktop postinstall's
  `electron-rebuild` still 403s on the Electron headers download — its
  `|| echo` fallback absorbs that; run `npm run rebuild` on a real machine.
- `tests/server-stdin-eof.test.ts` is flaky in sandboxed environments: re-run
  it in isolation before treating a failure as a regression.
- A test that spawns `bun server.ts` AND depends on the group secret (an
  operator-inbox deposit, group isolation) must pin `CLAUDE_PEERS_FORCE_GROUP`
  in the spawn's env, or `resolveGroup()` falls back to `default`, which
  `groupMayCarryOperatorInbox` refuses because that group pins no secret. The
  symptom to recognize: the test is green from inside a Koryphaios Deck tile
  (the Deck exports `CLAUDE_PEERS_FORCE_GROUP_FILE` in the ambient env) and red
  from any other shell. Verify with the same env the tile does not set:
  `env -u CLAUDE_PEERS_FORCE_GROUP -u CLAUDE_PEERS_FORCE_GROUP_FILE -u CLAUDE_PEERS_FORCE_GROUP_NAME bun test tests/<file>`.
  The trigger is semantic, not syntactic: not every `server.ts` spawn needs to
  pin a group, some deliberately exercise `default`-group behavior. Model to
  copy: `tests/server-inbound-framing-delivery.test.ts`.
- A test that reads a file VERSIONED in this repo (`readFileSync` on a real
  path, not a synthetic fixture) and then parses it with a regex or `split`
  anchored on a bare `\n` CAN be green on macos-latest and ubuntu-latest, red on
  windows-latest CI, and still green in a local Windows `bun test`. Cause:
  `actions/checkout` on windows-latest applies git's default
  `core.autocrlf=true` and smudges the checked-out blob to CRLF on that
  runner only; the repo's committed blob and a local working copy are
  usually LF. NARROWER than it looks, and this was measured on 2026-08-26
  against a second candidate that turned out to be immune: only a pattern
  whose `\n` immediately precedes a token it expects actually breaks, because
  the `\r` sits before the `\n` at end of line and never between the `\n` and
  the text that follows. `pull_request:\n` in a strict string equality broke;
  a `split(/(?=\n\s*run:)/)` feeding a tolerant `.some()` did not. Do not
  normalize every reader on sight, and do not assume a reader is affected
  without replaying it. Remedy: normalize to LF ONCE at the read site
  (`readFileSync(path, "utf-8").replace(/\r\n/g, "\n")`), never make the
  regex itself tolerant with `\r?\n` -- fixing one regex leaves every other
  regex reading the same text unfixed, and the next one written against that
  same read site will not know to repeat the trick. To prove it before
  trusting a fix: replay the SAME content normalized to CRLF
  (`text.replace(/\n/g, "\r\n")`) through the parser and require it to
  behave identically to the LF original; a green local run proves nothing
  here; only the CRLF replay does. Precedent:
  `tests/desktop-ci-typecheck-coverage.test.ts:104` and
  `tests/desktop-ci-glob-coverage.test.ts:145`.

## Time-dependent tests (calendar rot)

A test that injects a FIXED clock must derive every timestamp fixture from
that clock, never from `Date.now()`. Mixing the two makes the test pass at
authoring time and fail months later, when the wall clock has drifted past the
frozen one — a failure that reads like a regression but is pure rot.
Precedent: `desktop-log.test.ts` aged its "stale snapshot" fixture with
`Date.now() - 10 days` while the prune compared against a frozen 2026-07-19,
so it died on 2026-07-22. Same rule for retention/TTL windows: assert the
BOUNDARY relative to the injected clock, not an absolute date.

## Catch-all sinks in tests (silent-crash camouflage)

A test that exercises code wrapped in a `catch { reportError(...) }` (or any
other "no silent errors" catch-all -- see the CLAUDE.md rule of the same
name) and then asserts on that sink firing must also fail loudly if the
catch-all fires for the WRONG reason. Otherwise the test observes the right
effect produced by the wrong cause: a `ReferenceError` from a harness that
forgot to inject some identifier trips the exact same `reportError` call as
the real behavior under test, and the two are indistinguishable from the
assertion's point of view. The test goes green on the crash, not on the
behavior.

This is structural here, not anecdotal: every module that correctly follows
"no silent errors" is exposed to it -- the more the convention is applied,
the larger the surface. It bit for real once, on `tests/desktop-approval-defer.test.ts`
(the poller's `reportError` sink caught a harness `ReferenceError` from a
missing export the same way it would have caught the real verdict-poll
failure it was written to test).

**Where it bites, and where it does not** (the boundary matters -- a rule
that does not say where it does not apply gets applied everywhere and then
discarded): only a test that FURNISHES the error sink itself (a fake
`reportError`, a fake journal, a spy on a logger) and then asserts on that
sink is exposed. A test that never observes the sink fails normally on an
unrelated crash, same as any other test -- nothing to guard there.

Population measured 2026-08-04: 3 files fit this shape
(`tests/desktop-approval-defer.test.ts`, `tests/desktop-sandbox-copy.test.ts`,
`tests/desktop-dispatch.test.ts`) -- a handful of positive assertions
("the sink fired"), not an audit-sized population, as of that date. This
count grows with `reportError` ADOPTION, not with time -- every new module
that correctly routes its errors to a sink, and every new test that verifies
that routing, is one more candidate. Re-measure when it matters, do not
assume the 2026-08-04 count still holds.

**The fix, when a test in this shape needs to be touched anyway**: assert on
the sink's CONTENT, not just its occurrence. `tests/desktop-sandbox-copy.test.ts`
is the model to follow -- it checks `captured[0].text` for the expected
message (`"copy plan truncated"`), not just that `captured.length` is 1.
"The sink fired with THIS message" cannot be satisfied by an unrelated
`ReferenceError`; "the sink fired" can.

## Computed-layout defects (no layout engine in this suite)

Neither jsdom nor happy-dom (the two DOM harnesses this suite uses) ships a
real layout engine: `getBoundingClientRect`, `offsetHeight`, `offsetTop` and
`offsetParent` are stubbed (zero / `null`) in both, confirmed 2026-08-21 by
`grep -rn "getBoundingClientRect\|offsetTop\|offsetHeight\|clientHeight" tests/`
returning zero hits across the whole suite -- nobody has ever been able to
rely on them here. A defect whose repro depends on the RESOLVED, COMPUTED box
(e.g. a flex row with `align-items: center` centering on its tallest child,
producing a few px of vertical offset that depends on the font actually
resolved) cannot be caught by an assertion on the CSS rule text or on any
`getComputedStyle` value that doesn't require box geometry -- the code
correctly follows the rule either way, so such an assertion would pass
whether the visual bug is present or not (the exact false-witness shape the
coverage rule in "Reviewing a commit and auditing a guard" warns about).

This class stays a **manual validation step**, not an automated guard: drive
a real Koryphaios instance over CDP (screenshot or computed-style read on a
live, laid-out page, not jsdom/happy-dom) and read the actual pixel/computed
values. Three real defects were caught this way in one review pass
(2026-08-21): a stale composer-reopen seed (now guarded automatically, see
`tests/desktop-templates-composer-seed.test.ts`), a ~7.5px flex-centering
offset (this class -- visual-only), and a focusable-element count inflated by
`querySelectorAll` matching under `display: none` (a probe defect, filed as
roadmap debt for the collapsed-panel accessibility invariant it pointed at,
not a product regression). Introducing a real-browser runner (e.g.
Playwright) would close this gap with an automated guard, at the cost of a
new dependency, a new CI job and a maintainer for it -- not decided in this
lot; flag it as its own proposal if the manual-review cost becomes the
bottleneck.

## Cross-platform tests (the CI matrix)

`.github/workflows/desktop-build.yml` runs the suite on **windows / macos /
ubuntu**. A local `bun test` is Linux-only, so it is structurally blind to two
things — assume neither is covered until CI says so.

**0. Does your file run there at all?** The workflow does NOT run a bare
`bun test` for this job; its "Bun tests (pure modules)" step runs
`bun scripts/partition-pure-tests.ts`, which walks `tests/` and runs every
file EXCEPT the ones `scripts/pure-module-partition.ts`'s `EXEMPTIONS` denies
-- currently just the `broker-`/`server-` filename prefixes (they spawn a
daemon and bind ports, which this job is not for) plus two exact files
carrying the same signal. This is a DENY-list: a new file runs by default,
and an exemption has to justify itself in that table. It replaced an earlier
explicit glob-based ALLOW-list (nine prefixes by the end) that failed OPEN --
a new file matching none of them was silently never collected, with no
failing check to notice (card ed110556) -- fixed by card 0bbac537 (commit
8f3d9d6, 2026-08-24), which also fixed a second, unrelated bug the old
allow-list's single shared bun process had been masking: two happy-dom/bun
process-global mutations (`GlobalRegistrator.register()`, `mock.module()`)
leaking across files with no in-process teardown available (see that
commit's own message for the full chain). A new suite whose logic genuinely
needs a broker/daemon must be named with one of the two exempt prefixes, or
it runs unflagged inside this cross-platform pure-module job (card b33b1874,
below); one that doesn't should avoid those prefixes so it stays collected.
Verify collection against the real `isExempt()` in
`scripts/pure-module-partition.ts` (imported directly in a test, or checked
via a throwaway `bun -` one-liner), not assumed from the filename convention
alone. Check the job's `paths:` filter too: it gates whether the job
triggers at all, and it once listed only `desktop/**` while the suites it
runs cover `notify/`, `shared/` and `broker.ts`. Precedent: 140 tests shipped
that had never executed on any runner.

Precedent, card b33b1874 (2026-08-05, predates the deny-list migration):
`desktop-roadmap-service.test.ts` matched the `desktop-*` allow-list prefix
of the day (collected) while genuinely spawning a real broker daemon on a
bound port (a real `from ".../_helper.ts"` import) --
`tests/desktop-ci-glob-coverage.test.ts`'s coverage guard only ever checked
that the EXEMPT family/file list carries the daemon signal, never the
inverse (a COLLECTED file must not carry it), so an integration suite ran
unflagged inside the cross-platform pure-module job. Fixed by renaming it
into the already-exempted `broker-` family (`broker-desktop-roadmap-service.test.ts`)
and by adding the missing symmetric check; that symmetric check, and the
`familyPrefixes`/`exactFiles` table it audits, are what the deny-list above
now is. File counts under either mechanism move fast under concurrent
editing (this repo regularly runs 8-10 parallel sessions); treat any given
count as a snapshot for its stated date, not a standing truth -- re-measure
rather than trust a number without one.

**0b. `tests/` files that need react/react-dom/zustand: go through the
desktop bridge, never a bare import.** The repo root and `desktop/` are two
separate npm trees with no workspaces field, each with their own
`node_modules`. A root-level `tests/*.test.ts` file doing `import 'react'`
directly resolves against the ROOT's copy; `desktop/src/**` components
resolve against `desktop/node_modules`'s copy. Mixing the two inside one
test throws `Invalid hook call... You might have more than one copy of
React in the same app` the moment a component from `desktop/src` renders
under a `createRoot`/`act` sourced from the other copy. Any test that needs
to render a real `desktop/src/renderer` component imports react / react-dom
/ zustand ONLY through `desktop/tests-support/react-test-harness.ts` (a
relative import, physically inside `desktop/`, so its own bare imports walk
up to whichever `node_modules` is nearest — the same one the component
resolves against, in every environment). `tests/desktop-test-hygiene.test.ts`
scans every `.ts`/`.tsx` file under `tests/` for a quoted `react` /
`react-dom` / `zustand` reference (matching the specifier itself, not one
particular import syntax shape -- the template-literal variant is
call-syntax anchored, see that test file for its documented gaps), no
exemptions.

This is a fail-open-in-reverse trap, not just a style rule: locally, root
and `desktop/` both have react installed (root as a CI fallback — see
below), and they simply never collide as long as nothing under `tests/`
imports them directly. The day someone adds that bare import, it breaks
LOUDLY in local dev ("more than one copy of React") while CI — which never
has two copies in the first place, since `desktop/node_modules` doesn't
exist yet at that point in the workflow (see next paragraph) — stays GREEN.
The signal shows up exactly where nobody is looking and disappears exactly
where the decision gets made. Don't "fix" a red local run here by removing
the offending file's real diagnosis; go back to the bridge.

Root also carries `react`, `react-dom` and `zustand` as devDependencies even
though nothing at the repo root imports them directly — do not delete them
as dead weight. The CI step `bun test tests/desktop-*...` runs at the repo
root right after a root `bun install`, but BEFORE `desktop/`'s own `npm
install`, so `desktop/node_modules` does not exist yet on that runner.
`TileArea.tsx` (and any other `desktop/src` component under test) does its
own bare `import 'react'`, unmodified — without a root copy, THAT import
fails to resolve in CI, before any test code runs. Two environments, two
different "nearest `node_modules`", same bridge-file convergence logic; see
the bridge file's own header comment for the full mechanism.

**1. Paths.** macOS tmpdirs are symlinked (`/var` → `/private/var`) and Windows
hands back 8.3 short names; Linux tmpdirs are neither, so any path-comparison
bug is invisible locally. Don't settle for a test that only fails on the other
runner: **reproduce the CONDITION, not the OS.** Build the symlinked prefix in
the fixture (`symlinkSync(real, link, "junction")` — the type arg is the
unprivileged dir flavour on Windows, ignored on POSIX) and drive the API
through the link. That test then fails without the fix on *every* OS, which is
what makes it a regression test rather than a CI-only tripwire. Compare
fixture paths with `realpathSync(...)` on both sides. Precedent:
`desktop-worktree.test.ts`, "paths survive a symlinked repo prefix".

**2. Shell syntax.** Assertions must not hard-code one platform's shell:

| Don't | Do |
|-------|-----|
| `{ command: "pwd" }` | `node -e "process.stdout.write(process.cwd())"` |
| `dir.split("/").pop()` | `realpathSync(out)` vs `realpathSync(dir)` |
| `/< "([^"]+)"$/` (POSIX stdin) | accept the PowerShell `Get-Content -Raw "…" \|` form too |

Assert the **contract** (this file reaches the process as stdin), not one OS's
spelling of it — the per-platform command shapes belong in the pure adapter
tests, which pass an explicit `platform` and run identically everywhere.

**3. Skipping is a debt, pay it in the same commit.** Some tests are POSIX by
construction — they pin `platform: "linux"` and drive a `#!/bin/sh` fixture,
and there is nothing to assert on Windows. Skip them
(`const posixOnly = process.platform === "win32" ? test.skip : test`), but a
skip trades a red X for a **coverage hole**: add OS-agnostic tests covering the
same executor with constructs that behave identically in `sh` and PowerShell
(`echo`, a missing binary). Precedent: `desktop-help.test.ts`, the two
`runHelp` round-trips plus the two portable ones that replace them on Windows.

## Adding a UI string (renderer)

Three files must carry the same key, or `desktop-i18n.test.ts` fails:

1. `desktop/locales/en.json`
2. `desktop/locales/fr.json`
3. `EN_DEFAULTS` in `desktop/src/main/i18n.ts`

Prefix keys by view/domain (`graph.*`, `roadmap.*`, `nav.*`, `common.*`) and
keep the three insertions in the same relative position as their neighbors.

**0a. A security guard cannot both run in CI and spawn a broker.** The two
rules above compose into a dead end that has already cost two rewrites: name a
regression guard `broker-*`/`server-*` and it never runs in CI; rename it out
of the exemption and card b33b1874's inverse check reddens the moment it
real-imports `_helper.ts`'s `startBroker`. Exactly one shape satisfies both,
and it is not a compromise, it is the shape the guarantee wanted anyway. Put
the DECISION in a `shared/` module with its row source injected
(`ApprovalAuthDeps.queryOne` in `shared/approval-scope.ts`,
`findPeerByInstanceToken` in `shared/graph-draft-scope.ts`), test THAT in CI
against a fake under a non-exempt filename (`tests/graph-draft-authz.test.ts`),
and keep the WIRING probe (does the real handler call it, with the real
request, and use its real result) as a behavioural test against the live broker
in the local-only `broker-*` file (`tests/broker-graph-drafts.test.ts`). Two
proofs, not one: proving the pure function is not proving the handler CALLS it,
and a `toContain("fn(")` source scan fails open -- this repo measured 12 of 13
wiring mutations staying green against a fully passing pure-module suite. The
header comment of `shared/graph-draft-scope.ts` carries the worked example.
Consequence for any lot that ADDS a test file: `bun test
tests/desktop-ci-glob-coverage.test.ts` belongs in its measurement set, since a
three-file targeted run misses it.