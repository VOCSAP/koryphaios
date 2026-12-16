// Layer 1 closes only the peer-to-peer axis: claiming an author matching an
// existing, non-sentinel peer row requires that peer's instance_token.
// The deck axis (by: 'deck') stays accepted here since the Deck holds no peer
// row or token, but a sentinel value presented as a claim is refused outright
// since sentinels are public exported constants.

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FIXTURE_OPERATOR,
  FIXTURE_OPERATOR_ID,
  startBroker,
  stopBroker,
  post,
  livePid,
  type TestBroker,
  openBrokerDb,
  createNamedLot,
  grantLotParticipant,
  groupId,
  lotExecutionRow,
  mintRunCredential,
  registerAttestedInstance,
  seedLotExecution,
  sha256Hex,
  type NamedLot,
  type RunCredential,
} from "./_helper.ts";
import ts from "typescript6";
import * as sharedTypes from "../shared/types.ts";
import type { RegisterResponse, RoadmapItem } from "../shared/types.ts";
import { createPrivateKey, sign } from "node:crypto";
import {
  buildAuthProof,
  canonicalize,
  deriveInstanceRef,
  deriveOperatorId,
  deriveTokenId,
  generateCredential,
} from "../shared/approval.ts";

let broker: TestBroker;

const OTHER_OPERATOR = generateCredential();

beforeAll(async () => {
  broker = await startBroker({}, { trustedOperators: [FIXTURE_OPERATOR.publicKey, OTHER_OPERATOR.publicKey] });
});

afterAll(async () => {
  await stopBroker(broker);
});

const PK = "github.com/vocsap/author-auth-repo";

type UpsertRes = { item: RoadmapItem; error?: string };

interface Registered {
  peerId: string;
  token: string;
}

async function register(cwd: string): Promise<Registered> {
  const res = await post<RegisterResponse>(`${broker.url}/register`, {
    pid: livePid(),
    cwd,
    git_root: null,
    tty: null,
    summary: "",
    host: "test-host",
    client_pid: livePid(),
    project_key: PK,
    group_id: "default",
    group_secret_hash: null,
  });
  expect(res.status).toBe(200);
  return { peerId: res.body.peer_id, token: res.body.instance_token };
}

async function upsert(body: Record<string, unknown>) {
  return post<UpsertRes>(`${broker.url}/roadmap/upsert`, { project_key: PK, ...body });
}

/** Seed an item owned by nobody in particular (unregistered author, allowed). */
async function seed(title: string): Promise<RoadmapItem> {
  const res = await upsert({ by: "unregistered-fixture", title });
  expect(res.status).toBe(200);
  return res.body.item;
}

function isClientRefusal(status: number): boolean {
  return status >= 400 && status < 500;
}

// ---------------------------------------------------------------------------
// The impersonation the fix must close
// ---------------------------------------------------------------------------

test("a write claiming a REGISTERED peer's identity without its token is refused", async () => {
  const alice = await register("/work/alice");
  const item = await seed("alice's item");

  // No instance_token at all, but the author names a real peer row.
  const forged = await upsert({ id: item.id, by: alice.peerId, description: "forged" });

  expect(isClientRefusal(forged.status)).toBe(true);
  expect(String(forged.body.error ?? "")).toMatch(/token|author|prove|identit/i);
});

test("card ad6aa6ed: a REGISTERED peer's identity in a DIFFERENT case still requires its token", async () => {
  // Before the storage-normalization fix this was 200 (the case-varied claim
  // never matched the peer_id lookup, so it fell through as an unregistered,
  // unprovable author instead of being recognized as an existing peer).
  const frank = await register("/work/frank");
  const item = await seed("frank's item, case-variant target");

  const forged = await upsert({ id: item.id, by: frank.peerId.toUpperCase(), description: "forged via case" });

  expect(isClientRefusal(forged.status)).toBe(true);
  expect(String(forged.body.error ?? "")).toMatch(/token|author|prove|identit/i);
});

test("the persisted author comes from the token, not from the body's `by`", async () => {
  const alice = await register("/work/alice-2");
  const bob = await register("/work/bob-2");
  const item = await seed("attributed item");

  // Bob authenticates honestly but claims to be Alice.
  const res = await upsert({
    id: item.id,
    by: alice.peerId,
    instance_token: bob.token,
    description: "written by bob",
  });

  expect(res.status).toBe(200);
  expect(res.body.item.updated_by).toBe(bob.peerId);
  expect(res.body.item.updated_by).not.toBe(alice.peerId);
});

test("a sentinel instance_token is refused: the constants are PUBLIC", async () => {
  const item = await seed("sentinel target");

  for (const sentinel of [
    sharedTypes.DECK_INSTANCE_TOKEN,
    sharedTypes.OPERATOR_INSTANCE_TOKEN,
    "__anything__",
  ]) {
    const res = await upsert({
      id: item.id,
      by: "deck",
      instance_token: sentinel,
      description: `via ${sentinel}`,
    });
    expect(isClientRefusal(res.status)).toBe(true);
  }
});

test("a near-miss instance_token is refused rather than ignored", async () => {
  const dave = await register("/work/dave");
  const item = await seed("near-miss target");

  // Corrupt one character of a REAL token: proves the guard compares the whole
  // value instead of merely checking that the field is present and non-empty.
  const corrupted = `${dave.token.slice(0, -1)}${dave.token.endsWith("a") ? "b" : "a"}`;
  expect(corrupted).not.toBe(dave.token);

  const res = await upsert({
    id: item.id,
    by: dave.peerId,
    instance_token: corrupted,
    description: "x",
  });
  expect(isClientRefusal(res.status)).toBe(true);
});

test("force:true is refused without a proven caller", async () => {
  const alice = await register("/work/alice-force");
  const item = await seed("locked item");

  // Alice takes the work-lock, honestly.
  const lock = await upsert({
    id: item.id,
    by: alice.peerId,
    instance_token: alice.token,
    status: "in_progress",
  });
  expect(lock.status).toBe(200);
  expect(lock.body.item.locked).toBe(true);
  expect(lock.body.item.locked_by).toBe(alice.peerId);

  // An anonymous caller forces past the lock guard.
  const forced = await upsert({
    id: item.id,
    by: "drive-by",
    status: "planned",
    force: true,
  });
  expect(isClientRefusal(forced.status)).toBe(true);
});

test("archive is covered by the same rule as upsert", async () => {
  const alice = await register("/work/alice-archive");
  const item = await seed("archive target");

  const forged = await post<UpsertRes>(`${broker.url}/roadmap/archive`, {
    id: item.id,
    by: alice.peerId,
  });
  expect(isClientRefusal(forged.status)).toBe(true);
});

test("reorder is covered by the same rule as upsert", async () => {
  const alice = await register("/work/alice-reorder");
  const item = await seed("reorder target");

  const forged = await post<{ error?: string }>(`${broker.url}/roadmap/reorder`, {
    project_key: PK,
    by: alice.peerId,
    ids: [item.id],
  });
  expect(isClientRefusal(forged.status)).toBe(true);
});

// ---------------------------------------------------------------------------
// NEGATIVE CONTROLS -- what the fix must NOT break
// ---------------------------------------------------------------------------

test("an author matching no peer row stays accepted (cli.ts and fixtures)", async () => {
  const res = await upsert({ by: "some-unregistered-author", title: "still works" });
  expect(res.status).toBe(200);
  expect(res.body.item.created_by).toBe("some-unregistered-author");
});

// DECK_WRITE_ROUTES is checked against the actual set of resolveRoadmapAuthor
// call sites parsed from broker.ts, rather than trusted as the domain, so a new
// caller cannot silently go unguarded.

