import { test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  utimesSync,
  existsSync,
} from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import {
  createJournalWriter,
  createPersistentJournal,
  createRollingLogger,
  initDeckLog,
  logWarn,
  onDeckError,
  registerRendererErrorDoor,
  reportError,
} from "../desktop/src/main/log";
import { Journal } from "../desktop/src/main/journal";
import { fetchPendingApprovals } from "../desktop/src/main/approval-service";
import { readContextTransactionResponse } from "../desktop/src/main/broker-client";
import { listRoadmap } from "../desktop/src/main/roadmap-service";
import { deriveOperatorId, generateCredential } from "../shared/approval";
import { BUILT_MESSAGES, builtMessages, compareForms } from "./_report-forms";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cp-decklog-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const fixedNow = () => new Date("2026-07-19T10:00:00.000Z");

test("rolling logger writes leveled lines and rotates at maxBytes", () => {
  const log = createRollingLogger({
    dir,
    name: "main",
    maxBytes: 150,
    maxFiles: 2,
    mirrorToConsole: false,
    now: fixedNow,
  });
  log.error("[scope] boom", new Error("cause"));
  for (let i = 0; i < 20; i++) log.info(`entry-${i}`);

  const files = readdirSync(dir).sort();
  expect(files).toEqual(["main.log", "main.log.1"]);
  expect(readFileSync(join(dir, "main.log"), "utf-8")).toContain("entry-19");
});

test("journal writers persist entries immediately in distinct run files", () => {
  const first = createJournalWriter({ dir, now: fixedNow });
  const second = createJournalWriter({ dir, now: fixedNow });

  first.write({ id: 1, at: fixedNow().getTime(), kind: "quota", text: "session limited" });
  first.write({ id: 2, at: fixedNow().getTime(), kind: "session", text: "session resumed" });
  second.write({ id: 1, at: fixedNow().getTime(), kind: "session", text: "session spawned" });

  const firstText = readFileSync(first.file, "utf-8");
  expect(first.file).not.toBe(second.file);
  expect(firstText).toContain("[quota] session limited");
  expect(firstText.indexOf("[quota] session limited")).toBeLessThan(firstText.indexOf("[session] session resumed"));
  expect(readFileSync(second.file, "utf-8")).toContain("[session] session spawned");
});

test("persistent journal writes each added entry to disk", () => {
  const journal = createPersistentJournal({
    dir,
    now: fixedNow,
    entryNow: () => fixedNow().getTime(),
  });

  journal.add("quota", "session limited");

  const file = readdirSync(dir).find((entry) => entry.startsWith("journal-"));
  expect(file).toBeDefined();
  expect(readFileSync(join(dir, file!), "utf-8")).toContain("[quota] session limited");
});

test("persistent journal writes agent text as one physical line", () => {
  const journal = createPersistentJournal({
    dir,
    now: fixedNow,
    entryNow: () => fixedNow().getTime(),
  });
  const unsafe = `title${String.fromCharCode(13, 10)}forged${String.fromCodePoint(0x2028)}line`

  journal.add("dispatch", unsafe);

  const file = readdirSync(dir).find((entry) => entry.startsWith("journal-"));
  const text = readFileSync(join(dir, file!), "utf-8");
  expect(text.split("\n").filter(Boolean)).toHaveLength(1);
  expect(text).toContain("[dispatch] title / forged / line");
});

test("journal writer rotates its run file and prunes expired runs", () => {
  const stale = join(dir, "journal-old.log");
  writeFileSync(stale, "old run\n");
  const tenDaysAgo = (fixedNow().getTime() - 10 * 24 * 3600 * 1000) / 1000;
  utimesSync(stale, tenDaysAgo, tenDaysAgo);
  const writer = createJournalWriter({
    dir,
    maxBytes: 150,
    maxFiles: 2,
    now: fixedNow,
  });

  for (let i = 0; i < 20; i++) {
    writer.write({ id: i + 1, at: fixedNow().getTime(), kind: "session", text: `entry-${i}` });
  }

  const name = basename(writer.file);
  expect(readdirSync(dir).filter((entry) => entry === name || entry.startsWith(`${name}.`)).sort()).toEqual([
    name,
    `${name}.1`,
  ].sort());
  expect(existsSync(stale)).toBe(false);

  rmSync(writer.file);
  rmSync(`${writer.file}.1`);
  writer.write({ id: 21, at: fixedNow().getTime(), kind: "session", text: "recreated" });
  expect(readFileSync(writer.file, "utf-8")).toContain("[session] recreated");
  for (let i = 0; i < 20; i++) {
    writer.write({ id: i + 22, at: fixedNow().getTime(), kind: "session", text: `recovered-${i}` });
  }
  expect(existsSync(`${writer.file}.1`)).toBe(true);
});

