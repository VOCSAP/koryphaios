// Pure: no I/O.

export type ReplayVerdict = "pass" | "fail" | "interrupted";
export type ReplayStepStatus = "pass" | "fail" | "timeout" | "skipped" | "interrupted";

export interface ReplayStep {
  id: string;
  name: string;
  status: ReplayStepStatus;
  logs: string[];
  substeps: ReplayStep[];
}

export interface ReplayFailure {
  step: string;
  file: string | null;
  name: string;
  error_lines: string[];
}

export interface CiReplayResultV1 {
  schema_version: 1;
  verdict: ReplayVerdict;
  complete: boolean;
  steps: ReplayStep[];
  failures: ReplayFailure[];
}

export type LogFailure = Omit<ReplayFailure, "step">;

export interface LogReading {
  failures: LogFailure[];
  complete: boolean;
  recaps: number;
  filesRan: number;
}

export interface ReadOptions {
  /** Folder of the step, relative to the repo root: bun prints headers relative to it. */
  cwd?: string;
  /** The files the process was given. A header naming any other one is rejected. */
  files?: readonly string[];
  /** The process was killed: the last, unterminated line proves nothing. */
  cutShort?: boolean;
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const DURATION_RE = / \[[0-9.]+m?s\]$/;
const ERROR_HEAD_RE = /^(?:error|[A-Za-z]*Error):/;
// What bun may print right after a result line; anything else continues a test name.
const BOUNDARY_RE = /^$|^::|^\((?:pass|fail|skip|todo)\) |^\s*\d+ \||^\s*\^|^(?:error|[A-Za-z]*Error):|^# |^-{10,}|^ *\d+ (?:pass|fail|skip|todo|errors?|tests?|expect\(\))|^Ran \d+|^bun test |^\[/;

function repoFile(header: string, opts: ReadOptions): string | null {
  const path = header.replace(/\\/g, "/");
  if (path === "" || /^(?:[A-Za-z]:|\/)/.test(path)) return null;
  const parts = `${(opts.cwd ?? "").replace(/\\/g, "/")}/${path}`.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) return null;
  const relative = parts.join("/");
  return opts.files && !opts.files.includes(relative) ? null : relative;
}

// Two error headers in one block cannot be told apart from a neighbour's error.
function errorLines(block: readonly string[]): string[] {
  const heads = block.flatMap((l, i) => (ERROR_HEAD_RE.test(l) ? [i] : []));
  if (heads.length !== 1) return [];
  const out: string[] = [];
  for (const line of block.slice(heads[0])) {
    if (/^\s+at /.test(line) || line.startsWith("::") || out.length === 5) break;
    if (line.trim() !== "") out.push(line);
  }
  return out;
}

// A result line without a duration is either a test too fast to be timed or the
// first line of a name that holds a newline.
function failName(lines: readonly string[], at: number): { name: string; last: number; intact: boolean } {
  const first = lines[at]!.slice("(fail) ".length);
  if (DURATION_RE.test(first)) return { name: first.replace(DURATION_RE, ""), last: at, intact: true };
  let end = at + 1;
  if (end >= lines.length || BOUNDARY_RE.test(lines[end]!)) return { name: first, last: at, intact: true };
  for (; end < lines.length && !BOUNDARY_RE.test(lines[end]!); end++) {
    if (DURATION_RE.test(lines[end]!)) return { name: [first, ...lines.slice(at + 1, end + 1)].join("\n").replace(DURATION_RE, ""), last: end, intact: true };
  }
  return { name: first, last: at, intact: false };
}

export function readBunLog(text: string, opts: ReadOptions = {}): LogReading {
  const lines = text.replace(ANSI_RE, "").split("\n");
  if (opts.cutShort) lines.pop();
  for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.replace(/\r$/, "");

  const reading: LogReading = { failures: [], complete: true, recaps: 0, filesRan: 0 };
  let file: string | null = null;
  let block: string[] = [];
  let here: LogFailure[] = [];
  let repeated: string[] = [];
  let inRepeat = false;
  let open = false;
  let failTotal: number | null = null;
  let errorTotal = 0;

  // The end-of-run list repeats the failures without their file; only an entry
  // with no primary occurrence left is a failure of its own.
  const flush = (): void => {
    const unmatched = [...repeated];
    for (const f of here) {
      const at = unmatched.indexOf(f.name);
      if (at >= 0) unmatched.splice(at, 1);
    }
    reading.failures.push(...here, ...unmatched.map((name) => ({ file: null, name, error_lines: [] })));
    here = [];
    repeated = [];
    inRepeat = false;
    open = false;
    failTotal = null;
    errorTotal = 0;
    file = null;
    block = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const group = line.match(/^::group::(.+):$/);
    const count = line.match(/^ *(\d+) (fail|errors?)$/);
    const ran = line.match(/^Ran \d+ tests? across (\d+) files?\./);
    if (group) {
      file = repoFile(group[1]!, opts);
      block = [];
      open = true;
    } else if (line.startsWith("::endgroup::")) {
      file = null;
      block = [];
    } else if (/^\d+ tests? failed:$/.test(line)) {
      inRepeat = true;
      file = null;
    } else if (line.startsWith("(fail) ")) {
      const { name, last, intact } = failName(lines, i);
      i = last;
      open = true;
      if (!intact) reading.complete = false;
      if (inRepeat) repeated.push(name);
      else here.push({ file, name, error_lines: errorLines(block) });
      block = [];
    } else if (/^\((?:pass|skip|todo)\) /.test(line)) {
      open = true;
      block = [];
    } else if (/^-{10,}$/.test(line)) {
      block = [];
    } else if (count) {
      if (count[2] === "fail") failTotal = Number(count[1]);
      else errorTotal = Number(count[1]);
    } else if (ran) {
      // bun counts its errors among the failures: any other total means a line was
      // lost, or a test printed one that looks like a result.
      if (failTotal === null || here.length !== failTotal - errorTotal) reading.complete = false;
      reading.recaps += 1;
      reading.filesRan += Number(ran[1]);
      flush();
    } else block.push(line);
  }
  if (open) {
    reading.complete = false;
    flush();
  }
  return reading;
}