const DECK_WRITE_ROUTES = [
  { route: "/roadmap/upsert", body: (id: string) => ({ project_key: PK, id, description: "operator edit" }) },
  { route: "/roadmap/archive", body: (id: string) => ({ id }) },
  { route: "/roadmap/reorder", body: (id: string) => ({ project_key: PK, ids: [id], waves: [[id]] }) },
  {
    route: "/roadmap/import",
    body: (id: string) => ({
      project_key: PK,
      items: [{ id, kind: "feature", title: "imported by the deck" }],
    }),
  },
  // id is repurposed as peer_id for lock-park/lock-release: any non-empty
  // string works, since the author check's 401 fires before the array's
  // contents are read.
  { route: "/roadmap/lock-park", body: (id: string) => ({ project_key: PK, peer_ids: [id] }) },
  { route: "/roadmap/lock-release", body: (id: string) => ({ project_key: PK, peer_ids: [id] }) },
  { route: "/roadmap/append-context", body: (id: string) => ({ id, text: "appended by the deck" }) },
  {
    route: "/roadmap/context-document/deport",
    body: (id: string) => ({ id, project_key: PK, targets: ["body"] }),
  },
  // The operator arbitrating a replication conflict: an ordinary Deck write,
  // resolved through the same author gate. This broker is not a replica, so a
  // write that PASSES the gate is then refused 409 for the deployment -- which
  // is exactly what makes it usable as a positive control here: the author
  // check has to run first for that 409 to be reachable at all.
  {
    route: "/roadmap/sync/resolve",
    body: (id: string) => ({ id, choice: "local" }),
    signedStatus: 409,
  },
  // No real peer or card is needed: a signed empty intent passes the author gate
  // and is then refused 400 by the intent validation, which is unreachable before it.
  {
    route: "/roadmap/dispatch-atomic",
    body: () => ({ action: "resolve", intent: {} }),
    signedStatus: 400,
  },
  // A signed operator passes the author gate and is then told nobody processes
  // this lot, which only a resolved author can reach.
  {
    route: "/roadmap/lot/execution/grant",
    body: () => ({ project_key: PK, lot_id: "no-such-lot", to_peer_id: "nobody" }),
    signedStatus: 409,
  },
] as const;

/** Status a signed operator write earns on THIS broker; 200 unless stated. */
function signedStatusOf(entry: { signedStatus?: number }): number {
  return entry.signedStatus ?? 200;
}

/**
 * Matches resolveRoadmapAuthor(<any first arg>, '...'|"...") calls, so a call
 * site reached through an intermediate variable or either quote style is still
 * discovered.
 * Cannot see a call reached through a local alias of the function reference
 * itself; hasAliasOfResolveRoadmapAuthor covers that separately.
 */
function discoverRoadmapAuthorRoutes(source: string): string[] {
  const matches = [...source.matchAll(/resolveRoadmapAuthor\(\s*[^,]+\s*,\s*['"]([^'"]+)['"]\s*(?:,\s*[^)]*)?\)/g)];
  return matches.map((m) => m[1]).sort();
}

/**
 * Asserts no alias of resolveRoadmapAuthor exists (a bare reference assignment
 * or an `as` import alias), since a call reached through such an alias is
 * invisible to a call-site regex.
 */
function hasAliasOfResolveRoadmapAuthor(source: string): boolean {
  return /(?:=\s*resolveRoadmapAuthor\s*[;,)])|resolveRoadmapAuthor\s+as\s+\w+/.test(source);
}

function signedBody(
  payload: Record<string, unknown>,
  cred: { privateKey: string; publicKey: string },
  route?: string
): Record<string, unknown> {
  const body = { ...(route === undefined ? {} : { route }), ...payload, by: "deck", public_key: cred.publicKey };
  return {
    ...body,
    auth: buildAuthProof(cred.privateKey, body, {
      kind: "operator",
      operator_id: deriveOperatorId(cred.publicKey),
    }),
  };
}

test("DECK_WRITE_ROUTES matches every route broker.ts actually resolves an author for (parity, not enumeration)", () => {
  const broker = readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8");
  const discovered = discoverRoadmapAuthorRoutes(broker);

  // POSITIVE control: a detector that silently returns an empty (or trivial)
  // set would make the equality below vacuously informative about nothing --
  // this is what a broken regex looks like, and it must fail loudly instead
  // of passing by finding nothing to compare against.
  expect(discovered.length).toBeGreaterThanOrEqual(8);

  const declared = DECK_WRITE_ROUTES.map((r) => r.route).slice().sort();
  expect(declared).toEqual(discovered);
});

type SymbolCall = { caller: string; args: string[]; thirdIsFalse: boolean };

/**
 * Reads a source through its syntax tree. Around a watched name only two forms are read: a top-level
 * function declaration naming it, and a direct call made from the body of a top-level function declaration.
 * `typeof name` in a type position is allowed. Every other occurrence is reported with its line.
 */