test("journal writer reports an unavailable target once through main.log", () => {
  const journalDir = join(dir, "journal-logs");
  const main = initDeckLog(dir);
  const writer = createJournalWriter({
    dir: journalDir,
    now: fixedNow,
    onWriteFailure: (file, error) => logWarn("journal", `cannot persist ${file}`, error),
  });
  rmSync(journalDir, { recursive: true, force: true });
  writeFileSync(journalDir, "occupied");

  writer.write({ id: 1, at: fixedNow().getTime(), kind: "error", text: "first" });
  writer.write({ id: 2, at: fixedNow().getTime(), kind: "error", text: "second" });

  const warnings = readFileSync(main.file, "utf-8").match(/cannot persist/g) ?? [];
  expect(warnings).toHaveLength(1);
});

test("journal writer reports prune and write failures independently through main.log", () => {
  const journalDir = join(dir, "occupied");
  const main = initDeckLog(dir);
  writeFileSync(journalDir, "occupied");
  const writer = createJournalWriter({
    dir: journalDir,
    now: fixedNow,
    onWriteFailure: (file, error) => logWarn("journal", `cannot persist ${file}`, error),
  });

  writer.write({ id: 1, at: fixedNow().getTime(), kind: "error", text: "first" });
  writer.write({ id: 2, at: fixedNow().getTime(), kind: "error", text: "second" });

  const warnings = readFileSync(main.file, "utf-8").match(/cannot persist/g) ?? [];
  expect(warnings).toHaveLength(2);
});

test("a reported message starts a single main.log entry and carries no raw control character", () => {
  const esc = String.fromCharCode(27);
  const c1 = String.fromCharCode(0x9b);
  const cr = String.fromCharCode(13);
  const main = initDeckLog(dir);

  reportError("renderer:x", `boom\n2026-10-20T00:00:00.000Z ERROR [x] forged${esc}[31m${c1}${cr}end`);

  const text = readFileSync(main.file, "utf-8");
  expect(text.match(/^\d{4}-\d\d-\d\dT/gm)).toHaveLength(1);
  expect(text).toContain("[renderer:x] boom\n\t2026-10-20T00:00:00.000Z ERROR [x] forged\\x1b[31m\\x9b\n\tend\n");
  for (const byte of [esc, c1, cr]) expect(text).not.toContain(byte);
});

test("a secret split by a line break or a control character is redacted in main.log", () => {
  const esc = String.fromCharCode(27);
  const soh = String.fromCharCode(1);
  const cr = String.fromCharCode(13);
  const passwordName = ["pass", "word"].join("");
  const main = initDeckLog(dir);

  reportError("renderer:x", `${passwordName}=hunter\n2secretTail`);
  reportError("renderer:x", `Bearer abcdefgh${esc}ijklmnopqrstuvwx`);
  reportError("renderer:x", `sk-abcdefghij${soh}klmnopqrstuvwx`);
  reportError("renderer:x", `ghp_${"A".repeat(10)}${cr}${"B".repeat(20)}`);

  const text = readFileSync(main.file, "utf-8");
  for (const piece of ["hunter", "secretTail", "ijklmnop", "abcdefghij", "klmnop", "AAAAAAAAAA", "BBBBBBBBBB"]) {
    expect(text, `piece ${piece} of a split secret left in clear in main.log`).not.toContain(piece);
  }
});

test("a line cut at the logged cap never ends inside an escape", () => {
  const esc = String.fromCharCode(27);
  const log = createRollingLogger({ dir, name: "main", mirrorToConsole: false, now: fixedNow });
  log.info(esc.repeat(9000));
  const line = readFileSync(log.file, "utf-8").trimEnd();
  expect(line.length).toBeLessThanOrEqual(8192);
  expect(line).toEndWith("\\x1b");
  expect(line).not.toContain(esc);
});

test("the rolling logger keeps a tab and turns a line break into an indented continuation", () => {
  const log = createRollingLogger({ dir, name: "serve", mirrorToConsole: false, now: fixedNow });
  log.info("a\nb\tc");
  expect(readFileSync(log.file, "utf-8")).toBe("2026-07-19T10:00:00.000Z INFO  a\n\tb\tc\n");
});

