// broker.ts serves at import time, so no test can run its transactions by name: the source is read.
// A deferred transaction that reads before it writes gets SQLITE_BUSY at once beside another writer.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { extractBracedBody } from "./_braced-body.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const MENTION = /\.transaction\b|\[\s*["'`]transaction["'`]\s*\]/;

/** Every place allowed to name `.transaction`, by its own source line. */
const SANCTIONED: Record<string, readonly string[]> = {
  "broker.ts": [
    // The body of writeTx, which opens with .immediate.
    "return db.transaction(body).immediate;",
    // The export only reads: taking the write lock would make it wait for writers.
    "const read = db.transaction((): RoadmapExportResponse => {",
  ],
  "shared/roadmap-context-document-cas.ts": ["const replace = db.transaction((write: RoadmapContextDocumentCasWrite): boolean => {"],
  "shared/roadmap-dispatch-atomic.ts": [
    "const transact = deps.db.transaction((): AtomicDispatchHttp => {",
    // Runs inside `transact`, so it is a savepoint under its lock.
    "const effects = deps.db.transaction((): AtomicDispatchOutcome => {",
  ],
};

/** Where each shared transaction takes the write lock, and the call that would open it deferred. */
const SHARED_LOCKS: Record<string, { lock: string; deferredCall: RegExp }> = {
  "shared/roadmap-context-document-cas.ts": { lock: "replace: replace.immediate,", deferredCall: /(?<!\.)\breplace\(/ },
  "shared/roadmap-dispatch-atomic.ts": { lock: "const http = transact.immediate();", deferredCall: /(?<!\.)\btransact\(\)/ },
};

const sourceOf = (file: string): string => readFileSync(join(REPO_ROOT, file), "utf8");

const linesOf = (file: string): string[] =>
  sourceOf(file)
    .split("\n")
    .map((line) => line.trim());

/** The body of the function whose opening line, ending in `{`, is `opening`. */
function bodyOf(source: string, opening: string): string {
  const at = source.indexOf(opening);
  if (at === -1) throw new Error(`no longer in the source: ${opening}`);
  return extractBracedBody(source, at + opening.length - 1, true);
}

const sharedFiles = (): string[] =>
  readdirSync(join(REPO_ROOT, "shared"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => relative(REPO_ROOT, join(REPO_ROOT, "shared", name)).split(sep).join("/"));

test("every transaction of the broker database that writes takes the write lock at BEGIN", () => {
  const found: Record<string, string[]> = {};
  for (const file of ["broker.ts", ...sharedFiles()]) {
    const lines = linesOf(file).filter((line) => MENTION.test(line));
    if (lines.length > 0) found[file] = lines;
  }
  expect(found, "open a writing transaction with writeTx (broker.ts), or take .immediate and list it here").toEqual(
    SANCTIONED as Record<string, string[]>
  );
  for (const [file, { lock, deferredCall }] of Object.entries(SHARED_LOCKS)) {
    expect(linesOf(file), `${file} no longer takes the write lock of its transaction at BEGIN`).toContain(lock);
    const [opening] = SANCTIONED[file]!;
    const source = sourceOf(file);
    const afterDeclaration = source.slice(source.indexOf(opening!) + opening!.length);
    expect(afterDeclaration.match(deferredCall), `${file} also opens that transaction deferred`).toBeNull();
  }
});

test("the read-only export, left deferred, writes nothing", () => {
  const body = bodyOf(sourceOf("broker.ts"), SANCTIONED["broker.ts"]![1]!);
  expect(body.match(/\.run\(|\b(INSERT|UPDATE|DELETE|REPLACE)\b/g), "a deferred transaction that writes is refused beside another writer").toBeNull();
});