function astScanner(source: string) {
  const file = ts.createSourceFile("broker.ts", source, ts.ScriptTarget.Latest, true);
  const parseErrors = (file as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics;
  if (parseErrors.length > 0) throw new Error(`broker.ts does not parse (${parseErrors.length} diagnostics): the guard reads nothing`);
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const topLevel = file.statements.filter(ts.isFunctionDeclaration);

  function symbol(name: string): { calls: SymbolCall[]; problems: string[] } {
    const calls: SymbolCall[] = [];
    const problems: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === name) {
        const parent = node.parent;
        if (ts.isFunctionDeclaration(parent) && parent.name === node) {
          // the declaration itself
        } else if (ts.isTypeQueryNode(parent)) {
          // `typeof name` in a type position
        } else if (ts.isCallExpression(parent) && parent.expression === node) {
          let holder: ts.Node = parent;
          while (holder !== file && !ts.isFunctionLike(holder)) holder = holder.parent;
          if (ts.isFunctionDeclaration(holder) && holder.parent === file && holder.name) {
            calls.push({
              caller: holder.name.text,
              args: parent.arguments.map((arg) => arg.getText(file)),
              thirdIsFalse: parent.arguments[2]?.kind === ts.SyntaxKind.FalseKeyword,
            });
          } else if (holder === file) {
            problems.push(`call of ${name} outside a function declaration at line ${lineOf(node)}`);
          } else {
            problems.push(
              `call of ${name} inside a ${ts.SyntaxKind[holder.kind]} at line ${lineOf(node)}: call it from a top-level function declaration`
            );
          }
        } else {
          problems.push(`alias or reference of ${name} at line ${lineOf(node)}: call it directly from a function declaration`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return { calls, problems };
  }

  /** Handlers that reach `roots` through any chain of helpers, each with the first route literal of its body. */
  function handlersReaching(roots: string[]): { handlers: string[]; problems: string[] } {
    const seen = new Set(roots);
    const queue = [...roots];
    const handlers = new Set<string>();
    const problems: string[] = [];
    while (queue.length > 0) {
      const found = symbol(queue.pop()!);
      problems.push(...found.problems);
      for (const { caller } of found.calls) {
        if (caller.startsWith("handle")) handlers.add(caller);
        else if (!seen.has(caller)) {
          seen.add(caller);
          queue.push(caller);
        }
      }
    }
    const routed = [...handlers].sort().map((handler) => {
      let route = "<no route literal>";
      const find = (node: ts.Node): void => {
        if (route !== "<no route literal>") return;
        if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.startsWith("/roadmap/")) route = node.text;
        else ts.forEachChild(node, find);
      };
      find(topLevel.find((fn) => fn.name?.text === handler)!);
      return `${handler} ${route}`;
    });
    return { handlers: routed, problems };
  }

  return { symbol, handlersReaching };
}

function differences(what: string, actual: string[], expected: string[], ifIntended: string): string[] {
  return [
    ...actual
      .filter((entry) => !expected.includes(entry))
      .map((entry) => `${what}: \`${entry}\` is new. Check ${ifIntended}, then add it to the expected list.`),
    ...expected
      .filter((entry) => !actual.includes(entry))
      .map((entry) => `${what}: \`${entry}\` is gone. Check its route is still bound some other way, then remove it from the expected list.`),
  ];
}

const LOT_DOOR_OPT_OUTS = [
  "handleRoadmapSyncResolve lotConflict",
  "resolveExecutionRequest true",
  "resolveLotWrite true",
];

// /roadmap/lot/execution/state is a read: its proof signs no route, and nothing is written.
const LOT_DOOR_HANDLERS = [
  "handleRoadmapImportLots /roadmap/import-lots",
  "handleRoadmapLotClose /roadmap/lot/close",
  "handleRoadmapLotCreate /roadmap/lot/create",
  "handleRoadmapLotExecutionClose /roadmap/lot/execution/close",
  "handleRoadmapLotExecutionConfirmBranch /roadmap/lot/execution/confirm-branch",
  "handleRoadmapLotExecutionRemoveSend /roadmap/lot/execution/remove-send",
  "handleRoadmapLotExecutionResume /roadmap/lot/execution/resume",
  "handleRoadmapLotExecutionState /roadmap/lot/execution/state",
  "handleRoadmapLotMove /roadmap/lot/move",
  "handleRoadmapLotOrder /roadmap/lot/order",
  "handleRoadmapLotRename /roadmap/lot/rename",
];

test("the only resolveRoadmapAuthor calls that skip the generic route binding are the lot doors, which bind route and broker themselves", () => {
  const { calls, problems } = astScanner(readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8")).symbol(
    "resolveRoadmapAuthor"
  );
  expect(calls.length).toBeGreaterThanOrEqual(8);
  const optOuts = calls
    .filter((call) => call.args.length > 2 && !call.thirdIsFalse)
    .map((call) => `${call.caller} ${call.args[2]}`)
    .sort();
  expect(optOuts.length).toBeGreaterThan(0);
  expect([
    ...problems,
    ...differences(
      "resolveRoadmapAuthor third argument",
      optOuts,
      LOT_DOOR_OPT_OUTS,
      "that the caller refuses an unbound proof itself (refuseUnboundLotWrite checks route and broker_id)"
    ),
  ]).toEqual([]);
});

test("the handlers that reach a lot opt-out through resolveLotWrite or resolveExecutionRequest are exactly the known lot doors", () => {
  const { handlers, problems } = astScanner(readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8")).handlersReaching([
    "resolveLotWrite",
    "resolveExecutionRequest",
  ]);
  expect(handlers.length).toBeGreaterThan(0);
  expect([
    ...problems,
    ...differences(
      "lot door",
      handlers,
      LOT_DOOR_HANDLERS,
      "that the handler binds route and broker_id (refuseUnboundLotWrite, directly or through resolveBoundLotWrite / resolveOperatorLotWrite)"
    ),
  ]).toEqual([]);
});

test("discoverRoadmapAuthorRoutes sees a new call site written through an intermediate variable, not just the literal identifier `body`", () => {
  const fixture = `
    const author = resolveRoadmapAuthor(body, "/roadmap/upsert");
    const b = body;
    const other = resolveRoadmapAuthor(b, "/roadmap/eighth-route");
    const third = resolveRoadmapAuthor(b, "/roadmap/ninth-route", lotDoorFlag);
  `;
  expect(discoverRoadmapAuthorRoutes(fixture)).toEqual([
    "/roadmap/eighth-route",
    "/roadmap/ninth-route",
    "/roadmap/upsert",
  ]);
});

test("discoverRoadmapAuthorRoutes sees a new call site written with single quotes, not just double quotes", () => {
  const fixture = `
    const author = resolveRoadmapAuthor(body, "/roadmap/upsert");
    const other = resolveRoadmapAuthor(body, '/roadmap/eighth-route');
  `;
  expect(discoverRoadmapAuthorRoutes(fixture)).toEqual(["/roadmap/eighth-route", "/roadmap/upsert"]);
});

test("discoverRoadmapAuthorRoutes still does not leak a decoy call-shaped mention living inside a // comment into an unrelated later call (bounded, not a full-file scan of one giant match)", () => {
  const fixture = `
    // example: resolveRoadmapAuthor(body, "/roadmap/documented-in-comment")
    const author = resolveRoadmapAuthor(body, "/roadmap/upsert");
  `;
  // The comment mention IS discovered (matchAll has no notion of comments) --
  // this is not a leak, it is the detector correctly seeing text that is
  // there. What matters is that it does NOT disappear, i.e. the mutation
  // that adds it stays loud rather than being silently absorbed.
  expect(discoverRoadmapAuthorRoutes(fixture)).toEqual(["/roadmap/documented-in-comment", "/roadmap/upsert"]);
});

test("a decoy call-shaped mention inside a // comment still turns the DECK_WRITE_ROUTES parity red after widening (re-verified, not assumed to still hold from before the regex change)", () => {
  const fixtureBroker = `
    function resolveRoadmapAuthor(body, route) { return { by: "x", proven: false }; }
    const a1 = resolveRoadmapAuthor(body, "/roadmap/upsert");
    const a2 = resolveRoadmapAuthor(body, "/roadmap/archive");
    const a3 = resolveRoadmapAuthor(body, "/roadmap/reorder");
    const a4 = resolveRoadmapAuthor(body, "/roadmap/import");
    const a5 = resolveRoadmapAuthor(body, "/roadmap/lock-park");
    const a6 = resolveRoadmapAuthor(body, "/roadmap/lock-release");
    const a7 = resolveRoadmapAuthor(body, "/roadmap/append-context");
    // decoy: resolveRoadmapAuthor(body, "/roadmap/example-in-comment")
  `;
  const discovered = discoverRoadmapAuthorRoutes(fixtureBroker);
  const declared = DECK_WRITE_ROUTES.map((r) => r.route).slice().sort();
  expect(declared).not.toEqual(discovered);
});

test("discoverRoadmapAuthorRoutes cannot see a call reached through a local alias of resolveRoadmapAuthor (structural limit, closed separately by hasAliasOfResolveRoadmapAuthor)", () => {
  const fixture = `
    const author = resolveRoadmapAuthor(body, "/roadmap/upsert");
    const resolveAuthor = resolveRoadmapAuthor;
    const other = resolveAuthor(body, "/roadmap/eighth-route");
  `;
  expect(discoverRoadmapAuthorRoutes(fixture)).toEqual(["/roadmap/upsert"]);
  expect(hasAliasOfResolveRoadmapAuthor(fixture)).toBe(true);
});

test("hasAliasOfResolveRoadmapAuthor is false against the REAL broker.ts today (no alias exists, so this assertion is a live floor, not a fixture-only claim)", () => {
  const broker = readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8");
  expect(hasAliasOfResolveRoadmapAuthor(broker)).toBe(false);
});

test("hasAliasOfResolveRoadmapAuthor does not mistake the function's own definition line for an alias", () => {
  const fixture = `function resolveRoadmapAuthor(body, route) { return { by: "x", proven: false }; }`;
  expect(hasAliasOfResolveRoadmapAuthor(fixture)).toBe(false);
});

test("hasAliasOfResolveRoadmapAuthor catches an import-alias form too (defensive: the function is locally defined today, not imported, but the check does not assume that stays true forever)", () => {
  const fixture = `import { resolveRoadmapAuthor as resolveAuthor } from "./roadmap-helpers";`;
  expect(hasAliasOfResolveRoadmapAuthor(fixture)).toBe(true);
});

test("layer 2: an UNSIGNED by:'deck' write is refused on every route that resolves an author", async () => {
  for (const { route, body } of DECK_WRITE_ROUTES) {
    const item = await seed(`deck target for ${route}`);
    const res = await post<{ error?: string }>(`${broker.url}${route}`, {
      ...body(item.id),
      by: "deck",
    });
    expect({ route, status: res.status }).toEqual({ route, status: 401 });
    // /roadmap/lock-park and /roadmap/lock-release accept no instance_token at
    // all, so no peer row is ever resolvable and they are operator-only by
    // construction; unlike the other five routes here they fail via a second
    // gate (403) rather than the 401 asserted for those.
    expect(res.body.error ?? "").toContain("sign the write with the operator credential");
  }
});

test("layer 2: the SAME writes signed with the operator credential are accepted", async () => {
  // Positive control, and it is what makes the refusals above mean something:
  // only the proof differs, so a red here would say the routes are broken for
  // everyone rather than closed for the unsigned.
  const cred = FIXTURE_OPERATOR;
  for (const entry of DECK_WRITE_ROUTES) {
    const { route, body } = entry;
    const item = await seed(`signed deck target for ${route}`);
    if (route === "/roadmap/context-document/deport") {
      const context = await upsert({ id: item.id, by: "unregistered-fixture", context: "documentable context" });
      expect(context.status).toBe(200);
    }
    const res = await post<{ error?: string }>(
      `${broker.url}${route}`,
      signedBody(body(item.id), cred, route)
    );
    expect({ route, status: res.status }).toEqual({ route, status: signedStatusOf(entry) });
  }
});

describe("layer 2: an operator proof is good on the route it was signed for", () => {
  const routes = DECK_WRITE_ROUTES.map((entry) => entry.route);

  test.each(routes)("%s refuses a proof that names no route, or an empty one, and says what to update", async (route) => {
    const entry = DECK_WRITE_ROUTES.find((candidate) => candidate.route === route)!;
    for (const signedRoute of [undefined, ""]) {
      const item = await seed(`unrouted proof for ${route}`);
      const res = await post<{ error?: string }>(
        `${broker.url}${route}`,
        signedBody(entry.body(item.id), FIXTURE_OPERATOR, signedRoute)
      );
      expect({ route, signedRoute, status: res.status }).toEqual({ route, signedRoute, status: 400 });
      expect(res.body.error ?? "").toContain(`${route}: route is required`);
      expect(res.body.error ?? "").toContain("A Deck older than this broker");
    }
  });

  test.each(routes)("%s refuses a proof made for another route, and writes nothing", async (route) => {
    const entry = DECK_WRITE_ROUTES.find((candidate) => candidate.route === route)!;
    const other = routes[(routes.indexOf(route) + 1) % routes.length]!;
    const item = await seed(`proof of ${other} presented to ${route}`);
    const res = await post<{ error?: string }>(
      `${broker.url}${route}`,
      signedBody({ ...entry.body(item.id), description: "must not land" }, FIXTURE_OPERATOR, other)
    );
    expect({ route, other, status: res.status }).toEqual({ route, other, status: 403 });
    expect(res.body.error ?? "").toContain(`${route}: this proof was made for another route`);
    const listed = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, { project_key: PK });
    expect(listed.body.items.find((candidate) => candidate.id === item.id)?.description ?? "").not.toBe("must not land");
  });

  test("a proof with a broken signature is refused 401 before its route is read, and a route is no oracle to a caller without proof", async () => {
    const item = await seed("tampered proof");
    const signed = signedBody({ project_key: PK, id: item.id, description: "signed" }, FIXTURE_OPERATOR);
    const res = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, { ...signed, description: "tampered" });
    expect(res.status).toBe(401);
    expect(res.body.error ?? "").not.toContain("route");
  });

  test("a proof signed for one route cannot be turned into another by editing its route afterwards", async () => {
    const item = await seed("route edited after signing");
    const signed = signedBody({ project_key: PK, id: item.id, description: "signed for archive" }, FIXTURE_OPERATOR, "/roadmap/archive");
    const res = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, { ...signed, route: "/roadmap/upsert" });
    expect(res.status).toBe(401);
  });
});