test("main.log never carries a value from a reported error message, stack or context", () => {
  const tails = ["Q7vX2mR9kL4pW8nZ3cT6", "H5jN1bF8sD3gY6uE0aK9"];
  const anthropicKey = ["sk", "ant", "api03", tails[0]].join("-");
  const main = initDeckLog(dir);

  reportError("graph", `inference with Bearer ${tails[1]} failed`, new Error(`provider rejected ${anthropicKey}`));
  logWarn("graph", "provider config", { apiKey: tails[1] });

  const text = readFileSync(main.file, "utf-8");
  expect(text).toContain("provider rejected [redacted]");
  expect(text).toMatch(/\n\s+at /);
  for (const tail of tails) expect(text, `value ${tail} left in clear in main.log`).not.toContain(tail);
});

const BROKER_WORDS = "broker words about /srv/claude-peers/broker.db";

async function reportedBySinks(produce: () => unknown) {
  const main = initDeckLog(dir);
  const journal = new Journal();
  onDeckError((scope, text) => void journal.add("error", `[${scope}] ${text}`));
  let error: unknown;
  try {
    await produce();
  } catch (e) {
    error = e;
  }
  expect(error, "the producer did not throw").toBeDefined();
  reportError("probe", "it failed", error);
  onDeckError(() => {});
  return { journal: journal.list().map((e) => e.text), log: readFileSync(main.file, "utf-8"), error };
}

async function readRoadmapFrom(answer: () => Response): Promise<unknown> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  try {
    return await listRoadmap({ url: `http://127.0.0.1:${server.port}`, token: null }, "k", {});
  } finally {
    server.stop(true);
  }
}

const refusal = (status: number) => Response.json({ error: BROKER_WORDS }, { status });

function readApprovals(): Promise<unknown> {
  const cred = generateCredential();
  return fetchPendingApprovals({
    endpoint: { url: "http://127.0.0.1:1", token: null },
    identity: { ...cred, operatorId: deriveOperatorId(cred.publicKey), osUserHash: "u" },
    projectKey: "k",
    fetchImpl: (async () => new Response(BROKER_WORDS, { status: 503 })) as unknown as typeof fetch,
  });
}

test.each<[string, number, () => unknown]>([
  ["a roadmap route", 409, () => readRoadmapFrom(() => refusal(409))],
  ["an approval route", 503, readApprovals],
  [
    "a context transaction",
    423,
    () => readContextTransactionResponse({ action: "reserve", depositId: "d", targetPeerId: "p" }, refusal(423)),
  ],
])("the refusal of %s reaches the journal as its status, and main.log with the broker's words", async (_name, status, produce) => {
  const seen = await reportedBySinks(produce);

  expect(seen.journal).toEqual([`[probe] it failed (HTTP ${status}), detail in the Deck log file`]);
  expect(seen.log).toContain(BROKER_WORDS);
});

test("an answer that is not JSON reaches the journal without the parser's message", async () => {
  const seen = await reportedBySinks(() => readRoadmapFrom(() => new Response(`<html>${BROKER_WORDS}`)));

  expect(seen.error).toBeInstanceOf(SyntaxError);
  expect(seen.journal).toEqual(["[probe] it failed (unreadable JSON), detail in the Deck log file"]);
  expect(seen.log).toContain((seen.error as SyntaxError).message);
});

test.each<[string, unknown, string]>([
  ["an ordinary error worded like a refusal", new Error("roadmap request failed: 500"), ": roadmap request failed: 500"],
  ["a string", "exit code 1", ": exit code 1"],
])("the journal keeps the message of %s", async (_name, thrown, detail) => {
  const seen = await reportedBySinks(() => Promise.reject(thrown));

  expect(seen.journal).toEqual([`[probe] it failed${detail}`]);
});

const door: Array<[string, (e: unknown, ...args: unknown[]) => unknown]> = [];
registerRendererErrorDoor((channel, fn) => void door.push([channel, fn]));

function rendererSeen(scope: unknown, message: unknown) {
  const main = initDeckLog(dir);
  const journal = new Journal();
  onDeckError((s, text) => void journal.add("error", `[${s}] ${text}`));
  door[0]![1]({}, scope, message);
  onDeckError(() => {});
  return { journal: journal.list().map((e) => e.text), log: readFileSync(main.file, "utf-8") };
}

test("the renderer error door answers app:report-error alone", () => {
  expect(door.map(([channel]) => channel)).toEqual(["app:report-error"]);
});

test("a renderer error reaches the journal as a fixed sentence, and main.log with the renderer's words", () => {
  const seen = rendererSeen("store", `roadmap upsert failed: ${BROKER_WORDS}`);

  expect(seen.journal).toEqual(["[renderer:store] renderer error, detail in the Deck log file"]);
  expect(seen.log).toContain(`[renderer:store] roadmap upsert failed: ${BROKER_WORDS}`);
});

