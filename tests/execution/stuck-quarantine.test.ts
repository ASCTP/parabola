import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createApiServer } from "../../src/api.js";
import { main as runCli } from "../../src/cli.js";
import {
  DEFAULT_MAX_PHASE_ATTEMPTS,
  DEFAULT_STUCK_THRESHOLDS,
  FileTransferStore,
  InvalidIdempotencyKeyError,
  MemoryTransferStore,
  TransferConflictError,
  TransferNotFoundError,
  executeTransfer,
  findStuckTransfers,
  reconcileTransfer,
  recordPhaseFailure,
  resolveStuckThresholds,
  unquarantineTransfer,
  type StuckPhase,
  type TransferRecord,
} from "../../src/execution/index.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import type { SettlementKernel } from "../../src/kernel/contracts.js";
import { MemoryMetrics, MemoryTracer } from "../../src/observability.js";
import type { TransferParams } from "../../src/types.js";
import type { TransferWebhookEvent } from "../../src/webhooks/contracts.js";

function makeRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  const now = overrides.createdAt ?? 1_000_000;
  return {
    idempotencyKey: overrides.idempotencyKey ?? "order-1",
    phase: overrides.phase ?? "attesting",
    from: overrides.from ?? "arc",
    to: overrides.to ?? "stellar",
    network: overrides.network ?? "testnet",
    amount: overrides.amount ?? "25.00",
    recipient:
      overrides.recipient ??
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    burnTxHash: overrides.burnTxHash ?? "0xburn1",
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  };
}

function makeCliIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("stuck transfer thresholds and detection", () => {
  const stuckPhases = Object.keys(DEFAULT_STUCK_THRESHOLDS) as StuckPhase[];

  it.each(stuckPhases)(
    "detects transfers stuck in phase %s at or above its default threshold",
    async (phase) => {
      const store = new MemoryTransferStore();
      const updatedAt = 10_000_000;
      const threshold = DEFAULT_STUCK_THRESHOLDS[phase];

      await store.put(
        makeRecord({ idempotencyKey: `tx-${phase}`, phase, updatedAt }),
      );

      const before = await findStuckTransfers(store, updatedAt + threshold - 1);
      expect(before).toEqual([]);

      const atThreshold = await findStuckTransfers(
        store,
        updatedAt + threshold,
      );
      expect(atThreshold).toHaveLength(1);
      expect(atThreshold[0]).toMatchObject({
        reason: "no_lease_no_progress",
        ageMs: threshold,
        thresholdMs: threshold,
        attempts: 0,
      });
      expect(atThreshold[0]?.record.idempotencyKey).toBe(`tx-${phase}`);
    },
  );

  it("ignores terminal phases (minted and failed)", async () => {
    const store = new MemoryTransferStore();
    await store.put(
      makeRecord({ idempotencyKey: "minted-1", phase: "minted", updatedAt: 0 }),
    );
    await store.put(
      makeRecord({ idempotencyKey: "failed-1", phase: "failed", updatedAt: 0 }),
    );

    const stuck = await findStuckTransfers(store, 999_999_999);
    expect(stuck).toEqual([]);
  });

  it("supports custom threshold overrides and validates inputs", async () => {
    const store = new MemoryTransferStore();
    await store.put(
      makeRecord({
        idempotencyKey: "tx-custom",
        phase: "attesting",
        updatedAt: 1_000,
      }),
    );

    const stuck = await findStuckTransfers(store, 6_000, { attesting: 5_000 });
    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.thresholdMs).toBe(5_000);

    expect(() => resolveStuckThresholds({ attesting: 0 })).toThrow(RangeError);
    expect(() =>
      resolveStuckThresholds({ minted: 1000 } as unknown as Record<
        StuckPhase,
        number
      >),
    ).toThrow(RangeError);
    await expect(findStuckTransfers(store, Number.NaN)).rejects.toThrow(
      RangeError,
    );
  });

  it("excludes actively leased records until their lease is released", async () => {
    const store = new MemoryTransferStore();
    const updatedAt = 1_000;
    await store.put(
      makeRecord({
        idempotencyKey: "leased-1",
        phase: "minting",
        updatedAt,
      }),
    );

    const claim = await store.claim("leased-1", "worker-1", 60_000);
    expect(claim.status).toBe("claimed");

    const now = updatedAt + DEFAULT_STUCK_THRESHOLDS.minting + 10_000;
    expect(await findStuckTransfers(store, now)).toEqual([]);

    await store.release("leased-1", "worker-1");
    const stuck = await findStuckTransfers(store, now);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.record.idempotencyKey).toBe("leased-1");
  });

  it("reports repeated_failures when attempt threshold is reached without quarantine flag", async () => {
    const store = new MemoryTransferStore();
    const now = 50_000;
    await store.put(
      makeRecord({
        idempotencyKey: "failing-1",
        phase: "recoverable",
        updatedAt: now - 1_000,
        phaseAttempts: { recoverable: DEFAULT_MAX_PHASE_ATTEMPTS },
        phaseLastErrors: { recoverable: "RPC timeout" },
      }),
    );

    const stuck = await findStuckTransfers(store, now);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toMatchObject({
      reason: "repeated_failures",
      attempts: DEFAULT_MAX_PHASE_ATTEMPTS,
      lastError: "RPC timeout",
    });
  });
});

