// roadmap_add/roadmap_update over MCP stdio must return a compact ack, never
// the full item, since nobody consumes that echo and it can carry kilobytes of
// context/description.
// The ack must be built from the broker's actual response, not the caller's raw
// args: title is trimmed, tags/depends_on are cleaned, target_peer_ids is reset
// outside kind='directive', and roadmap_add never forwards locked at all -- a
// raw-args ack lies on all five.

import { test, expect, describe, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEAM_LEAD_DECK_TOOLS, writeTeamLeadMcpConfig } from "../desktop/src/main/supervisor.ts";
import { startBroker, stopBroker, scrubEnv, awaitCoreRegistered, type TestBroker, openBrokerDb } from "./_helper.ts";
import {
  ROADMAP_ADD_ACK_FIELDS,
  ROADMAP_CONTEXT_DOCUMENT_OUTPUT_MAX_CHARS,
  ROADMAP_UPDATE_ACK_FIELDS,
  findUncoveredAckFields,
} from "../shared/types.ts";
import {
  buildRoadmapAppendHeader,
  getLivingRoadmapContextUnits,
  getRoadmapContextLiveLength,
} from "../shared/roadmap-append.ts";

/**
 * Maps every roadmap_ tool to its ack field domain, or null when the ack is not
 * RoadmapItem-field-pick-list shaped at all (roadmap_get/list/archive have no
 * per-field ack, roadmap_append_context reports a byte count, roadmap_dispatch
 * and roadmap_lot_grant answer with a sentence).
 * null is an exemption that must be justified by the ack's shape, never used
 * just because no domain was defined.
 */
const ROADMAP_TOOL_ACK_DOMAINS: Record<string, readonly string[] | null> = {
  roadmap_list: null,
  roadmap_get: null,
  roadmap_add: ROADMAP_ADD_ACK_FIELDS,
  roadmap_update: ROADMAP_UPDATE_ACK_FIELDS,
  roadmap_archive: null,
  roadmap_append_context: null,
  roadmap_dispatch: null,
  roadmap_lot_grant: null,
};

const brokers: TestBroker[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];

afterAll(async () => {
  for (const p of procs) {
    try {
      p.kill();
      await p.exited;
    } catch {
      /* already gone */
    }
  }
  for (const b of brokers) await stopBroker(b);
});

interface JsonRpcResponse {
  id?: number;
  result?: {
    content?: Array<{ text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
  };
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  wantedId: number,
  buffer: { text: string }
): Promise<JsonRpcResponse> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    let idx: number;
    while ((idx = buffer.text.indexOf("\n")) >= 0) {
      const line = buffer.text.slice(0, idx).trim();
      buffer.text = buffer.text.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (msg.id === wantedId) return msg;
      } catch {
        /* not a complete JSON line yet */
      }
    }
    const { value, done } = await reader.read();
    if (done) break;
    buffer.text += decoder.decode(value, { stream: true });
  }
  throw new Error(`no JSON-RPC response with id ${wantedId}`);
}

interface Harness {
  b: TestBroker;
  proc: ReturnType<typeof Bun.spawn>;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  buffer: { text: string };
  send: (msg: unknown) => void;
}

let nextRpcId = 1;

const NO_MEASURABLE_GENERATION = process.platform === "darwin";
const NEEDS_GENERATION = "needs a measurable process generation, refused on darwin";

let nextSocket = 1;

// The roadmap tools are served by kory-roadmap, which authors through the
// identity server.ts publishes under CLAUDE_CODE_MESSAGING_SOCKET, so a
// harness is a server.ts / server-roadmap.ts pair sharing one socket and the
// returned handle talks to the roadmap half. A second pair on an existing
// broker is a genuinely distinct, independently proven identity: the broker's
// session_key collision branch mints a fresh peer_id/instance_token for a
// second process sharing host+cwd+tty.
async function bootOnBroker(b: TestBroker, extraEnv: Record<string, string> = {}): Promise<Harness> {
  const env = { CLAUDE_CODE_MESSAGING_SOCKET: `roadmap-ack-${process.pid}-${nextSocket++}`, ...extraEnv };
  const core = await spawnMcp("server.ts", b, env);
  await awaitCoreRegistered(core.send, (id) => readUntil(core.reader, id, core.buffer));
  return spawnMcp("server-roadmap.ts", b, env);
}

