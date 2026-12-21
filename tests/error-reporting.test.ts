import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiServer,
  createStoreServer,
  type ApiServer,
  type StoreServer,
} from "../src/api.js";
import {
  AttestationNotReadyError,
  IrisRequestError,
  SubmissionTimeoutError,
  TransferError,
} from "../src/errors.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import {
  TransferConflictError,
  TransferNotFoundError,
  TransferPersistenceError,
} from "../src/execution/errors.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { InvalidStateTransitionError } from "../src/kernel/errors.js";
import {
  isUnexpectedError,
  MemoryErrorReporter,
  REDACTED_VALUE,
  reportUnexpectedError,
  scrubErrorContext,
  type ErrorReporter,
} from "../src/observability.js";
import { createSettlementRuntime } from "../src/runtime.js";
import { WebhookDispatcher } from "../src/webhooks/dispatcher.js";
import { MemoryWebhookDeliveryStore } from "../src/webhooks/memory-store.js";
import { createIndexerWorker } from "../src/worker.js";

const servers: Array<ApiServer | StoreServer> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await server.close();
    }
  }
});

const SAMPLE_RECORD: TransferRecord = {
  idempotencyKey: "tx-1",
  phase: "planned",
  from: "arc",
  to: "stellar",
  network: "mainnet",
  amount: "10",
  recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
  createdAt: 1,
  updatedAt: 1,
};

describe("error classification and deduplication (#125)", () => {
  it("does not report expected typed errors and reports unexpected errors exactly once", () => {
    const reporter = new MemoryErrorReporter();
    const expectedErrors = [
      new AttestationNotReadyError("not ready", "0xabc"),
      new SubmissionTimeoutError("timeout", "0xabc"),
      new TransferError("wait", "0xabc", undefined, "ATTESTATION_NOT_READY"),
      new IrisRequestError("upstream 502", 502),
      new TransferNotFoundError("tx-404"),
      new TransferConflictError("in_progress", SAMPLE_RECORD),
      new RangeError("bad limit"),
    ];

    for (const err of expectedErrors) {
      expect(isUnexpectedError(err)).toBe(false);
      expect(
        reportUnexpectedError(reporter, err, { component: "runtime" }),
      ).toBe(false);
    }
    expect(reporter.snapshot()).toHaveLength(0);

    // Typed unexpected errors + plain exceptions
    const persistenceErr = new TransferPersistenceError(
      "disk full",
      SAMPLE_RECORD,
    );
    const stateErr = new InvalidStateTransitionError("minted", "BURN_STARTED");
    const unknownErr = new Error("unexpected db crash");
    const flaggedErr = Object.assign(new TransferNotFoundError("tx-x"), {
      unexpected: true,
    });

    for (const err of [persistenceErr, stateErr, unknownErr, flaggedErr]) {
      expect(isUnexpectedError(err)).toBe(true);
      expect(
        reportUnexpectedError(reporter, err, {
          component: "runtime",
          transferKey: "tx-1",
          phase: "execute",
          traceId: "trace-123",
        }),
      ).toBe(true);
      // Second report of the same Error object (e.g. after bubbling) is deduplicated
      expect(
        reportUnexpectedError(reporter, err, {
          component: "api",
          phase: "/transfers",
        }),
      ).toBe(false);
    }

    expect(reporter.snapshot()).toHaveLength(4);
  });
});

