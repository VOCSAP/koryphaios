// The sibling temp file every JSON store in desktop/src/main writes through.
// Two properties are load-bearing and neither is visible from a caller: the
// temp name is unique per process AND per call (a shared `<file>.tmp` is a
// second window's write buffer, and whoever renames last publishes whatever
// the other one had written into it), and a failed write takes its own temp
// file with it instead of piling one up per attempt.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonOr, tempFileName, writeFileAtomic } from "../desktop/src/main/atomic-write.ts";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-atomic-"));
  dirs.push(d);
  return d;
}

test("the temp name carries this process' pid and a per-call random suffix", () => {
  const file = join(freshDir(), "state.json");
  const names = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const tmp = tempFileName(file);
    expect(tmp.startsWith(`${file}.${process.pid}.`)).toBe(true);
    expect(tmp.endsWith(".tmp")).toBe(true);
    names.add(tmp);
  }
  // 50 distinct names out of 50 calls: a constant suffix (or one derived from
  // the pid alone) would collapse this set to 1 and let a second call of the
  // same process adopt a previous, interrupted write's buffer.
  expect(names.size).toBe(50);
});

test("the temp name is a SIBLING of the target, so the rename stays on one filesystem", () => {
  // A temp file placed in os.tmpdir() would make renameSync fail with EXDEV
  // whenever the target lives on another mount -- the atomicity would be lost
  // exactly on the machines where it is hardest to notice.
  const file = join(freshDir(), "state.json");
  expect(tempFileName(file).startsWith(`${file}.`)).toBe(true);
});

test("a successful write replaces the file and leaves nothing else in the directory", () => {
  const dir = freshDir();
  const file = join(dir, "state.json");
  writeFileSync(file, "old", "utf-8");
  writeFileAtomic(file, "new");
  expect(readFileSync(file, "utf-8")).toBe("new");
  expect(readdirSync(dir)).toEqual(["state.json"]);
});

test("mode is applied to the temp file, so the published file is never briefly world-readable", () => {
  if (process.platform === "win32") return; // POSIX mode bits only
  const file = join(freshDir(), "secret.json");
  writeFileAtomic(file, "{}", { mode: 0o600 });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

function reportedWhile(read: () => unknown): { value: unknown; scopes: string[] } {
  const scopes: string[] = [];
  onDeckError((scope) => scopes.push(scope));
  try {
    return { value: read(), scopes };
  } finally {
    onDeckError(() => {});
  }
}

test("a stored file that is absent or parses is read in silence", () => {
  const dir = freshDir();
  const file = join(dir, "state.json");
  expect(reportedWhile(() => readJsonOr(file, { fallback: true }))).toEqual({ value: { fallback: true }, scopes: [] });
  writeFileSync(file, '{"stored":1}', "utf-8");
  expect(reportedWhile(() => readJsonOr(file, { fallback: true }))).toEqual({ value: { stored: 1 }, scopes: [] });
});

test.each<[string, (file: string) => void]>([
  ["torn", (file) => writeFileSync(file, '{"stored":', "utf-8")],
  ["not a file", (file) => mkdirSync(file)],
])("a stored file that is %s yields the fallback and is reported once", (_name, lay) => {
  const file = join(freshDir(), "state.json");
  lay(file);
  expect(reportedWhile(() => readJsonOr(file, "fallback"))).toEqual({ value: "fallback", scopes: ["store"] });
});

function tracedWhile(dir: string, read: () => unknown): string {
  initDeckLog(join(dir, "logs"));
  const journal: string[] = [];
  onDeckError((_scope, text) => journal.push(text));
  try {
    read();
    return `${journal.join("\n")}\n${readFileSync(join(dir, "logs", "main.log"), "utf-8")}`;
  } finally {
    onDeckError(() => {});
  }
}

test("the trace of a torn file names the failure and quotes none of its content", () => {
  const dir = freshDir();
  const file = join(dir, "config.json");
  writeFileSync(file, '{"token":SECRET-CANARY', "utf-8");
  const traced = tracedWhile(dir, () => readJsonOr(file, {}));
  expect(traced).toContain("SyntaxError");
  expect(traced).not.toContain("SECRET");
});

test("the trace of a file that cannot be read keeps the error code", () => {
  const dir = freshDir();
  const file = join(dir, "config.json");
  mkdirSync(file);
  expect(tracedWhile(dir, () => readJsonOr(file, {}))).toContain("EISDIR");
});

test("a failed write removes its own temp file and rethrows the original failure", () => {
  // renameSync onto an existing DIRECTORY fails: the write itself succeeded,
  // so this exercises the path where a temp file really exists at the moment
  // the error is raised.
  const dir = freshDir();
  const target = join(dir, "state.json");
  mkdirSync(target);
  mkdirSync(join(target, "occupied"));
  expect(() => writeFileAtomic(target, "new")).toThrow();
  // Only the directory remains: no `state.json.<pid>.<rand>.tmp` residue.
  expect(readdirSync(dir)).toEqual(["state.json"]);
  expect(existsSync(join(target, "occupied"))).toBe(true);
});
