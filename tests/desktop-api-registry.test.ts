// api-registry.ts imports `ipcMain` from 'electron' at module scope, which
// bun test cannot resolve outside a real Electron process (SyntaxError:
// export not found in the electron npm package's stub index.js) -- 'electron'
// is mocked BEFORE the import so the module loads at all. isLocalIpcEvent
// itself never touches ipcMain, only the module's top-level import does.
import { test, expect, mock } from "bun:test";
import type { AtomicPort } from "../desktop/src/main/dispatch.ts";
import type { RoadmapItem } from "../desktop/src/shared/types.ts";

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, fn), on: () => {} },
}));

const { isLocalIpcEvent, regHandle, regOn, invokeRemote, sendRemote } = await import("../desktop/src/main/api-registry.ts");
const { isRemoteCall } = await import("../desktop/src/main/remote-call.ts");
const { previewHandler } = await import("../desktop/src/main/image-preview-service.ts");
const { CompanionServer } = await import("../desktop/src/main/companion-server.ts");
const { createAssigner, registerAssignChannel } = await import("../desktop/src/main/dispatch.ts");

// Card 64f8f629: isLocalIpcEvent answers the POSITIVE question ("is this
// genuinely local") on purpose -- every value below that this function does
// not recognize must fall on the UNATTENDED side, never the attended one.
// A mutation that flips the polarity (e.g. `!isRemoteEvent`-shaped logic)
// must turn at least one of these red.
test("isLocalIpcEvent: undefined and null are not local", () => {
  expect(isLocalIpcEvent(undefined)).toBe(false);
  expect(isLocalIpcEvent(null)).toBe(false);
});

test("isLocalIpcEvent: a plain empty object is not local", () => {
  expect(isLocalIpcEvent({})).toBe(false);
});

// The companion's REMOTE_EVENT sentinel shape, forged by hand rather than
// imported (api-registry.ts does not export it): a caller impersonating this
// shape must NOT read as local, proving the check is not structural on
// `remote` at all.
test("isLocalIpcEvent: an object shaped like the REMOTE_EVENT sentinel is not local", () => {
  expect(isLocalIpcEvent({ remote: true })).toBe(false);
});

test("isLocalIpcEvent: an object carrying a `sender` property is local", () => {
  expect(isLocalIpcEvent({ sender: {} })).toBe(true);
});

test("shell:preview-image: a companion call through the real registry is refused and never reaches the service, a real ipcMain event does", async () => {
  const asked: unknown[][] = [];
  const service = {
    preview: async (id: number, target: unknown) => (asked.push([id, target]), { ok: true as const, dataUrl: "d", width: 1, height: 1 }),
  };
  regHandle("shell:preview-image", previewHandler(service, isLocalIpcEvent));

  expect(await invokeRemote("shell:preview-image", ["/a.png"])).toEqual({ ok: false, reason: "unavailable" });
  expect(asked, "the remote event must not read a file").toEqual([]);

  const local = ipcHandlers.get("shell:preview-image")!;
  expect(await local({ sender: { id: 7 } }, "/a.png")).toMatchObject({ ok: true });
  expect(asked).toEqual([[7, "/a.png"]]);
});

/** One `req` frame from an authenticated companion socket, answered as the socket would receive it. */
function companionRequest(ch: string, args: unknown[]): Promise<unknown> {
  const server = new CompanionServer({ staticDir: "", stateDir: "", journal: () => {}, onStatus: () => {} });
  return new Promise((resolve) => {
    const ws = { readyState: 1, send: (frame: string) => resolve(JSON.parse(frame)) };
    (server as unknown as { dispatch: (ctx: unknown, frame: unknown) => void }).dispatch({ ws }, { t: "req", id: 4, ch, args });
  });
}

test("a companion request on a blocked channel is answered remote-blocked and never reaches its handler", async () => {
  let reached = 0;
  regHandle("roadmapLot:delete", () => ++reached);
  regHandle("roadmapLot:list", () => ++reached);
  expect(await companionRequest("roadmapLot:delete", ["lot-1"])).toEqual({ t: "res", id: 4, ok: false, error: "remote-blocked" });
  expect(reached).toBe(0);
  expect(await companionRequest("roadmapLot:list", [])).toEqual({ t: "res", id: 4, ok: true, value: 1 });
});

test("a companion assignment of a named lot card is refused with nothing posted, the same one at the machine is sent", async () => {
  const card = {
    id: "dddddddd-0000-0000-0000-00000000000d",
    title: "Named",
    kind: "feature",
    status: "planned",
    queue: null,
    depends_on: [],
    target_peer_ids: [],
    lot_id: "lot-release",
    content_rev: 1,
    dispatch_state_tag: "a".repeat(64)
  } as unknown as RoadmapItem;
  const posted: string[] = [];
  const port: AtomicPort = {
    capability: { version: 1, broker_id: "b", max_operation_ms: 600_000, max_members: 5, registry_capacity: 5, lots: 1 },
    projectKey: "project",
    groupId: "group",
    runRef: "run",
    newOperationId: () => "operation",
    post: async (action, intent) => {
      posted.push(action);
      return { delivery: "sent", operation_id: intent.operation_id, message_id: 1, cards: [{ id: card.id, title: card.title, kind: "feature" }] };
    }
  };
  registerAssignChannel(
    regHandle,
    isLocalIpcEvent,
    createAssigner({
      openRun: async () => ({
        port,
        read: async () => card,
        announce: async () => 0,
        write: async () => ({ written: true, item: card }),
        state: async () => ({
          lot_id: "lot-release",
          closed_epoch: 0,
          execution: { epoch: 1, state: "running", group_id: "group", controller_peer_id: "lead", started_at: "t", interrupted_at: null, interrupted_reason: null, own: true },
          open_sends: [],
          queue: []
        }),
        lotName: async () => "Release"
      }),
      journal: () => {},
      warn: () => {},
      traceError: () => {},
      reportError: () => {},
      trace: () => {}
    })
  );
  expect(await companionRequest("roadmap:assign", [card.id, "lead"])).toMatchObject({ ok: true, value: { sent: false, reason: "lot_remote" } });
  expect(posted).toEqual([]);
  expect(await ipcHandlers.get("roadmap:assign")!({ sender: {} }, card.id, "lead")).toMatchObject({ sent: true });
  expect(posted).toEqual(["execute"]);
});

test("a handler reads isRemoteCall() as true for a companion call, after its awaits, and as false for a local call, on any channel", async () => {
  const seen: Array<[string, boolean, boolean]> = [];
  const reading = (label: string) => async (_event: unknown) => {
    const first = isRemoteCall();
    await new Promise((resolve) => setTimeout(resolve, 0));
    seen.push([label, first, isRemoteCall()]);
    return { ok: true };
  };
  regHandle("template:apply", reading("template:apply"));
  regHandle("workspace:restore", reading("workspace:restore"));

  await invokeRemote("template:apply", ["/t.json", "replace"]);
  await invokeRemote("workspace:restore", ["w1"]);
  await ipcHandlers.get("template:apply")!({ sender: {} }, "/t.json", "replace");

  expect(seen).toEqual([
    ["template:apply", true, true],
    ["workspace:restore", true, true],
    ["template:apply", false, false]
  ]);
  expect(isRemoteCall(), "the marker does not outlive the call").toBe(false);
});

test("a companion send reads isRemoteCall() as true too", async () => {
  const seen: boolean[] = [];
  regOn("pty:input", () => void seen.push(isRemoteCall()));
  sendRemote("pty:input", []);
  expect(seen).toEqual([true]);
});