describe("context scrubbing (#125)", () => {
  it("scrubs canary secrets from keys, nested objects, URLs, and inline strings", () => {
    const stellarCanary =
      "SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN";
    const bearerCanary = "Bearer canary-bearer-999";
    const webhookCanary = "whsec_canary_secret_value";
    const urlCanary =
      "https://admin:canary_db_pass@rpc.example.com?api_key=canary_qs_key";
    const privateKeyCanary = `0x${"ab".repeat(32)}`;

    const scrubbed = scrubErrorContext({
      component: "api",
      transferKey: "order-42",
      phase: "reconcile",
      traceId: "req-7",
      extra: {
        authorization: bearerCanary,
        webhookSecret: webhookCanary,
        privateKey: privateKeyCanary,
        nested: {
          seedNote: `signer ${stellarCanary} failed`,
          rpcUrl: urlCanary,
          inline: "token=canary_inline_tok",
          safeField: "arc->stellar",
        },
      },
    });

    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain(stellarCanary);
    expect(serialized).not.toContain("canary-bearer-999");
    expect(serialized).not.toContain(webhookCanary);
    expect(serialized).not.toContain("canary_db_pass");
    expect(serialized).not.toContain("canary_qs_key");
    expect(serialized).not.toContain("canary_inline_tok");
    expect(serialized).not.toContain(privateKeyCanary);

    expect(scrubbed.transferKey).toBe("order-42");
    expect(scrubbed.component).toBe("api");
    expect(scrubbed.phase).toBe("reconcile");
    expect(scrubbed.traceId).toBe("req-7");
    expect(scrubbed.extra?.authorization).toBe(REDACTED_VALUE);
    expect(scrubbed.extra?.webhookSecret).toBe(REDACTED_VALUE);
    expect(scrubbed.extra?.privateKey).toBe(REDACTED_VALUE);
    expect(
      (scrubbed.extra?.nested as Record<string, unknown> | undefined)
        ?.safeField,
    ).toBe("arc->stellar");
  });
});

