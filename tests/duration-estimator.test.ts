import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computePercentile,
  createDurationEstimator,
  estimateFee,
} from "../src/estimate.js";
import type {
  TransferRecord,
  TransferStore,
} from "../src/execution/contracts.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { RemoteTransferStore } from "../src/execution/remote-store.js";
import { createSettlementRuntime } from "../src/runtime.js";
import { createStoreServer } from "../src/store-server.js";

const fetchFastTransferFeeBps = vi.fn();
vi.mock("../src/iris/poll.js", () => ({
  fetchFastTransferFeeBps: (...args: unknown[]) =>
    fetchFastTransferFeeBps(...args),
}));

const tempDirs: string[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeMintedRecord(
  id: string,
  durationMs: number,
  overrides: Partial<TransferRecord> = {},
): TransferRecord {
  const createdAt =
    1_700_000_000_000 + Number(id.replace(/\D/g, "") || 0) * 1000;
  return {
    idempotencyKey: id,
    phase: "minted",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "100",
    recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
    transferMode: "standard",
    durationMs,
    createdAt,
    updatedAt: createdAt + durationMs,
    ...overrides,
  };
}

describe("computePercentile", () => {
  it("computes median and p90 using linear interpolation", () => {
    const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(computePercentile(sorted, 50)).toBe(55);
    expect(computePercentile(sorted, 90)).toBe(91);
    expect(computePercentile(sorted, 0)).toBe(10);
    expect(computePercentile(sorted, 100)).toBe(100);
    expect(computePercentile([42], 50)).toBe(42);
  });

  it("rejects empty inputs and out-of-range percentiles", () => {
    expect(() => computePercentile([], 50)).toThrow(RangeError);
    expect(() => computePercentile([10], -1)).toThrow(RangeError);
    expect(() => computePercentile([10], 101)).toThrow(RangeError);
  });
});

describe("createDurationEstimator and estimateFee (#78)", () => {
  it("labels fixed defaults as source 'default' when no estimator is supplied", async () => {
    const std = await estimateFee({
      from: "arc",
      to: "stellar",
      amount: "100",
      speed: "standard",
    });
    expect(std).toEqual({
      protocolFee: "0",
      estimatedDurationSeconds: 20,
      estimatedDurationSource: "default",
      transferMode: "standard",
    });

    fetchFastTransferFeeBps.mockResolvedValue(10);
    const fast = await estimateFee({
      from: "arc",
      to: "stellar",
      amount: "100",
      speed: "fast",
    });
    expect(fast).toEqual({
      protocolFee: "0.1",
      estimatedDurationSeconds: 15,
      estimatedDurationSource: "default",
      transferMode: "fast",
    });
  });

  it("falls back to default constants when fewer than minSamples exist", async () => {
    const store = new MemoryTransferStore();
    for (let i = 1; i <= 4; i += 1) {
      await store.put(makeMintedRecord(`k-${i}`, 32_000));
    }
    const estimator = createDurationEstimator(store, { minSamples: 5 });

    const observed = await estimator.estimate({
      from: "arc",
      to: "stellar",
      network: "mainnet",
      speed: "standard",
    });
    expect(observed).toBeUndefined();

    const quote = await estimateFee({
      from: "arc",
      to: "stellar",
      amount: "50",
      speed: "standard",
      durationEstimator: estimator,
    });
    expect(quote.estimatedDurationSeconds).toBe(20);
    expect(quote.estimatedDurationSource).toBe("default");
    expect(quote.estimatedDurationP90Seconds).toBeUndefined();
  });

  it("returns observed median and p90 seconds when enough samples exist", async () => {
    const store = new MemoryTransferStore();
    const durationsMs = [24_000, 28_000, 30_000, 34_000, 50_000];
    for (let i = 0; i < durationsMs.length; i += 1) {
      await store.put(makeMintedRecord(`s-${i + 1}`, durationsMs[i] as number));
    }
    // Non-matching records must be ignored
    await store.put(
      makeMintedRecord("other-phase", 999_000, { phase: "burned" }),
    );
    await store.put(
      makeMintedRecord("other-speed", 5_000, { transferMode: "fast" }),
    );
    await store.put(
      makeMintedRecord("other-network", 5_000, { network: "testnet" }),
    );

    const runtime = createSettlementRuntime(store);
    const quote = await runtime.estimateFee({
      from: "arc",
      to: "stellar",
      amount: "100",
      speed: "standard",
    });

    expect(quote).toEqual({
      protocolFee: "0",
      estimatedDurationSeconds: 30,
      estimatedDurationP90Seconds: 44,
      estimatedDurationSource: "observed",
      transferMode: "standard",
    });
  });

  it("validates estimator options", () => {
    const store = new MemoryTransferStore();
    expect(() => createDurationEstimator(store, { minSamples: 0 })).toThrow(
      RangeError,
    );
    expect(() => createDurationEstimator(store, { sampleLimit: -5 })).toThrow(
      RangeError,
    );
  });
});

async function runStoreDurationContract(
  createStore: () => Promise<{
    store: TransferStore;
    cleanup?: () => Promise<void>;
  }>,
) {
  const { store, cleanup } = await createStore();
  try {
    await store.put(makeMintedRecord("t-1", 18_000, { updatedAt: 1000 }));
    await store.put(makeMintedRecord("t-2", 26_000, { updatedAt: 2000 }));
    await store.put(makeMintedRecord("t-3", 41_000, { updatedAt: 3000 }));
    await store.put(
      makeMintedRecord("t-fast", 12_000, {
        transferMode: "fast",
        updatedAt: 4000,
      }),
    );
    await store.put(
      makeMintedRecord("t-pending", 90_000, {
        phase: "pending",
        updatedAt: 5000,
      }),
    );

    expect(store.listRecentDurations).toBeDefined();
    const listRecentDurations = store.listRecentDurations as NonNullable<
      typeof store.listRecentDurations
    >;

    const all = await listRecentDurations.call(store, {
      from: "arc",
      to: "stellar",
      network: "mainnet",
      speed: "standard",
    });
    expect(all).toEqual([41_000, 26_000, 18_000]);

    const limited = await listRecentDurations.call(store, {
      from: "arc",
      to: "stellar",
      network: "mainnet",
      speed: "standard",
      limit: 2,
    });
    expect(limited).toEqual([41_000, 26_000]);

    const fast = await listRecentDurations.call(store, {
      from: "arc",
      to: "stellar",
      network: "mainnet",
      speed: "fast",
    });
    expect(fast).toEqual([12_000]);
  } finally {
    await cleanup?.();
  }
}

describe("TransferStore.listRecentDurations contract across all stores", () => {
  it("passes on MemoryTransferStore", async () => {
    await runStoreDurationContract(async () => ({
      store: new MemoryTransferStore(),
    }));
  });

  it("passes on FileTransferStore", async () => {
    await runStoreDurationContract(async () => {
      const dir = await mkdtemp(join(tmpdir(), "parabola-dur-"));
      tempDirs.push(dir);
      return { store: new FileTransferStore(dir) };
    });
  });

  it("passes on RemoteTransferStore backed by StoreServer", async () => {
    await runStoreDurationContract(async () => {
      const backing = new MemoryTransferStore();
      const server = createStoreServer({
        transferStore: backing,
        port: 0,
        token: "test-api-bearer-token-with-at-least-32-chars",
      });
      const address = await server.listen();
      return {
        store: new RemoteTransferStore({
          url: address.url,
          token: "test-api-bearer-token-with-at-least-32-chars",
        }),
        cleanup: () => server.close(),
      };
    });
  });
});
