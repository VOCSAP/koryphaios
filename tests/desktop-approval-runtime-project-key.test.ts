import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalRuntime, approvalCredFileName } from "../desktop/src/main/approval-runtime.ts";
import { INBOX_GATES, verifyInboxProof } from "../shared/approval.ts";
import type { SecretCipher } from "../desktop/src/main/scope-secrets.ts";
import { onDeckError } from "../desktop/src/main/log.ts";
import { withOperatorTrustBroker } from "./_operator-trust-broker.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-approval-runtime-projectkey-"));
  dirs.push(d);
  return d;
}

const fakeCipher: SecretCipher = {
  isAvailableAsync: async () => true,
  encryptAsync: async (s: string) => Buffer.from(`X${s}`, "utf8"),
  decryptAsync: async (b: Buffer) => b.toString("utf8").slice(1),
};

const originalFetch = globalThis.fetch;
function stubMintSuccess(): void {
  globalThis.fetch = withOperatorTrustBroker((async () =>
    new Response(JSON.stringify({ token_id: "tok_test", capabilities: { inbox_provenance: 1 }, expires_at: new Date(Date.now() + 3600_000).toISOString() }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch);
}

function readCredentialOrigin(stateDir: string, projectKey: string): Record<string, unknown> {
  const raw = readFileSync(join(stateDir, approvalCredFileName(projectKey, "run-test", "g-runtime")), "utf8");
  return (JSON.parse(raw) as { origin: Record<string, unknown> }).origin;
}

describe("ApprovalRuntime.signAsRun", () => {
  test("signs for one door with the published run credential, and only while that credential is the published one", async () => {
    stubMintSuccess();
    try {
      const stateDir = tmp();
      const runtime = new ApprovalRuntime({
        stateDir,
        cipher: fakeCipher,
        endpoint: () => ({ url: "http://broker.local", token: "" }),
        runId: "run-test",
        host: "test-host", groupId: () => "g-runtime",
        projectKey: () => "local:signasrun",
      });
      const payload = { project_key: "local:signasrun", lots: true };
      const gate = INBOX_GATES.dispatchRequestList;
      expect(runtime.signAsRun(payload, gate), "nothing is published yet").toBeNull();
      expect(await runtime.arm()).toBe(true);
      const file = join(stateDir, approvalCredFileName("local:signasrun", "run-test", "g-runtime"));
      const cred = JSON.parse(readFileSync(file, "utf8")) as { publicKey: string; tokenId: string; operatorId: string };

      const proof = runtime.signAsRun(payload, gate)!;

      expect([proof.kind, proof.token_id, proof.operator_id]).toEqual(["session", cred.tokenId, cred.operatorId]);
      expect(verifyInboxProof(cred.publicKey, payload, proof, gate)).toEqual({ ok: true });
      expect(verifyInboxProof(cred.publicKey, payload, proof, INBOX_GATES.lotExecutionState).ok).toBe(false);

      writeFileSync(file, JSON.stringify({ ...cred, tokenId: "another-run" }), "utf8");
      expect(runtime.signAsRun(payload, gate), "a file holding another token signs nothing").toBeNull();
      writeFileSync(file, JSON.stringify(cred), "utf8");
      await runtime.disarm();
      expect(runtime.signAsRun(payload, gate)).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("ApprovalRuntime.signAsRun traces", () => {
  test("an unusable credential file is traced once, again after a good read, and again under a new run root", async () => {
    stubMintSuccess();
    const traces: string[] = [];
    onDeckError((_scope, text) => traces.push(text));
    try {
      const stateDir = tmp();
      const runtime = new ApprovalRuntime({
        stateDir,
        cipher: fakeCipher,
        endpoint: () => ({ url: "http://broker.local", token: "" }),
        runId: "run-test",
        host: "test-host", groupId: () => "g-runtime",
        projectKey: () => "local:signtrace",
      });
      const file = join(stateDir, approvalCredFileName("local:signtrace", "run-test", "g-runtime"));
      const unusable = (): number => traces.filter((text) => text.includes("run credential file")).length;
      const sign = (): unknown => runtime.signAsRun({ lots: true }, INBOX_GATES.dispatchRequestList);
      expect(await runtime.arm()).toBe(true);
      const good = readFileSync(file, "utf8");

      writeFileSync(file, "{", "utf8");
      expect([sign(), sign(), sign(), unusable()]).toEqual([null, null, null, 1]);

      writeFileSync(file, good, "utf8");
      expect(sign()).not.toBeNull();
      writeFileSync(file, "{", "utf8");
      expect([sign(), sign(), unusable()]).toEqual([null, null, 2]);

      await runtime.disarm();
      expect(await runtime.arm()).toBe(true);
      writeFileSync(file, "{", "utf8");
      expect([sign(), sign(), unusable()]).toEqual([null, null, 3]);
    } finally {
      onDeckError(() => {});
      globalThis.fetch = originalFetch;
    }
  });
});

describe("ApprovalRuntime.arm() writes origin.project_key", () => {
  test("a supplied projectKey() is written into origin.project_key", async () => {
    stubMintSuccess();
    try {
      const stateDir = tmp();
      const runtime = new ApprovalRuntime({
        stateDir,
        cipher: fakeCipher,
        endpoint: () => ({ url: "http://broker.local", token: "" }),
        runId: "run-test",
        host: "test-host", groupId: () => "g-runtime",
        projectKey: () => "local:deadbeefcafebabe",
      });
      const armed = await runtime.arm();
      expect(armed).toBe(true);
      const origin = readCredentialOrigin(stateDir, "local:deadbeefcafebabe");
      expect(origin.project_key).toBe("local:deadbeefcafebabe");
      expect(origin.host).toBe("test-host");
      expect(typeof origin.os_user_hash).toBe("string");
      expect((origin.os_user_hash as string).length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("omitting projectKey() writes an empty project_key", async () => {
    stubMintSuccess();
    try {
      const stateDir = tmp();
      const runtime = new ApprovalRuntime({
        stateDir,
        cipher: fakeCipher,
        endpoint: () => ({ url: "http://broker.local", token: "" }),
        runId: "run-test",
        host: "test-host", groupId: () => "g-runtime",
        // projectKey intentionally omitted.
      });
      const armed = await runtime.arm();
      expect(armed).toBe(true);
      const origin = readCredentialOrigin(stateDir, "");
      expect(origin.project_key).toBe("");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a THROWING projectKey() degrades to an empty project_key -- never fails arm(), never touches identity", async () => {
    stubMintSuccess();
    try {
      const stateDir = tmp();
      const runtime = new ApprovalRuntime({
        stateDir,
        cipher: fakeCipher,
        endpoint: () => ({ url: "http://broker.local", token: "" }),
        runId: "run-test",
        host: "test-host", groupId: () => "g-runtime",
        projectKey: () => {
          throw new Error("git shelled out and failed");
        },
      });
      const armed = await runtime.arm();
      expect(armed).toBe(true);
      expect(runtime.operator?.operatorId).toMatch(/^[0-9a-f]{16}$/);
      const origin = readCredentialOrigin(stateDir, "");
      expect(origin.project_key).toBe("");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
