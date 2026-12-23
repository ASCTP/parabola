import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer } from "../../src/api.js";
import {
  MemoryTransferStore,
  TransferConflictError,
  TransferEvidenceError,
  reconcileTransfer,
} from "../../src/execution/index.js";
import { HttpRequestError, readJson } from "../../src/http-json.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/index.js";
import { InvalidStateTransitionError } from "../../src/kernel/errors.js";
import { transition } from "../../src/kernel/state.js";
import { createSettlementRuntime } from "../../src/runtime.js";
import { type StoreServer, createStoreServer } from "../../src/store-server.js";
import {
  WebhookConfigurationError,
  WebhookReplayGuard,
  assertWebhookEndpoint,
  assertWebhookEndpoints,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../../src/webhooks/index.js";

const serversToClose: Array<ApiServer | StoreServer> = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const server = serversToClose.pop();
    if (server) {
      await server.close();
    }
  }
});

function mockIncomingMessage(
  body: string,
  contentType = "application/json",
): IncomingMessage {
  const stream = Readable.from([Buffer.from(body, "utf8")]) as IncomingMessage;
  stream.headers = { "content-type": contentType };
  return stream;
}

describe("Threat model mitigations", () => {
  it("TM-01: operations API rejects missing or invalid bearer tokens", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const runtime = createSettlementRuntime(store);
    const api = createApiServer({
      runtime,
      store,
      cursorStore,
      token: "secret-api-token-0123456789abcdefghijklmn",
      port: 0,
    });
    serversToClose.push(api);
    const { url } = await api.listen();

    const noAuth = await fetch(`${url}/transfers`);
    expect(noAuth.status).toBe(401);

    const wrongAuth = await fetch(`${url}/transfers`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrongAuth.status).toBe(401);

    const validAuth = await fetch(`${url}/transfers`, {
      headers: {
        authorization: "Bearer secret-api-token-0123456789abcdefghijklmn",
      },
    });
    expect(validAuth.status).toBe(200);
  });

  it("TM-02: remote store server rejects missing or invalid bearer tokens", async () => {
    const storeServer = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      token: "secret-store-token-0123456789abcdefghijklmn",
      port: 0,
    });
    serversToClose.push(storeServer);
    const { url } = await storeServer.listen();

    const noAuth = await fetch(`${url}/transfers`);
    expect(noAuth.status).toBe(401);

    const wrongAuth = await fetch(`${url}/transfers`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrongAuth.status).toBe(401);

    const validAuth = await fetch(`${url}/transfers`, {
      headers: {
        authorization: "Bearer secret-store-token-0123456789abcdefghijklmn",
      },
    });
    expect(validAuth.status).toBe(200);
  });

  it("TM-03: webhook signature verification rejects tampered payloads and wrong secrets", () => {
    const payload = JSON.stringify({
      id: "evt_1",
      type: "transfer.completed",
    });
    const secret = "whsec_test_secret_value";
    const timestamp = 1_700_000_000;
    const header = signWebhookPayload(secret, timestamp, payload);

    expect(
      verifyWebhookSignature({
        secret,
        header,
        body: payload,
        now: timestamp,
      }),
    ).toBe(true);

    // Tampered payload must fail
    const tampered = JSON.stringify({
      id: "evt_1",
      type: "transfer.failed",
    });
    expect(
      verifyWebhookSignature({
        secret,
        header,
        body: tampered,
        now: timestamp,
      }),
    ).toBe(false);

    // Wrong secret must fail
    expect(
      verifyWebhookSignature({
        secret: "whsec_wrong_secret",
        header,
        body: payload,
        now: timestamp,
      }),
    ).toBe(false);
  });

  it("TM-04: webhook replay guard rejects duplicate deliveries and stale timestamps", () => {
    const payload = JSON.stringify({ id: "evt_replay_1" });
    const secret = "whsec_replay_secret";
    const timestamp = 1_700_000_000;
    const header = signWebhookPayload(secret, timestamp, payload);

    // Stale timestamp outside tolerance window must fail
    expect(
      verifyWebhookSignature({
        secret,
        header,
        body: payload,
        now: timestamp + 600,
        toleranceSeconds: 300,
      }),
    ).toBe(false);

    // Replay guard accepts first delivery and rejects replay
    const guard = new WebhookReplayGuard({ ttlMs: 60_000 });
    expect(guard.accept("del_1", 1_700_000_000_000)).toBe(true);
    expect(guard.accept("del_1", 1_700_000_010_000)).toBe(false);
  });

  it("TM-05: webhook endpoint validation rejects unsafe schemes, empty secrets, and duplicate IDs", () => {
    expect(() =>
      assertWebhookEndpoint({
        id: "ep_file",
        url: "file:///etc/passwd",
        secret: "whsec_123",
      }),
    ).toThrow(WebhookConfigurationError);

    expect(() =>
      assertWebhookEndpoint({
        id: "ep_empty_secret",
        url: "https://example.com/webhook",
        secret: "",
      }),
    ).toThrow(WebhookConfigurationError);

    expect(() =>
      assertWebhookEndpoints([
        {
          id: "ep_dup",
          url: "https://example.com/a",
          secret: "whsec_a",
        },
        {
          id: "ep_dup",
          url: "https://example.com/b",
          secret: "whsec_b",
        },
      ]),
    ).toThrow(WebhookConfigurationError);
  });

  it("TM-06: HTTP JSON parser rejects oversized bodies, wrong content-type, and malformed JSON", async () => {
    await expect(
      readJson(mockIncomingMessage('{"a":1}', "text/plain"), 1024),
    ).rejects.toMatchObject({ status: 415 });

    await expect(
      readJson(mockIncomingMessage("x".repeat(65)), 64),
    ).rejects.toMatchObject({ status: 413 });

    await expect(
      readJson(mockIncomingMessage("{not-valid-json"), 1024),
    ).rejects.toBeInstanceOf(HttpRequestError);
  });

  it("TM-07: idempotent executor rejects reused idempotency keys with mismatched parameters", async () => {
    const store = new MemoryTransferStore();
    await store.create({
      idempotencyKey: "key-mismatch-1",
      phase: "minted",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10.00",
      recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
      burnTxHash: "0xabc",
      mintTxHash: "def",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });

    const runtime = createSettlementRuntime(store);
    await expect(
      runtime.execute(
        {
          from: "arc",
          to: "stellar",
          amount: "99.00",
          speed: "fast",
          recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
          signer: {
            walletClient: {
              account: "0x1111111111111111111111111111111111111111",
            },
          } as never,
        },
        {
          idempotencyKey: "key-mismatch-1",
        },
      ),
    ).rejects.toBeInstanceOf(TransferConflictError);
  });

  it("TM-08: reconciler rejects conflicting burn or mint transaction evidence", async () => {
    const store = new MemoryTransferStore();
    await store.create({
      idempotencyKey: "key-evidence-1",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "5.00",
      recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
      burnTxHash: "0xoriginalburn",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });

    await expect(
      reconcileTransfer(store, {
        idempotencyKey: "key-evidence-1",
        evidence: { burnTxHash: "0xconflictingburn" },
      }),
    ).rejects.toBeInstanceOf(TransferEvidenceError);
  });

  it("TM-09: transfer store lease mutual exclusion prevents concurrent double-execution", async () => {
    const store = new MemoryTransferStore();
    await store.create({
      idempotencyKey: "key-lease-1",
      phase: "planned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "1.00",
      recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });

    const first = await store.claim("key-lease-1", "worker-a", 30_000);
    expect(first.status).toBe("claimed");

    const second = await store.claim("key-lease-1", "worker-b", 30_000);
    expect(second.status).toBe("busy");
  });

  it("TM-10: settlement state machine rejects illegal state transitions", () => {
    expect(() => transition("minted", { type: "BURN_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => transition("pending", { type: "BURN_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
    // A confirmed mint from planned is accepted: the kernel records the mint it observed.
    expect(transition("planned", { type: "MINT_CONFIRMED" })).toBe("minted");
  });

  it("every mitigation test referenced in docs/THREAT_MODEL.md exists in this suite", () => {
    const threatModelPath = resolve(process.cwd(), "docs/THREAT_MODEL.md");
    const threatModelDoc = readFileSync(threatModelPath, "utf8");
    const thisTestFile = readFileSync(
      resolve(process.cwd(), "tests/security/threat-model.test.ts"),
      "utf8",
    );

    const matches = [...threatModelDoc.matchAll(/\*\*Test:\*\*\s*`([^`]+)`/g)];
    expect(matches.length).toBeGreaterThanOrEqual(10);

    for (const match of matches) {
      const testName = match[1];
      expect(
        thisTestFile,
        `Threat model references missing test: ${testName}`,
      ).toContain(`"${testName}"`);
    }
  });
});