test("layer 2: a SESSION credential may not sign a roadmap write", async () => {
  // roadmap-write is deliberately absent from SESSION_ALLOWED, so a sandboxed
  // agent holding a session token is refused by the operation table -- 403,
  // not 401: the signature is fine, the CREDENTIAL KIND is not.
  const opCred = FIXTURE_OPERATOR;
  const sessionCred = generateCredential();
  const operatorId = FIXTURE_OPERATOR_ID;

  const mintBody = {
    session_public_key: sessionCred.publicKey,
    session_ref: "tile-layer2",
    // Card 1def56da: mint now pins the project into the credential, and refuses
    // without it. Irrelevant to what this test proves (a session credential may
    // not sign a roadmap write) but required to obtain the credential at all.
    project_key: "github.com/vocsap/koryphaios",
    public_key: opCred.publicKey,
  };
  const mint = await post<{ token_id: string }>(`${broker.url}/approval/token-mint`, {
    ...mintBody,
    auth: buildAuthProof(opCred.privateKey, mintBody, {
      kind: "operator",
      operator_id: operatorId,
    }),
  });
  expect(mint.status).toBe(200);

  const item = await seed("session-signed target");
  const payload = { project_key: PK, id: item.id, by: "deck", description: "agent edit" };
  const res = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, {
    ...payload,
    auth: buildAuthProof(sessionCred.privateKey, payload, {
      kind: "session",
      operator_id: operatorId,
      token_id: deriveTokenId(sessionCred.publicKey),
    }),
  });
  expect(res.status).toBe(403);
  expect(res.body.error ?? "").toContain("roadmap-write");
});

// The bypass this guards: registering host: 'deck' minted a real instance_token
// for peer_id 'deck', which could then author /roadmap/upsert writes and
// override another peer's lock -- both steps individually valid, the exploit
// was in their combination.

async function registerAs(host: string, cwd: string, group: string) {
  return post<RegisterResponse>(`${broker.url}/register`, {
    pid: livePid(),
    cwd,
    git_root: null,
    tty: null,
    summary: "",
    host,
    client_pid: 1,
    project_key: null,
    group_id: group,
    group_secret_hash: null,
  });
}

// A FRESH group per registration, and that detail is the probe.
//
// The sentinel rows live in 'default', so registering there collides with them
// and the anti-collision loop suffixes the name on its own: the first draft of
// this probe asserted a suffixed id inside 'default' and stayed GREEN with the
// mint guard removed, passing for a reason foreign to what it claims to test.
// The exploit used a NEW group precisely because the collision loop only looks
// inside the SAME group.
let freshGroup = 0;
const nextGroup = (): string => `bypass-group-${++freshGroup}`;

test("layer 2 bypass: a peer can no longer be MINTED under a reserved name", async () => {
  const reg = await registerAs("deck", "/", nextGroup());
  expect(reg.status).toBe(200);
  // The probe SEES: registration still succeeds. A machine whose hostname is
  // literally 'deck' must keep working -- it is the NAME that is refused, not
  // the caller.
  expect(reg.body.instance_token.length).toBeGreaterThan(10);
  expect(reg.body.peer_id).not.toBe("deck");
  expect(reg.body.peer_id.startsWith("deck-")).toBe(true);

  // Same for the other reserved identity, so the guard is keyed on the SET and
  // not on one literal that happened to be the exploited one.
  const asOperator = await registerAs("operator", "/", nextGroup());
  expect(asOperator.status).toBe(200);
  expect(asOperator.body.peer_id).not.toBe("operator");
});

test("a policy refusal does not blame an older Deck", async () => {
  const credential = generateCredential();
  const body = {
    project_key: PK,
    by: "deck",
    title: "untrusted reserved author",
    public_key: credential.publicKey,
  };
  const auth = buildAuthProof(credential.privateKey, body, {
    kind: "operator",
    operator_id: deriveOperatorId(credential.publicKey),
  });

  const refusal = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, { ...body, auth });
  expect(refusal.status).toBe(403);
  expect(refusal.body.error).toContain("operator-not-trusted");
  expect(refusal.body.error).not.toContain("A Deck older than this broker");
});

test("layer 2: EVERY reserved author needs the signature, not just 'deck'", async () => {
  // Measured before this widening: by:'operator' and by:'system' were accepted
  // unsigned (200) and the card then displayed created_by:"operator". No
  // privilege rode on them -- the lock exemption tests `by !== "deck"` and
  // `proven` stayed false -- so the cost was attribution theft rather than
  // escalation. All three names designate the human, so all three are gated.
  //
  // Iterated over RESERVED_PEER_IDS rather than a hand-typed list, so a fourth
  // reserved name is covered here the day it is added, without anyone
  // remembering to come back.
  expect(sharedTypes.RESERVED_PEER_IDS.length).toBeGreaterThan(1);
  for (const reserved of sharedTypes.RESERVED_PEER_IDS) {
    const item = await seed(`reserved-author target ${reserved}`);
    const res = await upsert({ id: item.id, by: reserved, description: "unsigned" });
    expect({ reserved, status: res.status }).toEqual({ reserved, status: 401 });
    expect(res.body.error ?? "").toContain("sign the write with the operator credential");
  }

  // The probe SEES: an ordinary author is untouched by the widening, so the
  // refusals above come from the reserved SET and not from a broken route.
  const ok = await upsert({ by: "ordinary-author", title: "still works" });
  expect(ok.status).toBe(200);
  expect(ok.body.item.created_by).toBe("ordinary-author");
});

test("card ad6aa6ed: a mixed-case, non-reserved author is normalized at STORAGE, not merely accepted or refused", async () => {
  // The half of the fix nothing else in this suite pins: the earlier tests
  // prove reserved-name recognition and shape-refusal, but not that an
  // ORDINARY author's case actually changes what lands in created_by.
  const res = await upsert({ by: "Ordinary-Author", title: "mixed-case ordinary author" });
  expect(res.status).toBe(200);
  expect(res.body.item.created_by).toBe("ordinary-author");
});