interface Node {
  id: string;
  name: string;
  status: ReplayStepStatus;
  running: boolean;
  logs: string[];
  substeps: Node[];
}

// The tree is filled as the replay goes, so an interruption finds what finished,
// what was running and what never started.
export class ReplayRecord {
  private readonly roots: Node[] = [];
  private readonly nodes = new Map<string, Node>();
  private readonly failures: ReplayFailure[] = [];
  private complete = true;
  private interrupted = false;

  add(id: string, name: string, parent?: string): void {
    if (this.interrupted || this.nodes.has(id)) return;
    const node: Node = { id, name, status: "skipped", running: false, logs: [], substeps: [] };
    this.nodes.set(id, node);
    if (parent === undefined) this.roots.push(node);
    else this.node(parent).substeps.push(node);
  }

  start(id: string, logs: readonly string[] = []): void {
    if (this.interrupted) return;
    const node = this.node(id);
    node.running = true;
    for (const log of logs) if (!node.logs.includes(log)) node.logs.push(log);
  }

  /** For a node with substeps, `status` is the verdict of its own check. */
  finish(id: string, status: ReplayStepStatus, failures: readonly LogFailure[] = []): void {
    if (this.interrupted) return;
    const node = this.node(id);
    node.running = false;
    node.status = status;
    for (const f of failures) this.failures.push({ step: id, ...f });
  }

  incomplete(): void {
    this.complete = false;
  }

  /** Final: nothing recorded after it changes the document. */
  interrupt(): void {
    for (const node of this.nodes.values()) {
      if (!node.running) continue;
      node.running = false;
      node.status = "interrupted";
    }
    this.interrupted = true;
    this.complete = false;
  }

  /** A job threw: whatever it was running failed, and its collection is unknown. */
  crash(branch: string, name: string): void {
    if (this.interrupted) return;
    this.add(branch, name);
    let blamed = false;
    for (const node of this.nodes.values()) {
      if (!node.running || (node.id !== branch && !node.id.startsWith(`${branch}/`))) continue;
      node.running = false;
      node.status = "fail";
      if (node.id !== branch) blamed = true;
    }
    if (!blamed) {
      this.add(`${branch}/orchestrator`, "orchestrator", branch);
      this.finish(`${branch}/orchestrator`, "fail");
    }
    this.complete = false;
  }

  adopt(parent: string, steps: readonly ReplayStep[], failures: readonly ReplayFailure[]): void {
    if (this.interrupted) return;
    for (const step of steps) {
      this.add(step.id, step.name, parent);
      const node = this.node(step.id);
      node.status = step.status;
      node.logs = [...step.logs];
      this.adopt(step.id, step.substeps, []);
    }
    this.failures.push(...failures.map((f) => ({ ...f })));
  }

  document(exists: (path: string) => boolean): CiReplayResultV1 {
    let complete = this.complete;
    const order: string[] = [];
    const render = (node: Node): ReplayStep => {
      order.push(node.id);
      const logs = node.logs.filter((l) => exists(l));
      if (logs.length !== node.logs.length) complete = false;
      const substeps = node.substeps.map(render);
      let status = node.status;
      if (node.running) {
        status = "fail";
        complete = false;
      }
      if (substeps.length > 0 && status !== "interrupted") {
        if (substeps.some((s) => s.status === "interrupted")) status = "interrupted";
        else if (status === "fail" || substeps.some((s) => s.status === "fail" || s.status === "timeout")) status = "fail";
        else status = substeps.every((s) => s.status === "skipped") ? "skipped" : "pass";
      }
      return { id: node.id, name: node.name, status, logs, substeps };
    };
    const steps = this.roots.map(render);
    // Bins finish in any order; the document lists their failures in tree order.
    const failures = [...this.failures].sort((a, b) => order.indexOf(a.step) - order.indexOf(b.step));
    const green = complete && steps.every((s) => s.status === "pass" || s.status === "skipped");
    return { schema_version: 1, verdict: this.interrupted ? "interrupted" : green ? "pass" : "fail", complete, steps, failures };
  }