async function spawnMcp(entrypoint: string, b: TestBroker, extraEnv: Record<string, string>): Promise<Harness> {
  const proc = Bun.spawn(["bun", entrypoint], {
    env: scrubEnv(b.tmpDir, {
      CLAUDE_PEERS_BROKER_URL: b.url,
      CLAUDE_PEERS_PORT: String(b.port),
      ...extraEnv,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  procs.push(proc);
  const reader = proc.stdout.getReader();
  const buffer = { text: "" };
  const send = (msg: unknown): void => {
    proc.stdin.write(JSON.stringify(msg) + "\n");
  };

  send({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: { roots: {}, elicitation: {} },
      clientInfo: { name: "test-harness", version: "0.0.1" },
    },
  });
  await readUntil(reader, 0, buffer);

  return { b, proc, reader, buffer, send };
}

async function boot(): Promise<Harness> {
  const b = await startBroker();
  brokers.push(b);
  return bootOnBroker(b);
}

function spawnLeadDeck(b: TestBroker): Promise<Harness> {
  const config = writeTeamLeadMcpConfig(
    { dir: b.tmpDir, execPath: "bun", mcpScriptPath: "deck-control-mcp.mjs", controlUrl: "http://127.0.0.1:9", controlToken: "t" },
    "ack-lead-mcp.json",
    TEAM_LEAD_DECK_TOOLS
  );
  const written = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, { env: Record<string, string> }> };
  return spawnMcp("desktop/mcp/deck-control-mcp.ts", b, written.mcpServers["kory-deck"]!.env);
}

async function callTool(
  h: Harness,
  name: string,
  args: Record<string, unknown>
): Promise<JsonRpcResponse> {
  const id = nextRpcId++;
  h.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  return readUntil(h.reader, id, h.buffer);
}

function ackText(res: JsonRpcResponse): string {
  return res.result?.content?.[0]?.text ?? "";
}

/**
 * Extracts ONLY the "  set: ..." / "  changed: ..." line -- the fields the
 * caller actually requested and the broker actually forwarded. Coverage
 * assertions must run against this line, never the whole ack text: a field
 * silently downgraded to the neighboring "defaults:"/"unchanged:" line would
 * still leave its NAME sitting somewhere in the full text, passing a
 * name-presence check that proves nothing about forwarding.
 */
function passedFieldsLine(text: string): string {
  const m = text.match(/^ {2}(?:set|changed): (.*)$/m);
  return m ? m[1]! : "";
}

/** Creates `count` cards and returns their id8s, valid depends_on entries. */
async function seedCards(h: Harness, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const created = await callTool(h, "roadmap_add", { title: `dependency ${i}` });
    ids.push(ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!);
  }
  return ids;
}

describe.skipIf(NO_MEASURABLE_GENERATION)(`roadmap_add/roadmap_update MCP ack (${NEEDS_GENERATION})`, () => {
  test("roadmap_update on a >1000 char context reports landed size, never the content", async () => {
    const h = await boot();
    const bigContext = "x".repeat(3512);

    const created = await callTool(h, "roadmap_add", {
      title: "compact ack test card",
      kind: "debt",
    });
    expect(created.result?.isError).toBeFalsy();
    const createdText = ackText(created);
    const idMatch = createdText.match(/Roadmap item created: ([0-9a-f]{8})/);
    expect(idMatch).not.toBeNull();
    const id = idMatch![1]!;

    const updated = await callTool(h, "roadmap_update", { id, context: bigContext, status: "planned" });
    expect(updated.result?.isError).toBeFalsy();
    const updatedText = ackText(updated);

    // The proof that matters: the 3512-char payload never appears in the ack.
    expect(updatedText).not.toContain(bigContext);
    expect(updatedText.length).toBeLessThan(500);

    // The ack still names what changed, compactly, and now from the LANDED
    // value (context is never touched broker-side, so requested == landed).
    expect(updatedText).toContain("context: requested 3512 chars, landed 3512 chars");
    expect(updatedText).toContain("status -> planned");
    expect(updatedText).toContain("updated:");
  }, 60_000);

  test("roadmap_add lists passed fields and defaults, never a bare full-item dump", async () => {
    const h = await boot();
    const description = "d".repeat(1200);

    const created = await callTool(h, "roadmap_add", {
      title: "second ack test card",
      kind: "feature",
      description,
    });
    expect(created.result?.isError).toBeFalsy();
    const text = ackText(created);

    expect(text).not.toContain(description);
    expect(text).toContain("description: requested 1200 chars, landed 1200 chars");
    expect(text).toContain("kind -> feature");
    expect(text).toContain("Roadmap item created:");
  }, 60_000);

  test("reviewer's probe replayed: ack landed values match roadmap_get's real item, not the caller's raw args", async () => {
    const h = await boot();
    const rawTitle = "  padded probe title  ";
    const refused = await callTool(h, "roadmap_add", { title: rawTitle, depends_on: ["b"] });
    expect(refused.result?.isError).toBe(true);
    expect(ackText(refused)).toContain("'b'");
    const [depB, depC] = await seedCards(h, 2);

    const created = await callTool(h, "roadmap_add", {
      title: rawTitle,
      kind: "feature", // non-directive: target_peer_ids must be discarded broker-side
      tags: ["a", "", "  ", "b"], // reviewer's exact probe: 4 raw entries, 2 survive cleanList
      depends_on: [depB, "   ", depC], // same cleanList code path: 3 raw, 2 survive
      target_peer_ids: ["probe-peer-a", "probe-peer-b"], // must land as 0, kind isn't 'directive'
      locked: true, // not in roadmap_add's domain/schema -- must never appear in the ack
    });
    expect(created.result?.isError).toBeFalsy();
    const ack = ackText(created);
    const idMatch = ack.match(/Roadmap item created: ([0-9a-f]{8})/);
    expect(idMatch).not.toBeNull();
    const id = idMatch![1]!;

    // `locked` is outside roadmap_add's ack domain (arbitrage: it is never
    // forwarded to the broker on create) -- it must not appear at all, not
    // even as `locked -> false`.
    expect(ack).not.toContain("locked");

    // Cross-check against the OTHER real source of truth: roadmap_get, which
    // reads straight off the broker's stored row (not off this call's args).
    const fetched = await callTool(h, "roadmap_get", { id });
    expect(fetched.result?.isError).toBeFalsy();
    const detail = ackText(fetched);
    const itemLine = detail.split("\n")[0] ?? "";

    // Title: broker trims. The landed title in roadmap_get's line must be the
    // TRIMMED string, and the ack's own landed-chars count must match its length.
    const landedTitle = (itemLine.split("— ")[1] ?? "").split("  #")[0] ?? "";
    expect(landedTitle).toBe(rawTitle.trim());
    const titleAckMatch = ack.match(/title: requested (\d+) chars, landed (\d+) chars/);
    expect(titleAckMatch).not.toBeNull();
    expect(Number(titleAckMatch![1])).toBe(rawTitle.length);
    expect(Number(titleAckMatch![2])).toBe(landedTitle.length);
    expect(landedTitle.length).not.toBe(rawTitle.length); // the bug only bites if these differ

    // Tags: roadmap_get's item line renders them as `#tag #tag`.
    const landedTagCount = (itemLine.match(/#[^\s#]+/g) ?? []).length;
    const tagsAckMatch = ack.match(/tags -> (\d+) item\(s\)/);
    expect(tagsAckMatch).not.toBeNull();
    expect(Number(tagsAckMatch![1])).toBe(landedTagCount);
    expect(landedTagCount).toBe(2); // "a" and "b" survive; "" and "  " do not
    expect(landedTagCount).not.toBe(4); // the bug: caller sent 4 raw entries

    // depends_on: only rendered by roadmap_get when non-empty, as a comma list.
    const dependsOnLine = detail.split("\n").find((l) => l.trim().startsWith("depends_on:"));
    const landedDependsOnCount = dependsOnLine
      ? dependsOnLine.split(":")[1]!.split(",").map((s) => s.trim()).filter(Boolean).length
      : 0;
    const dependsOnAckMatch = ack.match(/depends_on -> (\d+) item\(s\)/);
    expect(dependsOnAckMatch).not.toBeNull();
    expect(Number(dependsOnAckMatch![1])).toBe(landedDependsOnCount);
    expect(landedDependsOnCount).toBe(2); // the two real cards survive; "   " is filtered, not refused

    // target_peer_ids: non-directive kind -> broker discards them entirely.
    // Real proof of absence: neither probe id appears anywhere in roadmap_get's text.
    expect(detail).not.toContain("probe-peer-a");
    expect(detail).not.toContain("probe-peer-b");
    const targetsAckMatch = ack.match(/target_peer_ids -> (\d+) item\(s\)/);
    expect(targetsAckMatch).not.toBeNull();
    expect(Number(targetsAckMatch![1])).toBe(0);
  }, 60_000);

  test("roadmap_add's ack names all 13 fields in its domain, each with its own distinct value", async () => {
    const h = await boot();
    const dependsOn = await seedCards(h, 2);
    // Every same-category field gets a DISTINCT value/length/cardinality:
    // swapping any two extractors in ROADMAP_UPSERT_ACK_FIELDS (shared/types.ts)
    // must flip at least one of the hardcoded assertions below, not just leave
    // a field NAME sitting somewhere in the ack text (reviewer-caught trap:
    // same-length long fields / same-cardinality lists / name-only short checks).
    const title = "full coverage create probe";
    const created = await callTool(h, "roadmap_add", {
      title,
      description: "d".repeat(50),
      rationale: "r".repeat(51),
      context: "c".repeat(52),
      kind: "directive", // required for target_peer_ids to land at a nonzero count
      priority: "should",
      value: "high",
      effort: "low",
      status: "planned",
      triage: "ready-for-agent",
      directive: "clear",
      tags: ["t1"], // 1 item
      depends_on: dependsOn, // 2
      target_peer_ids: ["probe-full-a", "probe-full-b", "probe-full-c"], // 3
    });
    expect(created.result?.isError).toBeFalsy();
    const text = ackText(created);
    const line = passedFieldsLine(text);
    expect(line).not.toBe("");

    // Self-updating coverage: every field in the domain must be named on the
    // "set:" line specifically (not merely somewhere in the whole ack, which
    // would also match a field that silently fell to the "defaults:" line).
    expect(ROADMAP_ADD_ACK_FIELDS.length).toBe(14);
    for (const field of ROADMAP_ADD_ACK_FIELDS) {
      expect(line).toContain(field);
    }

    // Hardcoded, distinct-per-field value checks: this is what actually
    // catches an extractor swap between two fields of the same category.
    expect(line).toContain(`title: requested ${title.length} chars, landed ${title.length} chars`);
    expect(line).toContain("description: requested 50 chars, landed 50 chars");
    expect(line).toContain("rationale: requested 51 chars, landed 51 chars");
    expect(line).toContain("context: requested 52 chars, landed 52 chars");
    expect(line).toContain("kind -> directive");
    expect(line).toContain("priority -> should");
    expect(line).toContain("value -> high");
    expect(line).toContain("effort -> low");
    expect(line).toContain("status -> planned");
    expect(line).toContain("triage -> ready-for-agent");
    expect(line).toContain("directive -> clear");
    expect(line).toContain("tags -> 1 item(s)");
    expect(line).toContain("depends_on -> 2 item(s)");
    expect(line).toContain("target_peer_ids -> 3 item(s)");
  }, 60_000);

  test("roadmap_update's ack names every field in its domain, each with its own distinct value", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "base card for update coverage" });
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;
    const dependsOn = await seedCards(h, 2);

    const title = "full coverage update probe";
    const updated = await callTool(h, "roadmap_update", {
      id,
      title,
      description: "d".repeat(60),
      rationale: "r".repeat(61),
      context: "c".repeat(62),
      kind: "directive",
      priority: "must",
      value: "low",
      effort: "high",
      status: "in_progress", // required for `locked: true` to actually take
      triage: "needs-info",
      directive: "compact",
      tags: ["t2"], // 1 item
      depends_on: dependsOn, // 2
      target_peer_ids: ["probe-upd-a", "probe-upd-b", "probe-upd-c"], // 3
      locked: true,
      release: true,
      queue: 5,
    });
    expect(updated.result?.isError).toBeFalsy();
    const text = ackText(updated);
    const line = passedFieldsLine(text);
    expect(line).not.toBe("");

    expect(ROADMAP_UPDATE_ACK_FIELDS.length).toBe(17);
    for (const field of ROADMAP_UPDATE_ACK_FIELDS) {
      expect(line).toContain(field);
    }

    expect(line).toContain(`title: requested ${title.length} chars, landed ${title.length} chars`);
    expect(line).toContain("description: requested 60 chars, landed 60 chars");
    expect(line).toContain("rationale: requested 61 chars, landed 61 chars");
    expect(line).toContain("context: requested 62 chars, landed 62 chars");
    expect(line).toContain("kind -> directive");
    expect(line).toContain("priority -> must");
    expect(line).toContain("value -> low");
    expect(line).toContain("effort -> high");
    expect(line).toContain("status -> in_progress");
    expect(line).toContain("triage -> needs-info");
    expect(line).toContain("directive -> compact");
    expect(line).toContain("locked -> true");
    expect(line).toContain("release requested");
    expect(line).toContain("queue -> 5");
    expect(line).toContain("tags -> 1 item(s)");
    expect(line).toContain("depends_on -> 2 item(s)");
    expect(line).toContain("target_peer_ids -> 3 item(s)");
  }, 60_000);

  test("every roadmap_ tool in the live tools/list is accounted for in ROADMAP_TOOL_ACK_DOMAINS, and field-pick-list tools stay covered", async () => {
    // A table plus a membership assertion in both directions: a new roadmap_
    // tool added without a matching entry here fails this test, and a stale
    // entry left for a removed tool fails it too.
    // Two hand-written checks alone can silently miss a tool shipping with zero
    // coverage, since nothing unions or asks about the full set.
    const h = await boot();
    h.send({ jsonrpc: "2.0", id: nextRpcId, method: "tools/list", params: {} });
    const res = await readUntil(h.reader, nextRpcId, h.buffer);
    nextRpcId++;
    const leadDeck = await spawnLeadDeck(h.b);
    leadDeck.send({ jsonrpc: "2.0", id: nextRpcId, method: "tools/list", params: {} });
    const deckRes = await readUntil(leadDeck.reader, nextRpcId, leadDeck.buffer);
    nextRpcId++;
    const surfaces = [res.result?.tools ?? [], deckRes.result?.tools ?? []];
    for (const surface of surfaces) expect(surface.some((t) => t.name.startsWith("roadmap_"))).toBe(true);
    const roadmapTools = surfaces.flat().filter((t) => t.name.startsWith("roadmap_"));

    const roadmapToolNames = roadmapTools.map((t) => t.name);
    for (const name of roadmapToolNames) {
      expect(Object.keys(ROADMAP_TOOL_ACK_DOMAINS)).toContain(name);
    }
    for (const name of Object.keys(ROADMAP_TOOL_ACK_DOMAINS)) {
      expect(roadmapToolNames).toContain(name); // catches a stale entry for a removed tool
    }

    for (const [name, domain] of Object.entries(ROADMAP_TOOL_ACK_DOMAINS)) {
      if (domain === null) continue; // not a field-pick-list-shaped ack (roadmap_append_context reports a byte count, not RoadmapItem fields; roadmap_get/list/archive have no per-field ack at all)
      const tool = roadmapTools.find((t) => t.name === name)!;
      const schemaFields = Object.keys(tool.inputSchema?.properties ?? {}).filter((f) => f !== "id");
      const diff = findUncoveredAckFields(schemaFields, domain);
      expect(diff.missing).toEqual([]);
      expect(diff.extra).toEqual([]);
    }

    // The asymmetry a unioned comparison would hide: `locked` is real on
    // roadmap_update's schema/domain but absent from roadmap_add's.
    const addSchemaFields = Object.keys(
      roadmapTools.find((t) => t.name === "roadmap_add")!.inputSchema?.properties ?? {}
    );
    const updateSchemaFields = Object.keys(
      roadmapTools.find((t) => t.name === "roadmap_update")!.inputSchema?.properties ?? {}
    );
    expect(addSchemaFields).not.toContain("locked");
    expect(updateSchemaFields).toContain("locked");
  }, 60_000);

  test("roadmap_append_context's ack never contains the appended content, end to end over MCP stdio", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "append ack target" });
    expect(created.result?.isError).toBeFalsy();
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    const secretNote = "s".repeat(2000);
    const appended = await callTool(h, "roadmap_append_context", { id, text: secretNote });
    expect(appended.result?.isError).toBeFalsy();
    const ack = ackText(appended);

    expect(ack).not.toContain(secretNote);
    expect(ack.length).toBeLessThan(500);
    expect(ack).toContain("Roadmap item context appended:");
    // "appended N chars (header included)" -- N must be strictly more than
    // the 2000-char note, proving the header is really counted in, not just
    // claimed to be.
    const match = ack.match(/appended (\d+) chars \(header included\), context now (\d+) chars/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(secretNote.length);
    expect(Number(match![2])).toBeGreaterThan(secretNote.length);
  }, 60_000);

  // formatRoadmapUpsertAck's work-lock trailer had zero coverage anywhere; B1
  // is the positive case, B2 the negative control that the trailer never
  // appears for a caller holding no lock.
  // Anchored on the stable fragment "you hold this card's work-lock" rather
  // than the full line, since surrounding text in the same line changes
  // independently.
  const WORK_LOCK_TRAILER_FRAGMENT = "you hold this card's work-lock";

  test("card 4441e883 (Trou B1): a proven holder's own write on its locked card carries the work-lock trailer", async () => {
    const h = await boot();
    // roadmap_add doesn't forward `locked`, but a non-'deck' author writing
    // status=in_progress on a fresh item claims it implicitly (PLAN K2) --
    // same implicit-claim path A1/A2 exercise at the HTTP layer, here
    // reached through the MCP tool this session's own identity actually
    // uses. This session's `myInstanceToken` is what the broker just proved.
    const created = await callTool(h, "roadmap_add", {
      title: "B1: created already claimed by its own author",
      status: "in_progress",
    });
    expect(created.result?.isError).toBeFalsy();
    const ack = ackText(created);
    expect(ack).toContain(WORK_LOCK_TRAILER_FRAGMENT);
  }, 60_000);

  test("card 4441e883 (Trou B2, negative control): a NON-holder's write on someone else's locked card carries NO work-lock trailer at all", async () => {
    const holder = await boot();
    const created = await callTool(holder, "roadmap_add", {
      title: "B2: locked by the holder session, then edited by a stranger",
      status: "in_progress",
    });
    expect(created.result?.isError).toBeFalsy();
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    // A genuinely different, independently proven session against the SAME
    // broker (bootOnBroker's whole reason to exist -- see its doc comment).
    const stranger = await bootOnBroker(holder.b);
    // An ordinary write (neither status nor locked), the same shape the
    // broker-level 409 guard already lets through untouched.
    const edited = await callTool(stranger, "roadmap_update", {
      id,
      context: "an unrelated edit from a stranger while the card stays locked",
    });
    expect(edited.result?.isError).toBeFalsy();
    const ack = ackText(edited);
    expect(ack).not.toContain(WORK_LOCK_TRAILER_FRAGMENT);
    expect(ack).not.toContain("work-lock");
  }, 60_000);

  test("roadmap_update forwards release to the broker's /roadmap/upsert body", async () => {
    const owner = await boot();
    const created = await callTool(owner, "roadmap_add", {
      title: "release-wiring: locked by the owner session, released by a same-group teammate",
      status: "in_progress",
    });
    expect(created.result?.isError).toBeFalsy();
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    // A genuinely different session against the SAME broker, in the SAME
    // (default) group as the owner -- release only reaches within a group.
    const teammate = await bootOnBroker(owner.b);
    // THE MUTANT THIS PINS: if the tool handler dropped `release` (a
    // rewritten object literal, a typo'd key), the broker never sees it and
    // this non-owner write is refused 409/isError -- the same shape as
    // Trou B2's negative control above, but this time refusal would be the
    // WRONG outcome.
    const released = await callTool(teammate, "roadmap_update", {
      id,
      status: "planned",
      release: true,
    });
    expect(released.result?.isError).toBeFalsy();
    const ack = ackText(released);
    expect(ack).toContain("status -> planned");
    // THE MUTANT THIS ALSO PINS: comparing `release` against a landed column
    // (locked or otherwise) would either invert or fabricate an outcome this
    // field has no business claiming -- only the request is echoed.
    expect(ack).toContain("release requested");
    expect(ack).not.toContain("release -> true");
    expect(ack).not.toContain("release -> false");
  }, 60_000);

  test("release:false is never announced as requested", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "release:false probe" });
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    // THE MUTANT THIS PINS: a landed comparison (e.g. `landed: () => true`)
    // would print "release -> true (requested false)" -- a field the caller
    // explicitly did NOT ask for, announced as if it had been.
    const res = await callTool(h, "roadmap_update", { id, release: false, context: "unrelated edit" });
    expect(res.result?.isError).toBeFalsy();
    const ack = ackText(res);
    expect(ack).not.toContain("release requested");
    expect(ack).not.toContain("release -> true");
  }, 60_000);

  test("release:true on an unlocked card is echoed as a request, never as a claimed outcome", async () => {
    const h = await boot();
    // A fresh, unlocked card: the guard never fires, release has nothing to
    // do -- the ack must not read as though a release actually took place.
    const created = await callTool(h, "roadmap_add", { title: "release:true, nothing to release" });
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    // THE MUTANT THIS PINS: `landed: () => true` (or any landed comparison)
    // would print "release -> true", reading as an announced release when
    // nothing was released -- only "release requested" is honest here.
    const res = await callTool(h, "roadmap_update", { id, release: true });
    expect(res.result?.isError).toBeFalsy();
    const ack = ackText(res);
    expect(ack).toContain("release requested");
    expect(ack).not.toContain("release -> true");
    expect(ack).not.toContain("release -> false");
  }, 60_000);

  test("roadmap_update with a non-boolean release is refused, not silently dropped", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "release type-check probe" });
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    // THE MUTANT THIS PINS, both shapes measured: a handler that coerces
    // (`Boolean(a.release)`), re-adds the drop-on-bad-type guard, or deletes
    // the forwarding line entirely all see this call succeed instead of
    // refused -- the raw value never reaches the broker's own type check.
    const res = await callTool(h, "roadmap_update", { id, release: "yes" });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toContain("release must be a boolean");
  }, 60_000);

  test("roadmap_get folds superseded units by default and returns the raw context only on request", async () => {
    const h = await boot();
    const supersededAt = "2026-09-23T12:00:00.000Z";
    const successorAt = "2026-09-23T12:00:01.000Z";
    const supersededText = "obsolete evidence must not reach the default MCP read";
    const successorText = `current ${String.fromCodePoint(0x1f600)} evidence remains in the default MCP read`;
    const context =
      "living body" +
      buildRoadmapAppendHeader(supersededAt, "peer-a") +
      supersededText +
      `\n<<< append ${successorAt} by peer-b supersedes ${supersededAt} >>>\n` +
      successorText;
    const created = await callTool(h, "roadmap_add", { title: "folded roadmap context", context });
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;
    const livingContext = getLivingRoadmapContextUnits(context)
      .map((unit) => unit.raw)
      .join("");
    const livingLength = getRoadmapContextLiveLength(context);

    const folded = await callTool(h, "roadmap_get", { id });
    expect(folded.result?.isError).toBeFalsy();
    const foldedText = ackText(folded);
    expect(foldedText).toContain(`context (living, ${livingLength} chars): ${livingContext}`);
    expect(foldedText).toContain(`context superseded: 1 unit(s): ${supersededAt}`);
    expect(foldedText).not.toContain(supersededText);

    const raw = await callTool(h, "roadmap_get", { id, raw_context: true });
    expect(raw.result?.isError).toBeFalsy();
    expect(ackText(raw)).toContain(`context (raw agent briefing): ${context}`);
  }, 60_000);

  test("roadmap_get advertises and returns ordered raw context documents only when requested", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "document read probe", context: "live context" });
    const prefix = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;
    const db = openBrokerDb(h.b.dbPath);
    try {
      const parent = db.query("SELECT id, project_key FROM roadmap_items WHERE id LIKE ?").get(`${prefix}%`) as {
        id: string;
        project_key: string;
      };
      const documents = [
        ["20000000-0000-4000-8000-000000000002", "2026-09-24T00:00:00.000Z", "document one"],
        ["10000000-0000-4000-8000-000000000001", "2026-09-24T00:00:01.000Z", "document two"],
      ] as const;
      for (const [documentId, createdAt, raw] of documents) {
        db.run(
          "INSERT INTO roadmap_context_documents (id, roadmap_item_id, project_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
          [documentId, parent.id, parent.project_key, "probe", createdAt],
        );
        db.run(
          "INSERT INTO roadmap_context_document_units (id, document_id, source_target, raw, deported_at, position) VALUES (?, ?, ?, ?, ?, ?)",
          [`${documentId}-unit`, documentId, "body", raw, createdAt, 0],
        );
      }
    } finally {
      db.close();
    }

    const defaultRead = await callTool(h, "roadmap_get", { id: prefix });
    const defaultText = ackText(defaultRead);
    expect(defaultRead.result?.isError).toBeFalsy();
    expect(defaultText).toContain("context documents available: 2; call roadmap_get with with_documents: true to read them.");
    expect(defaultText).not.toContain("document one");
    expect(defaultText).not.toContain("document two");

    const requested = await callTool(h, "roadmap_get", { id: prefix, with_documents: true });
    const requestedText = ackText(requested);
    expect(requested.result?.isError).toBeFalsy();
    expect(requestedText).toContain("context document 20000000 (created 2026-09-24T00:00:00.000Z by probe):\ndocument one");
    expect(requestedText).toContain("context document 10000000 (created 2026-09-24T00:00:01.000Z by probe):\ndocument two");
    expect(requestedText.indexOf("document one")).toBeLessThan(requestedText.indexOf("document two"));

    const raw = await callTool(h, "roadmap_get", { id: prefix, raw_context: true, with_documents: true });
    expect(ackText(raw)).toContain("context (raw agent briefing): live context");
    expect(ackText(raw)).toContain("document one");
  }, 60_000);

  test("roadmap_get preserves whole documents and names omitted documents at the output cap", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "document output cap" });
    const prefix = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;
    const db = openBrokerDb(h.b.dbPath);
    const firstId = "30000000-0000-4000-8000-000000000003";
    const omittedIds = Array.from(
      { length: 21 },
      (_, index) => `40000000-0000-4000-8000-${String(index + 4).padStart(12, "0")}`,
    );
    const firstCreatedAt = "2026-09-24T00:00:00.000Z";
    const omissionLine = `context documents omitted: ${omittedIds.length} document(s): ${omittedIds
      .slice(0, 20)
      .map((id) => id.slice(0, 8))
      .join(", ")}, and 1 more`;
    const firstHeader = `context document ${firstId.slice(0, 8)} (created ${firstCreatedAt} by probe):\n`;
    const firstRaw = "a".repeat(65_536 - firstHeader.length - 2 - omissionLine.length);
    try {
      const parent = db.query("SELECT id, project_key FROM roadmap_items WHERE id LIKE ?").get(`${prefix}%`) as {
        id: string;
        project_key: string;
      };
      for (const [documentId, raw, createdAt] of [
        [firstId, firstRaw, firstCreatedAt],
        ...omittedIds.map((id, index) => [id, "x", `2026-09-24T00:00:${String(index + 1).padStart(2, "0")}.000Z`] as const),
      ] as const) {
        db.run(
          "INSERT INTO roadmap_context_documents (id, roadmap_item_id, project_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
          [documentId, parent.id, parent.project_key, "probe", createdAt],
        );
        db.run(
          "INSERT INTO roadmap_context_document_units (id, document_id, source_target, raw, deported_at, position) VALUES (?, ?, ?, ?, ?, ?)",
          [`${documentId}-unit`, documentId, "body", raw, createdAt, 0],
        );
      }
    } finally {
      db.close();
    }

    const response = await callTool(h, "roadmap_get", { id: prefix, with_documents: true });
    const text = ackText(response);
    expect(response.result?.isError).toBeFalsy();
    expect(text).toContain(firstRaw);
    expect(text).not.toContain(`context document ${omittedIds[0]!.slice(0, 8)} (`);
    expect(text).toContain(omissionLine);
  }, 60_000);

  test("roadmap_get omits a supplementary-plane context document that exceeds the UTF-8 budget", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "UTF-8 document output cap" });
    const prefix = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;
    const documentId = "50000000-0000-4000-8000-000000000005";
    const createdAt = "2026-09-24T00:00:00.000Z";
    const header = `context document ${documentId.slice(0, 8)} (created ${createdAt} by probe):`;
    const raw = `😀${"a".repeat(ROADMAP_CONTEXT_DOCUMENT_OUTPUT_MAX_CHARS - header.length - 2)}`;
    const db = openBrokerDb(h.b.dbPath);
    try {
      const parent = db.query("SELECT id, project_key FROM roadmap_items WHERE id LIKE ?").get(`${prefix}%`) as {
        id: string;
        project_key: string;
      };
      db.run(
        "INSERT INTO roadmap_context_documents (id, roadmap_item_id, project_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
        [documentId, parent.id, parent.project_key, "probe", createdAt],
      );
      db.run(
        "INSERT INTO roadmap_context_document_units (id, document_id, source_target, raw, deported_at, position) VALUES (?, ?, ?, ?, ?, ?)",
        [`${documentId}-unit`, documentId, "body", raw, createdAt, 0],
      );
    } finally {
      db.close();
    }

    const response = await callTool(h, "roadmap_get", { id: prefix, with_documents: true });
    const text = ackText(response);
    expect(response.result?.isError).toBeFalsy();
    expect(text).not.toContain(raw);
    expect(text).toContain(`context documents omitted: 1 document(s): ${documentId.slice(0, 8)}`);
  }, 60_000);

  test("roadmap_get reports a document read failure to the agent and the broker log", async () => {
    const h = await boot();
    const created = await callTool(h, "roadmap_add", { title: "document read failure" });
    const prefix = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;
    const db = openBrokerDb(h.b.dbPath);
    try {
      db.run("DROP TABLE roadmap_context_document_units");
    } finally {
      db.close();
    }

    const response = await callTool(h, "roadmap_get", { id: prefix, with_documents: true });
    expect(response.result?.isError).toBe(true);
    expect(ackText(response)).toContain("context document read failed");
    const log = await Bun.file(join(h.b.tmpDir, "logs", "broker.log")).text();
    expect(log).toContain("/roadmap/context-document/list: document read failed");
  }, 60_000);

  test("roadmap_append_context exposes supersedes and preserves its clause through MCP", async () => {
    const h = await boot();
    const listId = nextRpcId++;
    h.send({ jsonrpc: "2.0", id: listId, method: "tools/list", params: {} });
    const listed = await readUntil(h.reader, listId, h.buffer);
    const tools = listed.result?.tools ?? [];
    const appendFields = tools.find((tool) => tool.name === "roadmap_append_context")?.inputSchema?.properties ?? {};
    const getFields = tools.find((tool) => tool.name === "roadmap_get")?.inputSchema?.properties ?? {};
    expect(appendFields).toHaveProperty("supersedes");
    expect(getFields).toHaveProperty("raw_context");
    expect(getFields).toHaveProperty("with_documents");

    const supersededAt = "2026-09-23T12:01:00.000Z";
    const supersededText = "obsolete append retained only for the raw audit";
    const existingContext = buildRoadmapAppendHeader(supersededAt, "peer-a") + supersededText;
    const created = await callTool(h, "roadmap_add", { title: "superseding append", context: existingContext });
    const id = ackText(created).match(/Roadmap item created: ([0-9a-f]{8})/)![1]!;

    const append = await callTool(h, "roadmap_append_context", {
      id,
      text: "the replacement append",
      supersedes: [supersededAt],
    });
    expect(append.result?.isError).toBeFalsy();

    const raw = await callTool(h, "roadmap_get", { id, raw_context: true });
    expect(ackText(raw)).toContain(`supersedes ${supersededAt}`);

    const folded = await callTool(h, "roadmap_get", { id });
    expect(ackText(folded)).not.toContain(supersededText);
  }, 60_000);
});

describe("findUncoveredAckFields (pure, synthetic)", () => {
  test("catches both a stale domain entry and a missing schema field", () => {
    const { missing, extra } = findUncoveredAckFields(["a", "b", "c"], ["a", "b", "z"]);
    expect(missing).toEqual(["c"]); // schema has "c", domain forgot it
    expect(extra).toEqual(["z"]); // domain has "z", schema no longer does
  });

  test("reports no drift when the two sets match exactly", () => {
    const { missing, extra } = findUncoveredAckFields(["a", "b"], ["b", "a"]);
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });
});