test("card ad6aa6ed: a reserved name survives case-folding, and a name that only LOOKS reserved is refused on shape", async () => {
  // Four classes, all in this one diff -- a probe covering only the first
  // would leave exactly the blind spot the reviewer refused on this card.
  //
  // (a) CASE: 'Deck' must now be recognized as the reserved identity (401,
  // needs the operator signature), where before the fix it fell through as
  // an ordinary unproven author (200).
  const caseVariant = await upsert({ by: "Deck", title: "case-variant target" });
  expect(caseVariant.status).toBe(401);
  expect(caseVariant.body.error ?? "").toContain("sign the write with the operator credential");

  // (b) HOMOGLYPH: Cyrillic 'е' (U+0435) in place of the Latin 'e' -- reads
  // as 'deck' to a human, is NOT the ASCII string 'deck' after lowercasing,
  // so it can never match RESERVED_PEER_IDS by equality. The allowlist is
  // what catches it: Cyrillic is outside [a-z0-9:_-], refused on SHAPE
  // (400), not recognized as the reserved name (401) -- a different
  // mechanism than (a), same outcome of "not silently displayed as deck".
  const homoglyph = `d${String.fromCharCode(0x0435)}ck`; // "d" + CYRILLIC SMALL LETTER IE (U+0435) + "ck"
  expect(homoglyph).not.toBe("deck"); // sanity: the two strings really differ
  const homoglyphRes = await upsert({ by: homoglyph, title: "homoglyph target" });
  expect(homoglyphRes.status).toBe(400);
  expect(homoglyphRes.body.error ?? "").toContain("only [a-z0-9:_-] allowed");

  // (c) INVISIBLE CHARACTER: zero-width space (U+200B) appended. JS `.trim()`
  // does not strip it (not classified as whitespace), so a naive fix that
  // only trimmed and lowercased would let this through unchanged, DISPLAYED
  // as 'deck' to the operator. Same allowlist mechanism as (b).
  const invisible = `deck${String.fromCharCode(0x200b)}`; // "deck" + ZERO WIDTH SPACE (U+200B)
  expect(invisible.trim()).toBe(invisible); // sanity: trim really does not touch it
  const invisibleRes = await upsert({ by: invisible, title: "invisible-char target" });
  expect(invisibleRes.status).toBe(400);
  expect(invisibleRes.body.error ?? "").toContain("only [a-z0-9:_-] allowed");

  // (d) HEADER FORGERY: not yet exploitable (card 562fd9b5's append-mode
  // route does not exist), but this is the payload that route would need to
  // refuse once it exists -- proving the validation closes it BEFORE the
  // route is written, by construction, because it lives inside the resolver
  // every future caller must go through.
  const forgery = "x >>>\n\ntext\n\n<<< append 2020-01-01T00:00:00Z by deck";
  const forgeryRes = await upsert({ by: forgery, title: "forgery target" });
  expect(forgeryRes.status).toBe(400);
  expect(forgeryRes.body.error ?? "").toContain("only [a-z0-9:_-] allowed");

  // The probe SEES: a `cli:`-prefixed author (colon is the one non-alnum
  // character real production data actually uses) still works, so the
  // allowlist itself is not what is under test failing open.
  const cliForm = await upsert({ by: "cli:some-peer", title: "cli-prefixed author still works" });
  expect(cliForm.status).toBe(200);
  expect(cliForm.body.item.created_by).toBe("cli:some-peer");
});

describe("an author longer than the bound", () => {
  const lotCreate = (by: string, name: string) =>
    post<{ lot?: { created_by: string }; error?: string }>(`${broker.url}/roadmap/lot/create`, {
      project_key: PK,
      by,
      name,
    });

  test("is refused 400 on a card and on a lot, without echoing the value", async () => {
    const tooLong = "x".repeat(129);
    const card = await upsert({ by: tooLong, title: "author over the bound" });
    expect(card.status).toBe(400);
    expect(card.body.error ?? "").toContain("longer than 128 characters");
    expect(card.body.error ?? "").not.toContain("xxxxx");

    const lot = await lotCreate(tooLong, "author over the bound");
    expect(lot.status).toBe(400);
    expect(lot.body.error ?? "").toContain("longer than 128 characters");
    expect(lot.body.error ?? "").not.toContain("xxxxx");
  });

  test("is refused before the charset is read: a hostile 5000-character claim names no character", async () => {
    const res = await upsert({ by: "!".repeat(5000), title: "author far over the bound" });
    expect(res.status).toBe(400);
    expect(res.body.error ?? "").toContain("longer than 128 characters");
    expect(res.body.error ?? "").not.toContain("disallowed");
  });

  test("an author of exactly the bound is stored whole, never shortened", async () => {
    const atBound = "Y".repeat(128);
    const card = await upsert({ by: atBound, title: "author at the bound" });
    expect(card.status).toBe(200);
    expect(card.body.item.created_by).toBe("y".repeat(128));
    expect(card.body.item.updated_by).toBe("y".repeat(128));

    const lot = await lotCreate(atBound, "author at the bound");
    expect(lot.status).toBe(200);
    expect(lot.body.lot?.created_by).toBe("y".repeat(128));
  });
});

test("layer 2 bypass: suffixing a reserved name does not break session resume", async () => {
  // deriveDefaultId sits on the /register path, so renaming what it mints is
  // exactly where a silent regression would land: a peer that reconnects must
  // still find ITS row rather than accumulate a new one on every restart.
  //
  // Measured, and this is why it holds: resume is keyed on the session_key
  // sha256(host||cwd||group_id), never on the peer_id, and the dormant-resume
  // branch returns the peer_id READ FROM THE ROW instead of deriving it again.
  const group = nextGroup();
  const first = await registerAs("deck", "/", group);
  expect(first.body.peer_id).toBe("deck-1");

  const gone = await post(`${broker.url}/disconnect`, {
    instance_token: first.body.instance_token,
  });
  expect(gone.status).toBe(200);

  const again = await registerAs("deck", "/", group);
  expect(again.status).toBe(200);
  expect(again.body.peer_id).toBe("deck-1"); // same identity, not deck-2
  expect(again.body.instance_token).toBe(first.body.instance_token);
});

test("layer 2 bypass: a REAL token cannot buy the 'deck' author, on any route", async () => {
  const reg = await registerAs("deck", "/", nextGroup());
  expect(reg.status).toBe(200);

  for (const { route, body } of DECK_WRITE_ROUTES) {
    const item = await seed(`bypass target for ${route}`);
    const res = await post<{ error?: string }>(`${broker.url}${route}`, {
      ...body(item.id),
      by: "deck",
      instance_token: reg.body.instance_token,
    });
    // 401 from the operator-proof branch, which is now consulted BEFORE the
    // token branch. Before the fix this was a 200 on every one of them.
    expect({ route, status: res.status }).toEqual({ route, status: 401 });
    expect(res.body.error ?? "").toContain("sign the write with the operator credential");
  }
});

test("layer 2 bypass, MIGRATION: a pre-existing peer row named 'deck' cannot author either", async () => {
  // Seeded by registering under a fresh group then renaming the row in the
  // database, not by a hand-written INSERT: an INSERT alone leaves no
  // peer_sessions row, so reconnecting would mint a fresh derived id instead of
  // restoring the reserved name.
  // A fresh group is required since 'default' already holds a sentinel peer row
  // named 'deck', and the unique (peer_id, group_id) index refuses a second
  // one.
  const legacyGroup = nextGroup();
  const legacy = await registerAs("legacy-host", "/legacy", legacyGroup);
  expect(legacy.status).toBe(200);
  const legacyToken = legacy.body.instance_token;

  const db = openBrokerDb(broker.dbPath);
  try {
    db.query("UPDATE peers SET peer_id = 'deck' WHERE instance_token = ?").run(legacyToken);
  } finally {
    db.close();
  }

  // The probe SEES: the row is really there and really resolvable, otherwise
  // the refusal below would prove nothing.
  const check = openBrokerDb(broker.dbPath, { readonly: true });
  try {
    const row = check.query("SELECT peer_id FROM peers WHERE instance_token = ?").get(legacyToken);
    expect(row).toEqual({ peer_id: "deck" });
  } finally {
    check.close();
  }

  const item = await seed("legacy deck target");
  const res = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    id: item.id,
    by: "deck",
    instance_token: legacyToken,
    description: "written by a legacy row",
  });
  expect(res.status).toBe(401); // the reserved-author branch answers first

  // And when the claim does NOT name the sentinel, the resolved name is what
  // refuses -- with a message that names the remedy instead of reading as a
  // breakage, since this peer is legitimate and is refused for its NAME alone.
  const viaResolved = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    id: item.id,
    by: "some-other-name",
    instance_token: legacyToken,
    description: "same row, different claim",
  });
  expect(viaResolved.status).toBe(403);

  // THE PRESCRIPTION IS PART OF THE GUARD, so it is asserted like the rest.
  // The first version of this message told the peer to re-register, and the
  // assertion pinned that word -- so the test GUARANTEED a remedy that cannot
  // work. Measured here, in the order a stranded operator would try them.

  // 1. Reconnecting does NOT rename it. Resume is keyed on the session_key and
  //    the dormant branch returns the peer_id read FROM THE ROW.
  //    The DISCONNECT matters: without it the previous row is still active with
  //    a live pid, so /register treats the call as a SECOND concurrent session
  //    and mints a fresh derived id -- which measures a different path and would
  //    make this assertion pass for the wrong reason.
  const disconnected = await post(`${broker.url}/disconnect`, { instance_token: legacyToken });
  expect(disconnected.status).toBe(200);

  const reconnect = await post<RegisterResponse>(`${broker.url}/register`, {
    pid: livePid(),
    cwd: "/legacy",
    git_root: null,
    tty: null,
    summary: "",
    host: "legacy-host",
    client_pid: 1,
    project_key: PK,
    group_id: legacyGroup,
    group_secret_hash: null,
  });
  expect(reconnect.status).toBe(200);
  expect(reconnect.body.peer_id).toBe("deck"); // still reserved: the remedy is elsewhere

  // 2. set_id is what frees it: reserved names are refused as a TARGET, never
  //    as a source, so renaming AWAY from one is allowed.
  const renamed = await post<{ peer_id: string; previous: string }>(`${broker.url}/set-id`, {
    instance_token: legacyToken,
    new_peer_id: "legacy-renamed",
  });
  expect(renamed.status).toBe(200);
  expect(renamed.body.previous).toBe("deck");

  // 3. ...and the write the guard refused now goes through, which is what makes
  //    this a remedy rather than a consolation.
  const afterRemedy = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    id: item.id,
    by: "legacy-renamed",
    instance_token: legacyToken,
    description: "written after the prescribed remedy",
  });
  expect(afterRemedy.status).toBe(200);
  expect(afterRemedy.body.item.updated_by).toBe("legacy-renamed");

  // The message must prescribe THAT, and not the thing step 1 just refuted.
  expect(viaResolved.body.error ?? "").toContain("set_id");
  expect(viaResolved.body.error ?? "").not.toContain("re-register");
});