  private node(id: string): Node {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`unknown replay step ${id}`);
    return node;
  }
}

const STATUSES: ReadonlySet<unknown> = new Set(["pass", "fail", "timeout", "skipped", "interrupted"]);
const VERDICTS: ReadonlySet<unknown> = new Set(["pass", "fail", "interrupted"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function isStep(v: unknown): v is ReplayStep {
  return isObject(v) && typeof v.id === "string" && typeof v.name === "string" && STATUSES.has(v.status) && isStrings(v.logs) && Array.isArray(v.substeps) && v.substeps.every(isStep);
}

function isFailure(v: unknown): v is ReplayFailure {
  return isObject(v) && typeof v.step === "string" && typeof v.name === "string" && (v.file === null || typeof v.file === "string") && isStrings(v.error_lines) && v.error_lines.length <= 5;
}

// The ids a container's own run can mint: none can take the place of a host node.
const CHILD_ID_RE = /^native\/build\/(?:toolchain|tracked-files|orchestrator|step\/\d+(?:\/bin\/\d+)?)$/;
const GREEN: ReadonlySet<ReplayStepStatus> = new Set(["pass", "skipped"]);
const RED: ReadonlySet<ReplayStepStatus> = new Set(["fail", "timeout", "interrupted"]);

const isRepoPath = (path: string): boolean => !path.includes("\\") && !/^(?:[A-Za-z]:|\/)/.test(path) && path.split("/").every((p) => p !== "" && p !== "." && p !== "..");

// Taken whole or not at all: one incoherence makes every attribution in it suspect.
function isCoherent(doc: CiReplayResultV1): boolean {
  const [root, ...others] = doc.steps;
  if (!root || others.length > 0 || root.id !== "native/build") return false;
  const ids = new Set([root.id]);
  const leaves = new Map<string, ReplayStepStatus>();
  let green = true;
  const visit = (step: ReplayStep): boolean => {
    if (step.status === "interrupted" && doc.verdict !== "interrupted") return false;
    green &&= GREEN.has(step.status);
    if (step.substeps.length === 0) {
      if (step !== root) leaves.set(step.id, step.status);
      return true;
    }
    const below = step.substeps.map((s) => s.status);
    const allGreen = below.every((s) => GREEN.has(s));
    if (step.status === "pass" && !allGreen) return false;
    if (step.status === "skipped" && !below.every((s) => s === "skipped")) return false;
    // A parent whose own check fails leaves the collection incomplete: only then is it red over green steps.
    if (step.status === "fail" && doc.complete && allGreen) return false;
    return step.substeps.every((s) => {
      if (ids.has(s.id) || !CHILD_ID_RE.test(s.id) || !s.id.startsWith(`${step.id}/`)) return false;
      ids.add(s.id);
      return visit(s);
    });
  };
  if (!visit(root)) return false;
  if (doc.verdict === "interrupted" ? doc.complete : (doc.verdict === "pass") !== (doc.complete && green)) return false;
  return doc.failures.every((f) => {
    const status = leaves.get(f.step);
    return status !== undefined && RED.has(status) && (f.file === null || isRepoPath(f.file));
  });
}

export function parseResult(text: string): CiReplayResultV1 | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(doc) || doc.schema_version !== 1 || !VERDICTS.has(doc.verdict) || typeof doc.complete !== "boolean") return null;
  if (!Array.isArray(doc.steps) || !doc.steps.every(isStep) || !Array.isArray(doc.failures) || !doc.failures.every(isFailure)) return null;
  const result = doc as unknown as CiReplayResultV1;
  return isCoherent(result) ? result : null;
}

export interface Rebased {
  steps: ReplayStep[];
  failures: ReplayFailure[];
  complete: boolean;
}

// The container names its branch like a native run and its logs by its own paths.
export function rebaseChild(child: CiReplayResultV1, mapLog: (path: string) => string | null): Rebased {
  let complete = child.complete;
  const rebase = (id: string): string => id.replace(/^native\/build(?=\/|$)/, "docker/build");
  const step = (s: ReplayStep): ReplayStep => {
    const logs = s.logs.flatMap((l) => mapLog(l) ?? []);
    if (logs.length !== s.logs.length) complete = false;
    return { id: rebase(s.id), name: s.name, status: s.status, logs, substeps: s.substeps.map(step) };
  };
  const branch = child.steps.find((s) => s.id === "native/build");
  if (!branch) complete = false;
  const steps = (branch?.substeps ?? []).map(step);
  const failures = child.failures.map((f) => ({ ...f, step: rebase(f.step) }));
  return { steps, failures, complete };
}
