# `ci-replay --json`: result contract v1

```text
bun scripts/ci-replay.ts [existing options] --json <file>
```

The consumer is a gate that has to attribute a red test to its file and its step
before it diagnoses or reruns anything. The text output says neither.

## Schema

Every field is mandatory; an empty array is `[]`, never absent.

```ts
type ReplayVerdict = "pass" | "fail" | "interrupted";
type ReplayStepStatus = "pass" | "fail" | "timeout" | "skipped" | "interrupted";

interface CiReplayResultV1 {
  schema_version: 1;
  verdict: ReplayVerdict;
  complete: boolean;
  steps: ReplayStep[];
  failures: ReplayFailure[];
}

interface ReplayStep {
  id: string;
  name: string;
  status: ReplayStepStatus;
  logs: string[];
  substeps: ReplayStep[];
}

interface ReplayFailure {
  step: string;
  file: string | null;
  name: string;
  error_lines: string[];
}
```

- `schema_version`: a removal, a rename, a change of type or meaning, a new enum
  value or a new mandatory field needs a new version. A v1 reader ignores unknown
  fields and refuses an unknown version.
- `verdict`: the outcome of the invocation. It is never rebuilt by counting named
  tests: a setup step, the tracked-files check or a runner error give `fail` with
  `failures: []`.
- `complete`: the orchestrator reached its normal end and collected everything it
  ran. `pass` implies `true`. A plan stopped by a red setup step is complete, the
  later steps being `skipped`. An interruption, an orchestration exception, a
  timeout, a missing recap, a lost log or a missing container result are not.

## Steps

`steps` holds one branch per selected job: `native/build`, `docker/build`. Ids are
opaque to the consumer and unique in the document.

| Id | What it is |
|---|---|
| `native/build/toolchain` | the pinned bun |
| `native/build/step/<n>` | workflow step at index `n`; the pure partition is a sibling of the integration step |
| `native/build/step/<n>/bin/<k>` | one integration `bun test` process |
| `native/build/tracked-files` | no tracked file changed |
| `native/build/orchestrator` | a job threw while no step was running |
| `docker/build/prepare` | tar and `docker build` |
| `docker/build/run` | `docker run` and the collection of its result |
| `docker/build/...` | the container's own steps, under the same numbering |

A parent is never `pass` over a red, interrupted or timed out child. It can be
`fail` over green children when its own check fails (recap of the integration
step). `timeout` is recorded only when the replay's own timer fired. `skipped`
means selected and never started.

## Failures and logs

- `failures[].step` is the id of the leaf whose log carries the failure.
- `file`: repo-relative with `/`, taken from the `::group::` header of that log,
  rebased from the step's folder. A missing header, a path outside the repository
  or, for an integration bin, a file that bin was not given gives `null`. It is
  never guessed.
- `name`: the whole name bun printed, without `(fail)` or the duration. Two
  occurrences are never merged; the end-of-run list is removed.
- `error_lines`: the first five non-empty lines of the single error of that
  occurrence's block, without ANSI codes. Two error headers in one block, or a
  test that only timed out, give `[]`.
- A log is incomplete when a recap is missing, when the number of result lines is
  not the recap's `N fail` minus `M error`, or when the end of a name cannot be
  found. Its step is red with and without `--json`, so both give the same exit
  code; so is a step whose announced log has disappeared.
- A step that exits 0 while its log names a failing test is red (`|| true` and
  the like): a `pass` document never carries a failure.
- `logs`: absolute paths on the calling host, existing after exit. A leaf that
  runs `bun test` has two: `*.stderr.log` (the reporter, the one that is read) and
  `*.log` (stdout), so a test printing a result line cannot be taken for one.

## Command line, retention, interruption

- `--json` without a value, given twice, `-`, a value starting with `--`, a
  missing parent folder or an existing destination: exit 2 before any step. A
  relative path is resolved from the caller's folder.
- The document is written to a temporary file beside the destination, then hard
  linked to its name, which fails rather than overwrite. Where the file system
  refuses the hard link nothing is published and the exit code is 1.
- Each run writes its logs to a new `logs/run-*` folder. Without `--keep`, a temp
  folder the script made keeps only the announced logs. A `CI_REPLAY_TMP` folder
  is the caller's: nothing is removed from it. An empty `CI_REPLAY_TMP` is an
  unset one.
- Exit codes: 0 pass, 1 failure, 2 bad arguments, 130 interrupted. 1 also when the
  document could not be written, or when the container's document could not be
  taken although its run was green.
- A timed out step ends even when its process cannot be killed: after 10 s the
  replay gives up on its exit, records `timeout`, and tries again with the other
  children before it finishes.
- SIGINT and SIGTERM publish `verdict: "interrupted", complete: false`: finished
  steps keep their status, running leaves are `interrupted`, the others
  `skipped`. Nothing new starts; the running children are stopped and waited for,
  10 s at most, before their logs are read, and an owned temp folder is then
  reduced to the logs. A second signal exits at once, without a document.
  SIGKILL, a machine stop or Windows ending the process from outside publish
  nothing: an absent document is an unattributable result.
- With `--docker`, the container writes its own document to `/out`. The host takes
  it whole or not at all: unknown or repeated ids, a failure on anything but a
  red, timed out or interrupted step without substeps, a file that is not a
  normalised repository path, a parent its substeps contradict (green over a red
  one, skipped over one that ran, red over green ones only while the document
  says `complete`), an interrupted step or a verdict the steps contradict refuse
  it.
  It then rewrites ids and log paths. A missing or refused document, a log that
  was not copied, or an exit code that contradicts it makes the result incomplete.
  Nothing is rebuilt from the container's text.

## Consumer

`dokimasia gate` reads this document for the step of `dokimasia.toml` marked
`report = "ci-replay-json"`, which passes `--json {work}/ci-replay.json` and
`CI_REPLAY_TMP={work}/ci-replay`, both in the run's work folder. It reruns a
named failing file alone, on the base commit too when the failure repeats, and
assigns the class itself.

## Not yet qualified

- End to end on the consumer side over the full workflow of this repository.
  The classes of `dokimasia gate` were observed with this producer over a
  workflow reduced to a few witness files.
- The `--docker` branch is covered by injected dependencies. A real gate run of
  it is still to be run.

## Red in a group, green alone

The replay reports what ran. A test that is red beside another file and green
alone keeps the same `file` and `name` in both documents and gets no class such as
`flaky` or `regression`: that is the consumer's decision.
`tests/fixtures/ci-replay/order-grouped.expected.json` and
`order-isolated.expected.json` are the two documents, produced by
`bun scripts/ci-replay.ts --split 1 --json <file>` over `p1.test.ts` (sets a
global) and `p2.test.ts` (expects it unset), then over `p2.test.ts` alone, with
bun 1.4.5. The test that produces them fails as inconclusive when the order in the
log is not `p1`, `p2`; exit codes are 1 then 0, and `logs` are reduced to their
file names.