test("layer 2 bypass: the lock of another peer survives the attack", async () => {
  // The end of the exploit chain, asserted on the OUTCOME rather than on the
  // status code: what the attacker wanted was the victim's card.
  const victim = await seed("locked by its owner");
  const claim = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: victim.id,
    by: "victim-peer",
    status: "in_progress",
  });
  expect(claim.status).toBe(200);
  expect(claim.body.item.locked).toBe(true);

  const reg = await registerAs("deck", "/", nextGroup());
  const attack = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: victim.id,
    by: "deck",
    instance_token: reg.body.instance_token,
    status: "done",
  });
  expect(attack.status).toBe(401);

  const after = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: PK,
  });
  const card = after.body.items.find((i) => i.id === victim.id)!;
  expect(card.status).toBe("in_progress");
  expect(card.locked).toBe(true);
  expect(card.locked_by).toBe("victim-peer");
});

test("layer 2: a REPLAYED operator proof is refused, inherited from the nonce guard", async () => {
  const cred = FIXTURE_OPERATOR;
  const item = await seed("replay target");
  const body = signedBody({ project_key: PK, id: item.id, description: "first" }, cred, "/roadmap/upsert");

  const first = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, body);
  expect(first.status).toBe(200);

  const replay = await post<{ error?: string }>(`${broker.url}/roadmap/upsert`, body);
  expect(replay.status).toBe(401);
  expect(replay.body.error ?? "").toContain("replayed-proof");
});

describe("operator proof nonces across a restart", () => {
  let before: TestBroker;
  let after: TestBroker;
  let spent: Record<string, unknown>;
  let cardId: string;
  const AGED = "aged-nonce-seeded-past-the-retention";
  const LIVE = "live-nonce-seeded-inside-the-retention";

  beforeAll(async () => {
    before = await startBroker({}, { trustedOperators: [FIXTURE_OPERATOR.publicKey] });
    const seeded = await post<UpsertRes>(`${before.url}/roadmap/upsert`, {
      project_key: PK,
      by: "unregistered-fixture",
      title: "restart target",
    });
    cardId = seeded.body.item.id;
    spent = signedBody({ project_key: PK, id: cardId, description: "spent before the restart" }, FIXTURE_OPERATOR, "/roadmap/upsert");
    expect((await post(`${before.url}/roadmap/upsert`, spent)).status).toBe(200);

    before.proc.kill();
    await before.proc.exited;
    const db = openBrokerDb(before.dbPath);
    try {
      const now = Math.floor(Date.now() / 1000);
      db.run("INSERT INTO operator_proof_nonces (nonce, seen_at) VALUES (?, ?), (?, ?)", [AGED, now - 241, LIVE, now]);
    } finally {
      db.close();
    }
    after = await startBroker({ CLAUDE_PEERS_DB: before.dbPath }, { trustedOperators: [FIXTURE_OPERATOR.publicKey] });
  });

  afterAll(async () => {
    await stopBroker(after);
    await stopBroker(before);
  });

  test("a proof spent before a restart is refused after it, on the route it was spent on", async () => {
    const replay = await post<{ error?: string }>(`${after.url}/roadmap/upsert`, spent);
    expect(replay.status).toBe(401);
    expect(replay.body.error ?? "").toContain("replayed-proof");
  });

  test("a proof never spent is accepted by the restarted broker", async () => {
    const fresh = await post(
      `${after.url}/roadmap/upsert`,
      signedBody({ project_key: PK, id: cardId, description: "fresh after the restart" }, FIXTURE_OPERATOR, "/roadmap/upsert")
    );
    expect(fresh.status).toBe(200);
  });

  test("a nonce past the retention is purged at boot, one inside it and the spent one are kept", () => {
    const db = openBrokerDb(before.dbPath, { readonly: true });
    try {
      const held = (db.query("SELECT nonce FROM operator_proof_nonces").all() as { nonce: string }[]).map((r) => r.nonce);
      const spentNonce = (spent.auth as { nonce: string }).nonce;
      expect(held).toContain(spentNonce);
      expect(held).toContain(LIVE);
      expect(held).not.toContain(AGED);
    } finally {
      db.close();
    }
  });

  test("one proof sent at the same time to two brokers on one database is accepted by exactly one", async () => {
    const twin = await startBroker({ CLAUDE_PEERS_DB: before.dbPath }, { trustedOperators: [FIXTURE_OPERATOR.publicKey] });
    try {
      const proof = signedBody({ project_key: PK, id: cardId, description: "sent to both brokers" }, FIXTURE_OPERATOR, "/roadmap/upsert");
      const answers = await Promise.all([
        post(`${after.url}/roadmap/upsert`, proof),
        post(`${twin.url}/roadmap/upsert`, proof),
      ]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401]);
    } finally {
      await stopBroker(twin);
    }
  });

  const WRITER_HOLDS_MS = 1000;
  type Door = [name: string, route: string, request: () => Promise<Record<string, unknown>>];
  const doors: Door[] = [
    ["a patch", "/roadmap/upsert", async () => ({ id: cardId, description: "patched behind a writer" })],
    ["a create", "/roadmap/upsert", async () => ({ title: "created behind a writer" })],
    [
      "an import",
      "/roadmap/import",
      async () => ({ items: [{ id: crypto.randomUUID(), kind: "feature", title: "imported behind a writer" }] }),
    ],
    [
      "a context deport",
      "/roadmap/context-document/deport",
      async () => {
        const card = await post<UpsertRes>(`${after.url}/roadmap/upsert`, {
          project_key: PK,
          by: "unregistered-fixture",
          title: "deport target",
          context: "documentable context",
        });
        return { id: card.body.item.id, targets: ["body"] };
      },
    ],
  ];

  // A second broker's startup recreates the FTS triggers on the shared file, so the
  // first broker's next write reconnects the FTS table inside its own transaction: a
  // read, then a lock upgrade SQLite refuses at once unless the transaction began
  // immediate. Nothing may write through `after` between the twin and the request.
  test.each(doors)("%s waits out another writer after a second broker started on the database", async (_name, route, request) => {
    const body = { project_key: PK, by: "unregistered-fixture", ...(await request()) };
    await stopBroker(await startBroker({ CLAUDE_PEERS_DB: before.dbPath }, { trustedOperators: [FIXTURE_OPERATOR.publicKey] }));
    const writer = openBrokerDb(before.dbPath);
    try {
      writer.run("BEGIN IMMEDIATE");
      const pending = post<{ error?: string }>(`${after.url}${route}`, body);
      // A refused lock upgrade answers at once; a waiting writer answers after the release.
      await Promise.race([pending, Bun.sleep(WRITER_HOLDS_MS)]);
      writer.run("ROLLBACK");
      const answer = await pending;
      expect({ status: answer.status, error: answer.body.error }).toEqual({ status: 200, error: undefined });
    } finally {
      writer.close();
    }
  });

  test("a proof whose nonce cannot be recorded is refused 503 and the failure reaches the broker log", async () => {
    const db = openBrokerDb(before.dbPath);
    try {
      db.run("DROP TABLE operator_proof_nonces");
    } finally {
      db.close();
    }
    const refused = await post<{ error?: string }>(
      `${after.url}/roadmap/upsert`,
      signedBody({ project_key: PK, id: cardId, description: "nowhere to record the nonce" }, FIXTURE_OPERATOR, "/roadmap/upsert")
    );
    expect(refused.status).toBe(503);
    expect(refused.body.error ?? "").toContain("nonce-store-unavailable");

    const logPath = join(after.tmpDir, "logs", "broker.log");
    const deadline = Date.now() + 5000;
    const logged = () => readFileSync(logPath, "utf8").includes("operator proof nonce store failed");
    while (!logged() && Date.now() < deadline) await Bun.sleep(50);
    expect(logged(), "the write failure is traced in the broker log").toBe(true);
  });
});

