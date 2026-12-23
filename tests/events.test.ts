import { Address, nativeToScVal, type rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ARC_DOMAIN, STELLAR_MAINNET } from "../src/constants.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import type { StellarEventReader } from "../src/indexer/contracts.js";
import type {
  SettlementKernel,
  TransferProgress,
} from "../src/kernel/contracts.js";
import { MemoryErrorReporter, MemoryLogger } from "../src/observability.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type {
  ResolvedBurn,
  TransferParams,
  TransferResult,
} from "../src/types.js";
import { evmAddressToBytes32 } from "../src/utils/encoding.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const EVM_RECIPIENT = "0x2222222222222222222222222222222222222222";
const SOURCE_ADDRESS = "0x1111111111111111111111111111111111111111";

const PARAMS = {
  from: "arc",
  to: "stellar",
  amount: "10",
  recipient: RECIPIENT,
  speed: "standard",
  signer: {
    walletClient: {
      account: { address: SOURCE_ADDRESS },
    },
  },
} as unknown as TransferParams;

function result(overrides: Partial<TransferResult> = {}): TransferResult {
  return {
    status: "success",
    transferMode: "standard",
    burnTxHash: "burn-1",
    attestationHash: "0xattestation",
    mintTxHash: "mint-1",
    fee: "0.01",
    durationMs: 1200,
    ...overrides,
  };
}

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "burning",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    sourceAddress: SOURCE_ADDRESS,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function kernel(
  transfer: SettlementKernel["transfer"] = async () => result(),
): SettlementKernel {
  return {
    transfer,
    async completeMint() {
      throw new Error("completeMint is not part of this test");
    },
    async resolveBurn() {
      return {} as ResolvedBurn;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stellarBurnEvent(txHash: string): rpc.Api.EventResponse {
  const depositor = RECIPIENT;
  return {
    id: "event-1",
    type: "contract",
    ledger: 11,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash,
    topic: [
      nativeToScVal("deposit_for_burn", { type: "symbol" }),
      Address.fromString(STELLAR_MAINNET.usdc).toScVal(),
      Address.fromString(depositor).toScVal(),
      nativeToScVal(2000, { type: "u32" }),
    ],
    value: xdr.ScVal.scvVec([
      nativeToScVal(10_000_000n, { type: "i128" }),
      nativeToScVal(
        Buffer.from(evmAddressToBytes32(EVM_RECIPIENT).slice(2), "hex"),
        {
          type: "bytes",
        },
      ),
      nativeToScVal(ARC_DOMAIN, { type: "u32" }),
      nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
      nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
      nativeToScVal(0n, { type: "i128" }),
      nativeToScVal(Buffer.alloc(0), { type: "bytes" }),
    ]),
  } as unknown as rpc.Api.EventResponse;
}

function stellarReader(events: rpc.Api.EventResponse[]): StellarEventReader {
  return {
    async getEvents() {
      return {
        events,
        cursor: "",
        latestLedger: 100,
        oldestLedger: 1,
        latestLedgerCloseTime: "",
        oldestLedgerCloseTime: "",
      };
    },
  };
}

describe("runtime in-process events", () => {
  it("delivers events in order and awaits handlers sequentially per transfer", async () => {
    const phases: TransferProgress[] = [
      { phase: "burning" },
      { phase: "burned", burnTxHash: "burn-1" },
      { phase: "attested", burnTxHash: "burn-1", attestationHash: "0xatt" },
      { phase: "minting", burnTxHash: "burn-1", attestationHash: "0xatt" },
      {
        phase: "minted",
        burnTxHash: "burn-1",
        attestationHash: "0xatt",
        mintTxHash: "mint-1",
      },
    ];
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: kernel(async (_params, options) => {
        for (const progress of phases) {
          await options?.onProgress?.(progress);
        }
        return result();
      }),
    });

    const order: string[] = [];
    runtime.on("transfer.updated", async (event) => {
      order.push(`first:start:${event.data.phase}`);
      await delay(5);
      order.push(`first:end:${event.data.phase}`);
    });
    runtime.on("transfer.updated", (event) => {
      order.push(`second:${event.data.phase}`);
    });
    runtime.on("transfer.minted", (event) => {
      order.push(`minted:${event.type}:${event.data.phase}`);
    });

    await runtime.execute(PARAMS, { idempotencyKey: "order-1" });

    expect(order).toEqual([
      "first:start:burning",
      "first:end:burning",
      "second:burning",
      "first:start:burned",
      "first:end:burned",
      "second:burned",
      "first:start:attested",
      "first:end:attested",
      "second:attested",
      "first:start:minting",
      "first:end:minting",
      "second:minting",
      "minted:transfer.minted:minted",
    ]);
  });

  it("delivers handlers in parallel across transfers", async () => {
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, { kernel: kernel() });
    const entered: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let secondEntered!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });

    runtime.on("transfer.updated", async (event) => {
      entered.push(event.data.idempotencyKey);
      if (event.data.idempotencyKey === "first") {
        await firstGate;
      } else {
        secondEntered();
      }
    });

    const first = runtime.execute(PARAMS, { idempotencyKey: "first" });
    await delay(5);
    const second = runtime.execute(PARAMS, { idempotencyKey: "second" });
    await Promise.race([
      secondGate,
      delay(500).then(() => {
        throw new Error("second transfer was blocked by the first transfer");
      }),
    ]);
    releaseFirst();
    await Promise.all([first, second]);

    expect(entered).toEqual(["first", "second"]);
  });

  it("isolates throwing and timing out handlers and reports them", async () => {
    const store = new MemoryTransferStore();
    const logger = new MemoryLogger();
    const errorReporter = new MemoryErrorReporter();
    const runtime = createSettlementRuntime(store, {
      kernel: kernel(),
      logger,
      errorReporter,
      handlerTimeoutMs: 20,
    });
    const healthy: string[] = [];

    runtime.on("transfer.updated", () => {
      throw new Error("updated handler failed");
    });
    runtime.on("transfer.updated", () => new Promise<void>(() => {}));
    runtime.on("transfer.updated", async (event) => {
      healthy.push(`updated:${event.data.phase}`);
    });
    runtime.on("transfer.minted", () => {
      throw new Error("minted handler failed");
    });
    runtime.on("transfer.minted", (event) => {
      healthy.push(`minted:${event.data.phase}`);
    });

    await runtime.execute(PARAMS, { idempotencyKey: "order-1" });

    expect(healthy).toEqual(["updated:burning", "minted:minted"]);
    const logs = logger.snapshot();
    expect(logs).toHaveLength(3);
    expect(
      logs.every((entry) => entry.event === "transfer.event.handler_failed"),
    ).toBe(true);
    expect(logs.map((entry) => entry.fields?.error)).toContain(
      "updated handler failed",
    );
    expect(
      logs.some((entry) =>
        String(entry.fields?.error).includes("timed out after 20ms"),
      ),
    ).toBe(true);
    const reports = errorReporter.snapshot();
    expect(reports).toHaveLength(3);
    expect(reports.map((entry) => entry.context.extra?.eventType)).toEqual([
      "transfer.updated",
      "transfer.updated",
      "transfer.minted",
    ]);
  });

  it("keeps dispatching when the error reporter throws", async () => {
    const store = new MemoryTransferStore();
    const logger = new MemoryLogger();
    const runtime = createSettlementRuntime(store, {
      kernel: kernel(),
      logger,
      errorReporter: {
        captureException() {
          throw new Error("reporter down");
        },
      },
    });
    const healthy: string[] = [];

    runtime.on("transfer.updated", () => {
      throw new Error("handler failed");
    });
    runtime.on("transfer.updated", () => {
      healthy.push("ok");
    });

    await runtime.execute(PARAMS, { idempotencyKey: "order-1" });

    expect(healthy).toEqual(["ok"]);
    expect(logger.snapshot().map((entry) => entry.event)).toEqual([
      "transfer.event.handler_failed",
      "transfer.event.reporter_failed",
    ]);
  });

  it("supports once and off", async () => {
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, { kernel: kernel() });
    const onceCalls: string[] = [];
    const offCalls: string[] = [];
    const removedOnceCalls: string[] = [];
    const offHandler = (event: { data: TransferRecord }) => {
      offCalls.push(event.data.idempotencyKey);
    };
    const removedOnceHandler = () => {
      removedOnceCalls.push("called");
    };

    runtime.events.once("transfer.updated", (event) => {
      onceCalls.push(event.data.idempotencyKey);
    });
    runtime.on("transfer.updated", offHandler);
    runtime.once("transfer.updated", removedOnceHandler);
    runtime.off("transfer.updated", removedOnceHandler);

    await runtime.execute(PARAMS, { idempotencyKey: "order-1" });
    runtime.off("transfer.updated", offHandler);
    await runtime.execute(PARAMS, { idempotencyKey: "order-2" });

    expect(onceCalls).toEqual(["order-1"]);
    expect(removedOnceCalls).toEqual([]);
    expect(offCalls).toEqual(["order-1"]);
    runtime.off("transfer.updated", offHandler);
  });

  it("emits failure events from the executor", async () => {
    const store = new MemoryTransferStore();
    const errors: string[] = [];
    const runtime = createSettlementRuntime(store, {
      kernel: kernel(async () => {
        throw new Error("burn rejected");
      }),
    });
    runtime.on("transfer.failed", (event) => {
      errors.push(`${event.type}:${event.data.phase}:${event.data.error}`);
    });

    await expect(
      runtime.execute(PARAMS, { idempotencyKey: "order-1" }),
    ).rejects.toThrow("burn rejected");

    expect(errors).toEqual(["transfer.failed:failed:burn rejected"]);
  });

  it("emits events from the reconciler", async () => {
    const store = new MemoryTransferStore();
    await store.create(record());
    const runtime = createSettlementRuntime(store, { kernel: kernel() });
    const events: Array<{ type: string; phase: string; burnTxHash?: string }> =
      [];

    runtime.on("transfer.updated", (event) => {
      events.push({
        type: event.type,
        phase: event.data.phase,
        burnTxHash: event.data.burnTxHash,
      });
    });

    await runtime.reconcile({
      idempotencyKey: "order-1",
      evidence: { burnTxHash: "burn-2" },
    });

    expect(events).toEqual([
      { type: "transfer.updated", phase: "burned", burnTxHash: "burn-2" },
    ]);
  });

  it("emits events from the indexers", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      record({
        idempotencyKey: "stellar-order",
        from: "stellar",
        to: "arc",
        recipient: EVM_RECIPIENT,
        sourceAddress: RECIPIENT,
      }),
    );
    const runtime = createSettlementRuntime(store, { kernel: kernel() });
    const events: Array<{ type: string; phase: string; burnTxHash?: string }> =
      [];

    runtime.on("transfer.updated", (event) => {
      events.push({
        type: event.type,
        phase: event.data.phase,
        burnTxHash: event.data.burnTxHash,
      });
    });

    await runtime.indexStellarBurns({
      network: "mainnet",
      startLedger: 10,
      endLedger: 20,
      reader: stellarReader([stellarBurnEvent("stellar-burn-1")]),
    });

    expect(events).toEqual([
      {
        type: "transfer.updated",
        phase: "burned",
        burnTxHash: "stellar-burn-1",
      },
    ]);
  });

  it("rejects a non-positive handler timeout", () => {
    expect(() =>
      createSettlementRuntime(new MemoryTransferStore(), {
        handlerTimeoutMs: 0,
      }),
    ).toThrow(RangeError);
  });
});