describe("quarantine, reconciler skip, unquarantine, and single-emission", () => {
  it("quarantines after attempt limit and emits events and metrics exactly once per transition", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();
    const events: TransferWebhookEvent[] = [];

    await store.put(
      makeRecord({
        idempotencyKey: "order-q",
        phase: "recoverable",
        updatedAt: 1_000,
      }),
    );

    // Failures 1 & 2 do not quarantine when maxPhaseAttempts is 3
    for (let i = 1; i <= 2; i += 1) {
      const outcome = await recordPhaseFailure(
        store,
        "order-q",
        new Error(`boom ${i}`),
        {
          maxPhaseAttempts: 3,
          now: 1_000 + i * 100,
          metrics,
          onEvent: (event) => {
            events.push(event);
          },
        },
      );
      expect(outcome.attempts).toBe(i);
      expect(outcome.quarantined).toBe(false);
      expect(outcome.transitionedToQuarantined).toBe(false);
    }
    expect(events).toHaveLength(0);

    // Failure 3 triggers quarantine and emits transfer.quarantined once
    const third = await recordPhaseFailure(
      store,
      "order-q",
      new Error("boom 3"),
      {
        maxPhaseAttempts: 3,
        now: 1_300,
        metrics,
        onEvent: (event) => {
          events.push(event);
        },
      },
    );
    expect(third.attempts).toBe(3);
    expect(third.quarantined).toBe(true);
    expect(third.transitionedToQuarantined).toBe(true);
    expect(third.record.phaseLastErrors?.recoverable).toBe("boom 3");
    expect(events.map((e) => e.type)).toEqual(["transfer.quarantined"]);

    // Failure 4 while already quarantined does not emit a duplicate quarantine event/metric
    const fourth = await recordPhaseFailure(
      store,
      "order-q",
      new Error("boom 4"),
      {
        maxPhaseAttempts: 3,
        now: 1_400,
        metrics,
        onEvent: (event) => {
          events.push(event);
        },
      },
    );
    expect(fourth.attempts).toBe(4);
    expect(fourth.quarantined).toBe(true);
    expect(fourth.transitionedToQuarantined).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["transfer.quarantined"]);

    // findStuckTransfers emits transfer.stuck exactly once across repeated polls
    const firstScan = await findStuckTransfers(store, 2_000, {
      metrics,
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(firstScan).toHaveLength(1);
    expect(firstScan[0]?.reason).toBe("quarantined");

    const secondScan = await findStuckTransfers(store, 3_000, {
      metrics,
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(secondScan).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual([
      "transfer.quarantined",
      "transfer.stuck",
    ]);

    const samples = metrics.snapshot();
    expect(
      samples.filter((s) => s.name === "parabola_transfer_quarantined_total"),
    ).toHaveLength(1);
    expect(
      samples.filter((s) => s.name === "parabola_transfer_stuck_total"),
    ).toHaveLength(1);

    // After unquarantine, if it becomes stuck again, it emits once for the new transition
    const cleared = await unquarantineTransfer(store, "order-q", {
      now: 4_000,
    });
    expect(cleared.cleared).toBe(true);
    expect(cleared.record.quarantined).toBeUndefined();
    expect(cleared.record.phaseAttempts?.recoverable).toBe(0);

    const afterClearScan = await findStuckTransfers(
      store,
      4_000 + DEFAULT_STUCK_THRESHOLDS.recoverable,
      {
        metrics,
        onEvent: (event) => {
          events.push(event);
        },
      },
    );
    expect(afterClearScan).toHaveLength(1);
    expect(afterClearScan[0]?.reason).toBe("no_lease_no_progress");
    expect(events.map((e) => e.type)).toEqual([
      "transfer.quarantined",
      "transfer.stuck",
      "transfer.stuck",
    ]);
  });

  it("reconciler skips quarantined records until unquarantined", async () => {
    const store = new MemoryTransferStore();
    await store.put(
      makeRecord({
        idempotencyKey: "order-rec",
        phase: "burned",
        burnTxHash: "0xburn1",
        quarantined: true,
        quarantinedAt: 1_500,
        quarantineReason: "repeated failures",
      }),
    );

    const skipped = await reconcileTransfer(store, {
      idempotencyKey: "order-rec",
      evidence: { burnTxHash: "0xburn1", mintTxHash: "0xmint1" },
    });
    expect(skipped.changed).toBe(false);
    expect(skipped.record.phase).toBe("burned");
    expect(skipped.record.mintTxHash).toBeUndefined();

    await unquarantineTransfer(store, "order-rec");

    const reconciled = await reconcileTransfer(store, {
      idempotencyKey: "order-rec",
      evidence: { burnTxHash: "0xburn1", mintTxHash: "0xmint1" },
    });
    expect(reconciled.changed).toBe(true);
    expect(reconciled.record.phase).toBe("minted");
    expect(reconciled.record.mintTxHash).toBe("0xmint1");
  });

  it("executor quarantines after repeated resume failures and skips quarantined records", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();
    const events: TransferWebhookEvent[] = [];

    await store.put(
      makeRecord({
        idempotencyKey: "order-exec",
        phase: "recoverable",
        burnTxHash: "0xburn-exec",
      }),
    );

    const kernel: SettlementKernel = {
      transfer: vi.fn(),
      completeMint: vi.fn().mockRejectedValue(new Error("Iris 503")),
      resolveBurn: vi.fn(),
    };

    const params = {
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "25.00",
      recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      signer: {
        walletClient: { account: "0x1111111111111111111111111111111111111111" },
      },
      options: {
        destinationSigner: { publicKey: "GABC", sign: vi.fn() },
      },
    } as unknown as TransferParams;

    await expect(
      executeTransfer(kernel, store, params, {
        idempotencyKey: "order-exec",
        maxPhaseAttempts: 2,
        metrics,
        onEvent: (event) => {
          events.push(event);
        },
      }),
    ).rejects.toThrow("Iris 503");

    await expect(
      executeTransfer(kernel, store, params, {
        idempotencyKey: "order-exec",
        maxPhaseAttempts: 2,
        metrics,
        onEvent: (event) => {
          events.push(event);
        },
      }),
    ).rejects.toThrow("Iris 503");

    const stored = await store.get("order-exec");
    expect(stored?.quarantined).toBe(true);
    expect(stored?.phaseAttempts?.recoverable).toBe(2);
    expect(events.map((e) => e.type)).toEqual(["transfer.quarantined"]);

    // Subsequent automatic retry is rejected as quarantined without calling kernel
    await expect(
      executeTransfer(kernel, store, params, {
        idempotencyKey: "order-exec",
        maxPhaseAttempts: 2,
      }),
    ).rejects.toThrow(TransferConflictError);
    expect(kernel.completeMint).toHaveBeenCalledTimes(2);
  });

  it("handles validation and missing/busy edge cases on recordPhaseFailure and unquarantineTransfer", async () => {
    const store = new MemoryTransferStore();
    await expect(
      recordPhaseFailure(store, "   ", new Error("x")),
    ).rejects.toThrow(InvalidIdempotencyKeyError);
    await expect(
      recordPhaseFailure(store, "missing", new Error("x")),
    ).rejects.toThrow(TransferNotFoundError);
    await expect(unquarantineTransfer(store, "   ")).rejects.toThrow(
      InvalidIdempotencyKeyError,
    );
    await expect(unquarantineTransfer(store, "missing")).rejects.toThrow(
      TransferNotFoundError,
    );

    await store.put(makeRecord({ idempotencyKey: "busy-1" }));
    await store.claim("busy-1", "worker-x", 60_000);
    await expect(unquarantineTransfer(store, "busy-1")).rejects.toThrow(
      TransferConflictError,
    );
    await store.release("busy-1", "worker-x");

    const notQuarantined = await unquarantineTransfer(store, "busy-1");
    expect(notQuarantined.cleared).toBe(false);
  });
});

describe("API routes and CLI commands for stuck transfers and quarantine", () => {
  it("serves GET /transfers/stuck and POST /transfers/:idempotencyKey/unquarantine", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const metrics = new MemoryMetrics();

    await store.put(
      makeRecord({
        idempotencyKey: "api-q-1",
        phase: "recoverable",
        updatedAt: 1_000,
        quarantined: true,
        quarantinedAt: 1_000,
        quarantineReason: "Exceeded limit",
      }),
    );

    const api = createApiServer({
      store,
      cursorStore,
      port: 0,
      metrics,
    });
    const address = await api.listen();

    try {
      const stuckRes = await fetch(`${address.url}/transfers/stuck`);
      expect(stuckRes.status).toBe(200);
      const stuckBody = (await stuckRes.json()) as {
        stuck: Array<{ record: TransferRecord; reason: string }>;
      };
      expect(stuckBody.stuck).toHaveLength(1);
      expect(stuckBody.stuck[0]?.record.idempotencyKey).toBe("api-q-1");
      expect(stuckBody.stuck[0]?.reason).toBe("quarantined");

      const badMethod = await fetch(`${address.url}/transfers/stuck`, {
        method: "POST",
      });
      expect(badMethod.status).toBe(405);

      const unqRes = await fetch(
        `${address.url}/transfers/api-q-1/unquarantine`,
        { method: "POST" },
      );
      expect(unqRes.status).toBe(200);
      const unqBody = (await unqRes.json()) as {
        record: TransferRecord;
        cleared: boolean;
      };
      expect(unqBody.cleared).toBe(true);
      expect(unqBody.record.quarantined).toBeUndefined();

      const missingRes = await fetch(
        `${address.url}/transfers/does-not-exist/unquarantine`,
        { method: "POST" },
      );
      expect(missingRes.status).toBe(404);
    } finally {
      await api.close();
    }
  });

  it("runs parabola stuck and parabola unquarantine CLI commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-stuck-cli-"));
    try {
      const store = new FileTransferStore(dir);
      await store.put(
        makeRecord({
          idempotencyKey: "cli-q-1",
          phase: "attesting",
          updatedAt: 1_000,
          quarantined: true,
          quarantinedAt: 1_000,
          quarantineReason: "Exceeded limit",
        }),
      );

      const stuckText = makeCliIo();
      expect(await runCli(["stuck", "--store-dir", dir], stuckText.io)).toBe(0);
      expect(stuckText.getStdout()).toContain("cli-q-1");
      expect(stuckText.getStdout()).toContain("quarantined");

      const stuckJson = makeCliIo();
      expect(
        await runCli(["stuck", "--store-dir", dir, "--json"], stuckJson.io),
      ).toBe(0);
      const parsedStuck = JSON.parse(stuckJson.getStdout()) as Array<{
        record: TransferRecord;
        reason: string;
      }>;
      expect(parsedStuck).toHaveLength(1);
      expect(parsedStuck[0]?.record.idempotencyKey).toBe("cli-q-1");

      const unqText = makeCliIo();
      expect(
        await runCli(
          ["unquarantine", "--store-dir", dir, "--key", "cli-q-1"],
          unqText.io,
        ),
      ).toBe(0);
      expect(unqText.getStdout()).toContain("cli-q-1: unquarantined");

      const unqJson = makeCliIo();
      expect(
        await runCli(
          ["unquarantine", "--store-dir", dir, "--key", "cli-q-1", "--json"],
          unqJson.io,
        ),
      ).toBe(0);
      expect(JSON.parse(unqJson.getStdout())).toMatchObject({ cleared: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("quarantine timeline entries and tracer spans", () => {
  it("records quarantine and release in the timeline and emits spans", async () => {
    const store = new MemoryTransferStore();
    const tracer = new MemoryTracer();
    await store.put(
      makeRecord({
        idempotencyKey: "order-trace",
        phase: "recoverable",
        updatedAt: 1_000,
      }),
    );

    const third = await recordPhaseFailure(
      store,
      "order-trace",
      new Error("rpc timeout"),
      { maxPhaseAttempts: 1, now: 1_300, tracer },
    );
    expect(third.transitionedToQuarantined).toBe(true);
    const quarantineEntry = third.record.timeline?.at(-1);
    expect(quarantineEntry).toMatchObject({
      to: "recoverable",
      timestamp: 1_300,
      source: "quarantine",
    });
    expect(quarantineEntry?.note).toContain(
      "Exceeded 1 failed attempts in phase recoverable",
    );

    const quarantineSpan = tracer
      .snapshot()
      .find((span) => span.name === "parabola.transfer.quarantine");
    expect(quarantineSpan?.attributes).toMatchObject({
      "parabola.idempotency_key": "order-trace",
      "parabola.phase": "recoverable",
      "parabola.attempts": 1,
    });

    const cleared = await unquarantineTransfer(store, "order-trace", {
      now: 2_000,
      tracer,
    });
    expect(cleared.cleared).toBe(true);
    expect(cleared.record.timeline?.at(-1)).toMatchObject({
      to: "recoverable",
      timestamp: 2_000,
      source: "quarantine",
      note: "Quarantine cleared",
    });
    expect(
      tracer
        .snapshot()
        .some((span) => span.name === "parabola.transfer.unquarantine"),
    ).toBe(true);
  });
});