/** A proof signed over `nonce` as given, which `buildAuthProof` never produces for a nonce of the wrong shape. */
function signedWithNonce(
  payload: Record<string, unknown>,
  cred: { privateKey: string; publicKey: string },
  nonce: string
): Record<string, unknown> {
  const body = { ...payload, by: "deck", public_key: cred.publicKey };
  const ts = Math.floor(Date.now() / 1000);
  const key = createPrivateKey({ key: Buffer.from(cred.privateKey, "base64"), format: "der", type: "pkcs8" });
  const sig = sign(null, Buffer.from(`${canonicalize(body)}\n${nonce}\n${ts}`, "utf-8"), key).toString("base64");
  return { ...body, auth: { kind: "operator", operator_id: deriveOperatorId(cred.publicKey), nonce, ts, sig } };
}

test("a proof whose nonce is outside the grammar is refused before it is kept, signature valid", async () => {
  const nonceRows = (): number => {
    const db = openBrokerDb(broker.dbPath, { readonly: true });
    try {
      return (db.query("SELECT COUNT(*) AS n FROM operator_proof_nonces").get() as { n: number }).n;
    } finally {
      db.close();
    }
  };
  const item = await seed("nonce grammar target");
  const rows = nonceRows();

  const refused = await post<{ error?: string }>(
    `${broker.url}/roadmap/upsert`,
    signedWithNonce({ route: "/roadmap/upsert", project_key: PK, id: item.id, description: "a nonce of 4096 characters" },FIXTURE_OPERATOR, "x".repeat(4096))
  );
  expect(refused.status).toBe(401);
  expect(refused.body.error ?? "").toContain("malformed-proof");
  expect(nonceRows(), "the refused nonce is not kept").toBe(rows);

  const accepted = await post(
    `${broker.url}/roadmap/upsert`,
    signedWithNonce({ route: "/roadmap/upsert", project_key: PK, id: item.id, description: "a nonce of 16 characters" },FIXTURE_OPERATOR, "AAAAAAAAAAAAAAAA")
  );
  expect(accepted.status, "the control: the same helper with a well-formed nonce is accepted").toBe(200);
  expect(nonceRows(), "an accepted nonce is kept").toBe(rows + 1);
});

test("a peer writing with its own token and its own peer_id is accepted", async () => {
  const carol = await register("/work/carol");
  const res = await upsert({
    by: carol.peerId,
    instance_token: carol.token,
    title: "carol's own card",
  });
  expect(res.status).toBe(200);
  expect(res.body.item.created_by).toBe(carol.peerId);
});

// ---------------------------------------------------------------------------
// CALL PATH: cli.ts roadmap-add
//
// A new guard needs every call path enumerated, and this one would otherwise
// break silently: the documented scribe fallback posts the calling session's
// peer_id as `by` with no token, which the broker now refuses. Exempting the
// verb was not an option (any agent can run it, so the exemption WOULD BE the
// hole), so cli.ts stops claiming a proven identity instead.
// ---------------------------------------------------------------------------

