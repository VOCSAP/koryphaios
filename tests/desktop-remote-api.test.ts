// Runs the real companion shim (connectRemoteApi) over a fake WebSocket, to see
// what the page keeps from its URL fragment and what it leaves in the address bar.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "https://10.0.0.20:8443/" });

import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import * as sharedCompanion from "../desktop/src/shared/companion.ts";
import { reachedWithin } from "./_bounded-await";

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

mock.module("@shared/companion", () => sharedCompanion);

class FakeSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  // 1005 is what a browser reports for a close that carries no status.
  close(code = 1005): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code });
  }
}

(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;

const REMOTE = "../desktop/src/renderer/src/remote-api.ts";
const ID = "0bc8cbab-3a77-440d-b5ea-d1bc649e2907";

type RemoteApi = typeof import("../desktop/src/renderer/src/remote-api.ts");

// A fresh module record per test: the shim keeps its socket and state at module level.
async function freshShim(name: string): Promise<RemoteApi> {
  return (await import(`${REMOTE}?${name}`)) as RemoteApi;
}

beforeEach(() => {
  sessionStorage.clear();
  FakeSocket.last = null;
});

test("a page opened on #t=&a= ignores the token, hellos with its stored credential, hands the approval out once and leaves an empty fragment", async () => {
  const shim = await freshShim("welcome");
  sessionStorage.setItem(sharedCompanion.COMPANION_CRED_STORAGE_KEY, "cred-1");
  window.location.hash = `#t=tok_1&a=${ID}`;
  const connected = shim.connectRemoteApi();
  const sock = FakeSocket.last!;
  sock.readyState = FakeSocket.OPEN;
  sock.onopen?.();
  expect(JSON.parse(sock.sent[0]!)).toEqual({ t: "hello", cred: "cred-1" });
  expect(sock.sent.join(""), "a fragment token pairs nothing and is never sent").not.toContain("tok_1");
  sock.onmessage?.({ data: JSON.stringify({ t: "welcome", cred: "" }) });
  await connected;
  sock.readyState = FakeSocket.CLOSED;
  expect(shim.takeDeepLinkApproval()).toBe(ID);
  expect(shim.takeDeepLinkApproval(), "the approval is handed out once").toBeNull();
  expect(window.location.hash).toBe("");
});

test("a resumed page opened on #a= alone also clears its fragment before connecting", async () => {
  const shim = await freshShim("resume");
  sessionStorage.setItem(sharedCompanion.COMPANION_CRED_STORAGE_KEY, "cred-2");
  window.location.hash = `#a=${ID}`;
  const connected = shim.connectRemoteApi();
  expect(window.location.hash).toBe("");
  const sock = FakeSocket.last!;
  sock.onopen?.();
  expect(JSON.parse(sock.sent[0]!)).toEqual({ t: "hello", cred: "cred-2" });
  sock.onmessage?.({ data: JSON.stringify({ t: "welcome", cred: "" }) });
  await connected;
  expect(shim.takeDeepLinkApproval()).toBe(ID);
});

test("a page opened on a token alone has no credential: it opens no socket and clears the fragment", async () => {
  const shim = await freshShim("tokenonly");
  window.location.hash = "#t=tok_3";
  await expect(reachedWithin(shim.connectRemoteApi(), "connectRemoteApi()", 1500)).rejects.toThrow("no-credential");
  expect(FakeSocket.last, "no socket without a credential").toBeNull();
  expect(window.location.hash).toBe("");
});

test("a connection refused before welcome leaves neither the token nor the approval in the URL", async () => {
  const shim = await freshShim("refused");
  sessionStorage.setItem(sharedCompanion.COMPANION_CRED_STORAGE_KEY, "cred-3");
  window.location.hash = `#t=tok_2&a=${ID}`;
  const connected = shim.connectRemoteApi();
  expect(window.location.hash, "cleared before the socket is even answered").toBe("");
  FakeSocket.last!.close(1006);
  await expect(connected).rejects.toThrow("companion connection refused");
  expect(window.location.href).not.toContain("tok_2");
  expect(window.location.href).not.toContain(ID);
});

async function connectedShim(name: string): Promise<{ shim: RemoteApi; sock: FakeSocket }> {
  const shim = await freshShim(name);
  sessionStorage.setItem(sharedCompanion.COMPANION_CRED_STORAGE_KEY, "cred-live");
  window.location.hash = "";
  const connected = shim.connectRemoteApi();
  const sock = FakeSocket.last!;
  welcome(sock);
  await connected;
  return { shim, sock };
}

function welcome(sock: FakeSocket): void {
  sock.readyState = FakeSocket.OPEN;
  sock.onopen?.();
  sock.onmessage?.({ data: JSON.stringify({ t: "welcome", cred: "" }) });
}

// The reconnect backoff runs on setTimeout: queued here and fired by hand.
async function withHeldTimers(run: (queued: (() => void)[]) => Promise<void>): Promise<void> {
  const real = globalThis.setTimeout;
  const queued: (() => void)[] = [];
  globalThis.setTimeout = ((cb: () => void) => queued.push(cb)) as unknown as typeof setTimeout;
  try {
    await run(queued);
  } finally {
    globalThis.setTimeout = real;
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test("a 4403 close is terminal: revoked, pending calls rejected, no reconnection, retry inert", async () => {
  const { shim, sock } = await connectedShim("revoked");
  await withHeldTimers(async (queued) => {
    const inflight = window.api.listSessions().catch((e: Error) => e.message);
    sock.close(4403);
    expect(shim.remoteState(), "4403 is read as a revocation").toBe("revoked");
    expect(await inflight).toBe("host disconnected");
    expect(queued.length, "no backoff is armed for a revoked device").toBe(0);
    shim.retryRemoteConnection();
    await settle();
    expect(shim.remoteState(), "retry leaves a revoked device revoked").toBe("revoked");
    expect(queued.length, "retry arms no backoff").toBe(0);
    expect(FakeSocket.last, "no new socket is opened").toBe(sock);
  });
});

test("a 4403 close met by a reconnect attempt ends the retry loop", async () => {
  const { shim, sock } = await connectedShim("revokedloop");
  await withHeldTimers(async (queued) => {
    sock.close(1006);
    queued.shift()!();
    await settle();
    const second = FakeSocket.last!;
    expect(second, "the first backoff opened a new socket").not.toBe(sock);
    second.close(4403);
    await settle();
    expect(shim.remoteState(), "the loop keeps the revoked state").toBe("revoked");
    expect(queued.length, "no further backoff after 4403").toBe(0);
    expect(FakeSocket.last).toBe(second);
  });
});

test("a subscriber is told the current state at once, a revocation that preceded it included", async () => {
  const { shim, sock } = await connectedShim("latesub");
  const live: string[] = [];
  shim.onRemoteState((s) => live.push(s))();
  expect(live).toEqual(["connected"]);
  sock.close(4403);
  const late: string[] = [];
  shim.onRemoteState((s) => late.push(s));
  expect(late).toEqual(["revoked"]);
});

test.each([1001, 1006])("a %i close is not a revocation: the shim reconnects", async (code) => {
  const { shim, sock } = await connectedShim(`ordinary${code}`);
  await withHeldTimers(async (queued) => {
    sock.close(code);
    expect(shim.remoteState()).toBe("connecting");
    expect(queued.length, "a backoff is armed").toBe(1);
    queued.shift()!();
    await settle();
    expect(FakeSocket.last).not.toBe(sock);
    welcome(FakeSocket.last!);
    await settle();
    expect(shim.remoteState()).toBe("connected");
  });
});