test("the renderer's words are cut at 2000 characters in main.log", () => {
  const seen = rendererSeen("store", `${"a".repeat(2000)}TAIL`);

  expect(seen.log).toContain("a".repeat(2000));
  expect(seen.log).not.toContain("TAIL");
});

test.each<[string, unknown]>([
  ["a line break", "x\n2026-10-20T00:00:00.000Z ERROR [forged] y"],
  ["more than 40 characters", "s".repeat(41)],
  ["a space", "has space"],
  ["an empty string", ""],
  ["a value that is not a string", { toString: () => "store" }],
])("a renderer scope with %s is reported as renderer, in the journal and in main.log", (_name, scope) => {
  const seen = rendererSeen(scope, BROKER_WORDS);

  expect(seen.journal).toEqual(["[renderer] renderer error, detail in the Deck log file"]);
  expect(seen.log).toContain(`[renderer] ${BROKER_WORDS}`);
  expect(seen.log).not.toContain("[forged]");
});

test.each<[string, unknown, string]>([
  ["a number", 42, "42"],
  ["undefined", undefined, "undefined"],
  ["an empty string", "", ""],
])("a renderer message that is %s is logged as its text and still reaches the journal", (_name, message, text) => {
  const seen = rendererSeen("store", message);

  expect(seen.journal).toEqual(["[renderer:store] renderer error, detail in the Deck log file"]);
  expect(seen.log).toContain(`[renderer:store] ${text}`);
});

function formsUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf-8" })
    .filter((name) => /\.[cm]?tsx?$/.test(name))
    .flatMap((name) => builtMessages(name.split("\\").join("/"), readFileSync(join(root, name), "utf-8")));
}

const mainForms = () => formsUnder(join(import.meta.dir, "..", "desktop", "src", "main"));

test("every reportError message of the Deck main process built at run time is in the snapshot", () => {
  const { added, gone } = compareForms(mainForms(), BUILT_MESSAGES);

  expect(
    added,
    "A message built at run time can carry an error past the sink: pass the error as the third argument. A form joins BUILT_MESSAGES only with its reason in the commit body.",
  ).toEqual([]);
  expect(gone, "These forms left the sources: remove their lines from BUILT_MESSAGES.").toEqual([]);
});

test.each([
  "reportError('x', 'failed ' + String((e)))",
  "reportError('x', e.toString())",
  "reportError('x', `failed ${e as Error}`)",
  "const detail = e.message\nreportError('x', detail)",
  "reportError('x', formatError(e))",
  "deps.reportError?.(`failed: ${e}`, e)",
  "reportError\n('x', e.message)",
  "reportError /* c */ ('x', e.message)",
  "deps.reportError // c\n?. // d\n('x', e.message)",
])("%s is a form the snapshot does not hold", (source) => {
  const found = builtMessages("index.ts", source);

  expect(compareForms([...mainForms(), ...found], BUILT_MESSAGES).added).toEqual(found);
  expect(found).toHaveLength(1);
});

test("a built message is found in a file of every TypeScript extension, in a sub-folder too", () => {
  const names = ["a.ts", "b.tsx", "c.cts", "d.mts", "e.ctsx", "sub/f.mtsx"];
  mkdirSync(join(dir, "sub"));
  for (const name of [...names, "g.js", "h.json"]) writeFileSync(join(dir, name), "reportError('x', e.message)\n");

  expect(formsUnder(dir).sort()).toEqual(names.map((name) => `${name}: e.message`));
});

test("a form that leaves the sources, or one of two identical calls, is named", () => {
  expect(compareForms(["a.ts: m"], ["a.ts: m", "a.ts: m", "b.ts: m"])).toEqual({ added: [], gone: ["a.ts: m", "b.ts: m"] });
  expect(compareForms(["a.ts: m", "a.ts: m"], ["a.ts: m"])).toEqual({ added: ["a.ts: m"], gone: [] });
});

test.each([
  "reportError('x', 'a literal', error)",
  "reportError('x', `a ) template` + \" and, more\", new Error(e.message))",
  "deps.reportError('the whole thing failed', e)",
  "export function reportError(scope: string, message: string, error?: unknown): void {}",
])("%s builds no message at run time", (source) => {
  expect(builtMessages("x.ts", source)).toEqual([]);
});

test("a form keeps its entry across a reflow and a renamed error variable", () => {
  const written = builtMessages("x.ts", "reportError('x', `delete ${path} failed`, error)");

  expect(builtMessages("x.ts", "reportError(\r\n  'x',\r\n  `delete ${path} failed`,\r\n  failure\r\n)")).toEqual(written);
  expect(written).toEqual(["x.ts: `delete ${path} failed`"]);
});