test("cli.ts roadmap-add attributes its writes as unproven and drops any token", () => {
  const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
  const start = cli.indexOf('case "roadmap-add"');
  expect(start).toBeGreaterThan(-1);
  // CRLF-safe: a \n-only pattern never matches on Windows line endings and the
  // assertion would pass vacuously.
  const rel = cli.slice(start + 1).search(/\r?\n  (case "|default:)/);
  expect(rel).toBeGreaterThan(-1);
  const block = cli.slice(start, start + 1 + rel);

  expect(block).toContain("cli:");
  expect(block).toContain("instance_token");
});

test("an author carrying the cli: marker is accepted (the fallback keeps working)", async () => {
  const eve = await register("/work/eve");
  const res = await upsert({ by: `cli:${eve.peerId}`, title: "filed through the CLI" });
  expect(res.status).toBe(200);
  expect(res.body.item.created_by).toBe(`cli:${eve.peerId}`);
});

// ---------------------------------------------------------------------------
// A NAMED LOT UNDER EXECUTION: who writes comes from the run binding of the
// writer's own token, or from the operator signature, never from the body.
// ---------------------------------------------------------------------------

describe("lot execution identity", () => {
  type Attested = { peer_id: string; instance_token: string };
  let group: { id: string; hash: string };
  let run: RunCredential;
  let controller: Attested;
  let secondLead: Attested;
  let otherWindow: Attested;
  let unbound: Attested;
  let lot: NamedLot & { ids: string[] };

  const attest = async (credential: RunCredential, cwd: string): Promise<Attested> => {
    const res = await registerAttestedInstance(broker, credential, "test-host", cwd, { project_key: PK });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };

  const claim = (peer: Attested, id: string, extra: Record<string, unknown> = {}) =>
    upsert({ id, by: peer.peer_id, instance_token: peer.instance_token, status: "in_progress", ...extra });

  const operatorWrite = (credential: typeof FIXTURE_OPERATOR, fields: Record<string, unknown>) => {
    const body = { route: "/roadmap/upsert", project_key: PK, ...fields, by: "deck", public_key: credential.publicKey };
    return post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
      ...body,
      auth: buildAuthProof(credential.privateKey, body, {
        kind: "operator",
        operator_id: deriveOperatorId(credential.publicKey),
      }),
    });
  };

  beforeAll(async () => {
    const phrase = "lot-identity-group";
    group = { id: await groupId(phrase), hash: await sha256Hex(phrase) };
    run = await mintRunCredential(broker, group, PK);
    controller = await attest(run, "/work/lot-lead");
    secondLead = await attest(run, "/work/lot-second-lead");
    otherWindow = await attest(await mintRunCredential(broker, group, PK), "/work/lot-other-window");
    const bare = await post<Attested>(`${broker.url}/register`, {
      pid: livePid(),
      cwd: "/work/lot-unbound",
      git_root: null,
      tty: null,
      summary: "",
      host: "test-host",
      client_pid: livePid(),
      project_key: PK,
      group_id: group.id,
      group_secret_hash: group.hash,
    });
    expect(bare.status).toBe(200);
    unbound = bare.body;
    const titles = ["windows", "body run", "second lead", "operator window", "operator close"];
    lot = await createNamedLot(broker, PK, "identity lot", titles.map((title) => ({ title })));
    seedLotExecution(broker, lot, { run, controller });
  });

  test("a proven agent renames, orders and closes no lot, its own run's controller included", async () => {
    const theirs = await createNamedLot(broker, PK, "operator only", [{ title: "operator only card" }]);
    for (const route of ["rename", "order", "close"]) {
      const res = await post<{ code?: string }>(`${broker.url}/roadmap/lot/${route}`, {
        project_key: PK,
        lot_id: theirs.lotId,
        name: "taken over",
        waves: [],
        expected_queue_rev: 0,
        by: controller.peer_id,
        instance_token: controller.instance_token,
      });
      expect([route, res.status, res.body.code]).toEqual([route, 403, "lot_unauthorized"]);
    }
    const listed = await post<{ lots: { id: string; name: string; closed_at: string | null }[] }>(
      `${broker.url}/roadmap/lot/list`,
      { project_key: PK }
    );
    expect(listed.body.lots.find((l) => l.id === theirs.lotId)).toMatchObject({ name: "operator only", closed_at: null });
  });

  test("two windows under one group stay distinct: only the holding run claims", async () => {
    const refused = await claim(otherWindow, lot.ids[0]!);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toStartWith("lot_execution_held: Workflow en cours, pas touche");
    expect(refused.body.error).toContain(controller.peer_id);
    expect(refused.body.error).not.toContain(run.run);
    expect(refused.body.error).not.toContain(deriveInstanceRef(controller.instance_token).slice(0, 12));

    const held = await claim(controller, lot.ids[0]!);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.item.locked_by).toBe(controller.peer_id);
  });

  test("a run and group named in an agent's body prove nothing", async () => {
    const named = { run_ref: run.run, group_id: group.id };
    const elsewhere = await claim(otherWindow, lot.ids[1]!, named);
    expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(409);

    const bare = await claim(unbound, lot.ids[1]!, named);
    expect(bare.status, JSON.stringify(bare.body)).toBe(403);
    expect(bare.body.error).toStartWith("lot_execution_unproven:");
  });

  test("a session bound to no run borrows no other session's binding", async () => {
    const refused = await claim(unbound, lot.ids[1]!);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error).toStartWith("lot_execution_unproven:");
  });

  test("a grant held by a session of another run stays refused, whatever run its body names", async () => {
    const stray = await createNamedLot(broker, PK, "stray grant", [{ title: "stray grant" }]);
    seedLotExecution(broker, stray, { run, controller });
    grantLotParticipant(broker, stray, otherWindow.instance_token);

    const refused = await claim(otherWindow, stray.ids[0]!, { run_ref: run.run, group_id: group.id });

    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toStartWith("lot_execution_held:");
  });

  test("a granted session moved to another group proves nothing", async () => {
    const mover = await attest(run, "/work/lot-mover");
    const moved = await createNamedLot(broker, PK, "moved worker", [{ title: "moved worker" }]);
    seedLotExecution(broker, moved, { run, controller });
    grantLotParticipant(broker, moved, mover.instance_token);
    const db = openBrokerDb(broker.dbPath);
    db.run("UPDATE peers SET group_id = 'default' WHERE instance_token = ?", [mover.instance_token]);
    db.close();

    const refused = await claim(mover, moved.ids[0]!);

    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error).toStartWith("lot_execution_unproven:");
  });

  test("a second lead of the holding window is refused", async () => {
    const refused = await claim(secondLead, lot.ids[2]!);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toStartWith("lot_execution_held:");
  });

  test("the operator claims only with the holding run and group under the signature", async () => {
    const fields = { id: lot.ids[3]!, status: "in_progress" };
    expect((await operatorWrite(FIXTURE_OPERATOR, fields)).status).toBe(409);
    const elsewhere = { ...fields, run_ref: crypto.randomUUID(), group_id: group.id };
    expect((await operatorWrite(FIXTURE_OPERATOR, elsewhere)).status).toBe(409);

    const held = await operatorWrite(FIXTURE_OPERATOR, { ...fields, run_ref: run.run, group_id: group.id });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
  });

  test("another operator is refused even forcing with the holding window; the holding one closes from anywhere", async () => {
    const id = lot.ids[4]!;
    for (const fields of [
      { id, status: "in_progress", force: true, run_ref: run.run, group_id: group.id },
      { id, status: "done", force: true },
    ]) {
      const refused = await operatorWrite(OTHER_OPERATOR, fields);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toStartWith("lot_execution_held:");
    }

    const closed = await operatorWrite(FIXTURE_OPERATOR, { id, status: "done" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
  });

  test("a grant naming no project is judged in the project of the caller's own registration", async () => {
    const lot = await createNamedLot(broker, PK, "grant without project", [{ title: "granted card" }]);
    seedLotExecution(broker, lot, { run, controller });
    const worker = await attest(run, "/work/lot-grant-no-project");
    const grant = (fields: Record<string, unknown>) =>
      post<{ code?: string; epoch?: number }>(`${broker.url}/roadmap/lot/execution/grant`, {
        lot_id: lot.lotId,
        to_peer_id: worker.peer_id,
        by: controller.peer_id,
        instance_token: controller.instance_token,
        ...fields,
      });

    const unknown = await grant({ instance_token: crypto.randomUUID() });
    expect([unknown.status, unknown.body.code]).toEqual([401, "lot_unauthorized"]);
    const elsewhere = await grant({ project_key: "github.com/vocsap/grant-elsewhere" });
    expect([elsewhere.status, elsewhere.body.code]).toEqual([409, "lot_execution_not_started"]);
    expect((await grant({ project_key: "" })).body.code).toBe("lot_invalid_request");

    const res = await grant({});

    expect([res.status, res.body.epoch], JSON.stringify(res.body)).toEqual([200, 1]);
    expect((await claim(worker, lot.ids[0]!)).status).toBe(200);
  });

  test("the controller alone grants a worker, and only a session of its own run and group", async () => {
    const mandated = await createNamedLot(broker, PK, "mandated lot", [{ title: "mandated card" }]);
    seedLotExecution(broker, mandated, { run, controller });
    const homonym = await attest(run, "/work/lot-homonym");
    const worker = await attest(run, "/work/lot-mandated-worker");
    const phrase = "lot-identity-other-group";
    const elsewhere = { id: await groupId(phrase), hash: await sha256Hex(phrase) };
    const stranger = await attest(await mintRunCredential(broker, elsewhere, PK), "/work/lot-other-group");
    const grant = (caller: Attested, to_peer_id: string, extra: Record<string, unknown> = {}) =>
      post<{ error?: string; epoch?: number; peer_id?: string }>(`${broker.url}/roadmap/lot/execution/grant`, {
        project_key: PK,
        lot_id: mandated.lotId,
        by: caller.peer_id,
        instance_token: caller.instance_token,
        to_peer_id,
        ...extra,
      });

    for (const [caller, to, extra, status, code] of [
      [secondLead, worker.peer_id, {}, 409, "lot_execution_held"],
      [otherWindow, worker.peer_id, { run_ref: run.run, group_id: group.id }, 409, "lot_execution_held"],
      [unbound, worker.peer_id, {}, 403, "lot_execution_unproven"],
      [controller, otherWindow.peer_id, {}, 403, "lot_execution_grantee"],
      [controller, stranger.peer_id, {}, 403, "lot_execution_grantee"],
      [controller, unbound.peer_id, {}, 403, "lot_execution_grantee"],
      [controller, "nobody-here", {}, 403, "lot_execution_grantee"],
    ] as const) {
      const res = await grant(caller, to, extra);
      expect([caller.peer_id, to, res.status, res.body.error?.split(":")[0]]).toEqual([caller.peer_id, to, status, code]);
    }
    expect((await claim(worker, mandated.ids[0]!)).status).toBe(409);
    // A homonym of the worker in a group sorting first, on an older row: the grant names the holding group's peer.
    const db = openBrokerDb(broker.dbPath);
    db.run("INSERT INTO groups (group_id, secret_hash, name, created_at) VALUES ('0000', NULL, '0000', ?)", [
      new Date().toISOString(),
    ]);
    db.run("UPDATE peers SET group_id = '0000', peer_id = ? WHERE instance_token = ?", [
      worker.peer_id,
      homonym.instance_token,
    ]);
    db.close();

    const granted = await grant(controller, worker.peer_id);
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect(granted.body).toMatchObject({ epoch: 1, peer_id: worker.peer_id });
    expect((await grant(controller, worker.peer_id)).status).toBe(200);
    expect((await claim(worker, mandated.ids[0]!)).status).toBe(200);
  });

  test("revoking the holding run credential interrupts the lot, and its sessions then prove nothing", async () => {
    const dyingRun = await mintRunCredential(broker, group, PK);
    const lead = await attest(dyingRun, "/work/lot-dying-run");
    const doomed = await createNamedLot(broker, PK, "revoked run lot", [{ title: "revoked" }]);
    seedLotExecution(broker, doomed, { run: dyingRun, controller: lead });
    const db = openBrokerDb(broker.dbPath);
    db.run("UPDATE approval_session_tokens SET revoked_at = ? WHERE token_id = ?", [
      new Date().toISOString(),
      dyingRun.tokenId,
    ]);
    db.close();

    const refused = await claim(lead, doomed.ids[0]!);

    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(lotExecutionRow(broker, doomed)).toEqual({ state: "interrupted", interrupted_reason: "run-ended" });
  });
});

// ---------------------------------------------------------------------------
// COVERAGE OF THE SENTINEL PREDICATE ITSELF
//
// The guard recognises a sentinel by its SHAPE rather than by a retyped list,
// so a third sentinel added tomorrow is caught automatically. That only holds
// while every sentinel constant actually has the shape -- this asserts it, and
// goes red the day someone adds one that does not.
// ---------------------------------------------------------------------------

test("every exported *_INSTANCE_TOKEN constant matches the sentinel shape", () => {
  const names = Object.keys(sharedTypes).filter((k) => k.endsWith("_INSTANCE_TOKEN"));
  // Guard the guard: if the export naming convention changes, this must fail
  // loudly rather than silently assert over an empty set.
  expect(names.length).toBeGreaterThanOrEqual(2);
  for (const name of names) {
    const value = (sharedTypes as Record<string, unknown>)[name];
    expect(typeof value).toBe("string");
    expect(String(value)).toMatch(/^__.+__$/);
  }
});