describe("reporter failure isolation & entry-point wiring (#125)", () => {
  it("never breaks operations when reporter throws synchronously or rejects asynchronously", async () => {
    const syncBoom: ErrorReporter = {
      captureException() {
        throw new Error("sentry sdk crashed");
      },
    };
    const asyncBoom: ErrorReporter = {
      async captureException() {
        throw new Error("sentry network down");
      },
    };

    expect(() =>
      reportUnexpectedError(syncBoom, new Error("boom 1"), {
        component: "runtime",
      }),
    ).not.toThrow();
    expect(() =>
      reportUnexpectedError(asyncBoom, new Error("boom 2"), {
        component: "runtime",
      }),
    ).not.toThrow();

    // Runtime + API bubbling deduplication + reporter isolation
    const store = new MemoryTransferStore();
    vi.spyOn(store, "list").mockRejectedValueOnce(new Error("store exploded"));

    const reporter = new MemoryErrorReporter();
    const api = createApiServer({
      store,
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      errorReporter: reporter,
    });
    servers.push(api);
    const { url } = await api.listen();

    // Expected 404 is NOT reported
    const notFound = await fetch(`${url}/transfers/missing-key`);
    expect(notFound.status).toBe(404);
    expect(reporter.snapshot()).toHaveLength(0);

    // Unexpected 500 IS reported once with traceId
    const crash = await fetch(`${url}/transfers`, {
      headers: { "x-trace-id": "trace-abc" },
    });
    expect(crash.status).toBe(500);
    expect(reporter.snapshot()).toHaveLength(1);
    expect(reporter.snapshot()[0]?.context).toMatchObject({
      component: "api",
      phase: "/transfers",
      traceId: "trace-abc",
    });

    // StoreServer reports unexpected 500
    const storeBacked = new MemoryTransferStore();
    vi.spyOn(storeBacked, "list").mockRejectedValueOnce(
      new Error("store server boom"),
    );
    const storeServer = createStoreServer({
      transferStore: storeBacked,
      port: 0,
      errorReporter: reporter,
    });
    servers.push(storeServer);
    const storeAddr = await storeServer.listen();
    const storeCrash = await fetch(`${storeAddr.url}/transfers`, {
      headers: { "x-request-id": "req-store-1" },
    });
    expect(storeCrash.status).toBe(500);
    expect(reporter.snapshot()).toHaveLength(2);
    expect(reporter.snapshot()[1]?.context).toMatchObject({
      component: "store-server",
      phase: "/transfers",
      traceId: "req-store-1",
    });
  });

  it("reports unexpected errors once across runtime, worker, and webhook dispatcher", async () => {
    const reporter = new MemoryErrorReporter();

    // 1. Runtime -> unexpected error reported once even if caught by worker
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, { errorReporter: reporter });
    const cursorStore = new MemoryIndexerCursorStore();
    vi.spyOn(cursorStore, "get").mockRejectedValueOnce(
      new Error("cursor store crash"),
    );

    const worker = createIndexerWorker({
      runtime,
      cursorStore,
      arc: {
        network: "testnet",
        startBlock: 1n,
        confirmations: 1,
        mints: false,
      },
      errorReporter: reporter,
    });
    const cycle = await worker.runOnce();
    expect(cycle.tasks[0]?.ok).toBe(false);
    // Reported exactly once (runtime captured it, worker deduplicated the same error instance)
    expect(reporter.snapshot()).toHaveLength(1);
    expect(reporter.snapshot()[0]?.context.component).toBe("runtime");

    // 2. WebhookDispatcher unexpected transport exception
    const dispatcher = new WebhookDispatcher({
      endpoints: [
        {
          id: "ep-1",
          url: "https://hooks.example.com/parabola",
          secret: "whsec_do_not_leak",
        },
      ],
      store: new MemoryWebhookDeliveryStore(),
      http: async () => {
        throw new Error("socket hang up");
      },
      errorReporter: reporter,
    });
    await dispatcher.enqueue({
      id: "evt-1",
      type: "transfer.minted",
      createdAt: Date.now(),
      data: { idempotencyKey: "tx-99" },
    });
    const dispatched = await dispatcher.dispatchDue();
    expect(dispatched.deliveries[0]?.status).toBe("pending");
    expect(reporter.snapshot()).toHaveLength(2);
    expect(reporter.snapshot()[1]?.context).toMatchObject({
      component: "webhook-dispatcher",
      phase: "deliver",
      transferKey: "tx-99",
    });
    expect(JSON.stringify(reporter.snapshot()[1]?.context)).not.toContain(
      "whsec_do_not_leak",
    );
  });

  it("supports a Sentry-style error reporter adapter", () => {
    const sentryCapture = vi.fn();
    const sentryAdapter: ErrorReporter = {
      captureException(error, context) {
        const tags: Record<string, string> = { component: context.component };
        if (context.phase) tags.phase = context.phase;
        if (context.traceId) tags.trace_id = context.traceId;
        sentryCapture(error, {
          tags,
          extra: { transferKey: context.transferKey, ...context.extra },
        });
      },
    };

    const err = new Error("unexpected failure");
    reportUnexpectedError(sentryAdapter, err, {
      component: "runtime",
      transferKey: "tx-77",
      phase: "execute",
      traceId: "trace-9",
      extra: { apiKey: "secret-key-canary" },
    });

    expect(sentryCapture).toHaveBeenCalledTimes(1);
    expect(sentryCapture).toHaveBeenCalledWith(err, {
      tags: { component: "runtime", phase: "execute", trace_id: "trace-9" },
      extra: { transferKey: "tx-77", apiKey: REDACTED_VALUE },
    });
  });
});

describe("error message redaction", () => {
  it("redacts canary secrets in the error message and stack before reporting", () => {
    const reporter = new MemoryErrorReporter();
    const canaryUrl = "https://admin:canary_db_pass@rpc.example.com";
    const err = new Error(`rpc failed at ${canaryUrl}`);

    reportUnexpectedError(reporter, err, { component: "runtime" });

    const [event] = reporter.snapshot();
    const reported = event?.error as Error;
    expect(reported).toBeInstanceOf(Error);
    expect(reported.message).not.toContain("canary_db_pass");
    expect(reported.stack ?? "").not.toContain("canary_db_pass");
    expect(err.message).toContain("canary_db_pass");
  });
});
