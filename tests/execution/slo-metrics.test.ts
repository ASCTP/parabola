import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { TransferError } from "../../src/errors.js";
import {
  MemoryTransferStore,
  TRANSFER_SLO_OUTCOMES,
  executeTransfer,
  recordTransferPhaseAges,
} from "../../src/execution/index.js";
import type { SettlementKernel } from "../../src/kernel/contracts.js";
import { MemoryMetrics } from "../../src/observability.js";
import { createSettlementRuntime } from "../../src/runtime.js";
import type { TransferParams, TransferResult } from "../../src/types.js";

function makeParams(speed: "fast" | "standard" = "fast"): TransferParams {
  return {
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    speed,
    signer: {
      walletClient: { account: "0x1111111111111111111111111111111111111111" },
    },
    options: {
      destinationSigner: { publicKey: "GABC", sign: vi.fn() },
    },
  } as unknown as TransferParams;
}

describe("transfer SLO metrics", () => {
  it("emits success, attestation wait, and duration metrics on normal completion", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();

    const kernel: SettlementKernel = {
      transfer: vi.fn(async (_params, opts) => {
        await opts?.onProgress?.({ phase: "attesting", burnTxHash: "0xburn1" });
        await opts?.onProgress?.({
          phase: "attested",
          burnTxHash: "0xburn1",
          attestationHash: "0xatt1",
        });
        return {
          status: "success",
          transferMode: "fast",
          burnTxHash: "0xburn1",
          attestationHash: "0xatt1",
          mintTxHash: "0xmint1",
          fee: "0.01",
          durationMs: 4_500,
        } satisfies TransferResult;
      }),
      completeMint: vi.fn(),
      resolveBurn: vi.fn(),
    };

    const runtime = createSettlementRuntime(store, { kernel, metrics });
    await runtime.execute(makeParams("fast"), { idempotencyKey: "ok-1" });

    const samples = metrics.snapshot();
    expect(
      samples.find((s) => s.name === "parabola_transfers_total"),
    ).toMatchObject({
      kind: "counter",
      value: 1,
      labels: {
        outcome: "success",
        route: "arc->stellar",
        network: "testnet",
        speed: "fast",
      },
    });
    expect(
      samples.find((s) => s.name === "parabola_transfer_duration_seconds"),
    ).toMatchObject({
      kind: "histogram",
      value: 4.5,
      labels: {
        outcome: "success",
        route: "arc->stellar",
        network: "testnet",
        speed: "fast",
      },
    });
    expect(
      samples.some((s) => s.name === "parabola_attestation_wait_seconds"),
    ).toBe(true);
  });

  it("emits fallback_standard outcome when fast speed falls back to standard mode", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();

    const kernel: SettlementKernel = {
      transfer: vi.fn(
        async () =>
          ({
            status: "success",
            transferMode: "standard",
            burnTxHash: "0xburn2",
            attestationHash: "0xatt2",
            mintTxHash: "0xmint2",
            fee: "0",
            durationMs: 65_000,
          }) satisfies TransferResult,
      ),
      completeMint: vi.fn(),
      resolveBurn: vi.fn(),
    };

    await executeTransfer(kernel, store, makeParams("fast"), {
      idempotencyKey: "fallback-1",
      metrics,
    });

    const counter = metrics
      .snapshot()
      .find((s) => s.name === "parabola_transfers_total");
    expect(counter?.labels).toEqual({
      outcome: "fallback_standard",
      route: "arc->stellar",
      network: "testnet",
      speed: "fast",
    });
  });

  it("emits failed, recoverable, and recovered outcomes across failure and recovery paths", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();

    // Hard failure -> outcome: "failed"
    const failingKernel: SettlementKernel = {
      transfer: vi.fn().mockRejectedValue(new Error("RPC unreachable")),
      completeMint: vi.fn(),
      resolveBurn: vi.fn(),
    };
    await expect(
      executeTransfer(failingKernel, store, makeParams("standard"), {
        idempotencyKey: "fail-1",
        metrics,
      }),
    ).rejects.toThrow("RPC unreachable");

    // TransferError -> outcome: "recoverable", then resume -> outcome: "recovered"
    const recoverableKernel: SettlementKernel = {
      transfer: vi
        .fn()
        .mockRejectedValue(
          new TransferError("mint failed", "MINT_FAILED", "0xburn-rec"),
        ),
      completeMint: vi.fn(async () => ({
        attestationHash: "0xatt-rec",
        mintTxHash: "0xmint-rec",
      })),
      resolveBurn: vi.fn(),
    };

    await expect(
      executeTransfer(recoverableKernel, store, makeParams("fast"), {
        idempotencyKey: "rec-1",
        metrics,
      }),
    ).rejects.toThrow("mint failed");

    await executeTransfer(recoverableKernel, store, makeParams("fast"), {
      idempotencyKey: "rec-1",
      metrics,
    });

    const outcomes = metrics
      .snapshot()
      .filter((s) => s.name === "parabola_transfers_total")
      .map((s) => s.labels?.outcome);
    expect(outcomes).toEqual(["failed", "recoverable", "recovered"]);
    for (const outcome of outcomes) {
      expect(TRANSFER_SLO_OUTCOMES).toContain(outcome);
    }
  });

  it("emits parabola_transfer_phase_age_seconds gauges for non-terminal records", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();
    const now = 2_000_000;

    await store.put({
      idempotencyKey: "active-1",
      phase: "attesting",
      from: "arc",
      to: "stellar",
      network: "mainnet",
      amount: "10",
      recipient: "G1",
      createdAt: now - 30_000,
      updatedAt: now - 30_000,
    });
    await store.put({
      idempotencyKey: "done-1",
      phase: "minted",
      from: "arc",
      to: "stellar",
      network: "mainnet",
      amount: "10",
      recipient: "G1",
      createdAt: now - 90_000,
      updatedAt: now - 90_000,
    });

    await recordTransferPhaseAges(store, metrics, now);
    const gauges = metrics
      .snapshot()
      .filter((s) => s.name === "parabola_transfer_phase_age_seconds");
    expect(gauges).toHaveLength(1);
    expect(gauges[0]).toMatchObject({
      kind: "gauge",
      value: 30,
      labels: { phase: "attesting", route: "arc->stellar", network: "mainnet" },
    });
  });

  it("ships valid Prometheus recording rules for success ratio and duration percentiles", async () => {
    const rulesYaml = await readFile(
      "docs/observability/parabola-slo-rules.yml",
      "utf8",
    );
    expect(rulesYaml).toContain("groups:");
    expect(rulesYaml).toContain("parabola:transfers:success_ratio5m");
    expect(rulesYaml).toContain("parabola:transfers:success_ratio24h");
    expect(rulesYaml).toContain("parabola:transfer_duration_seconds:p95_5m");
    expect(rulesYaml).toContain("parabola:transfer_duration_seconds:p99_1h");
    expect(rulesYaml).toContain("parabola:attestation_wait_seconds:p95_5m");
  });
});
