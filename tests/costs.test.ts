import { describe, expect, it, vi } from "vitest";
import { stellarFeeReport } from "../src/chains/stellar.js";
import {
  arcNetworkFee,
  type CostReader,
  mergeTransferCosts,
  NETWORK_FEE_READ_TIMEOUT_MS,
  type NetworkFeeCost,
  protocolFeeFromMessage,
  readNetworkFee,
  recordTransferCostMetrics,
  stellarNetworkFee,
} from "../src/costs.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { executeTransfer } from "../src/execution/executor.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { reconcileTransfer } from "../src/execution/reconciler.js";
import { transferSchemaRegistry } from "../src/execution/schema-version.js";
import type { SettlementDependencies } from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import { MemoryMetrics } from "../src/observability.js";
import type { TransferParams } from "../src/types.js";
import { buildBurnMessage } from "./helpers/cctp-message.js";

const STELLAR_RECIPIENT =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const ARC_RECIPIENT = `0x${"c".repeat(40)}`;
const ARC_BURN = `0x${"b".repeat(64)}`;
const ARC_MINT = `0x${"d".repeat(64)}`;
const STELLAR_BURN = "e".repeat(64);
const STELLAR_MINT = "f".repeat(64);

/** An Arc receipt, as viem returns it, for a deposit-for-burn. */
const ARC_BURN_RECEIPT = {
  gasUsed: 148_211n,
  effectiveGasPrice: 160_000_000_000n,
};
/** An Arc receipt for a receiveMessage mint. */
const ARC_MINT_RECEIPT = {
  gasUsed: 201_007n,
  effectiveGasPrice: 161_500_000_000n,
};

/** A Soroban `getTransaction` success on protocol 23+ (meta v4) with resource fees. */
const STELLAR_V4 = {
  resultXdr: { feeCharged: 1_234_567n },
  resultMetaXdr: {
    type: "v4",
    v4: {
      sorobanMeta: {
        ext: {
          type: "v1",
          v1: {
            totalNonRefundableResourceFeeCharged: 1_000_000n,
            totalRefundableResourceFeeCharged: 200_000n,
            rentFeeCharged: 34_000n,
          },
        },
      },
    },
  },
};
/** The same on protocol 22 (meta v3). */
const STELLAR_V3 = {
  resultXdr: { feeCharged: 987_654n },
  resultMetaXdr: {
    type: "v3",
    v3: {
      sorobanMeta: {
        ext: {
          type: "v1",
          v1: {
            totalNonRefundableResourceFeeCharged: 800_000n,
            totalRefundableResourceFeeCharged: 150_000n,
            rentFeeCharged: 0n,
          },
        },
      },
    },
  },
};
/** A classic transaction: a charged fee and no Soroban meta. */
const STELLAR_CLASSIC = {
  resultXdr: { feeCharged: 100n },
  resultMetaXdr: { type: "v3", v3: { sorobanMeta: null } },
};

describe("network fee fixtures", () => {
  it("prices an Arc receipt as gasUsed times effectiveGasPrice in 18-decimal USDC", () => {
    expect(arcNetworkFee("burn", ARC_BURN, ARC_BURN_RECEIPT)).toEqual({
      step: "burn",
      chain: "arc",
      transactionHash: ARC_BURN,
      asset: "USDC",
      decimals: 18,
      amount: "0.02371376",
      amountRaw: "23713760000000000",
      gasUsed: "148211",
      effectiveGasPrice: "160000000000",
    });
  });

  it("reads the charged fee and resource fee parts from Stellar meta v4 and v3", () => {
    expect(
      stellarNetworkFee("mint", STELLAR_MINT, stellarFeeReport(STELLAR_V4)),
    ).toEqual({
      step: "mint",
      chain: "stellar",
      transactionHash: STELLAR_MINT,
      asset: "XLM",
      decimals: 7,
      amount: "0.1234567",
      amountRaw: "1234567",
      resourceFee: {
        nonRefundable: "1000000",
        refundable: "200000",
        rent: "34000",
      },
    });
    expect(stellarFeeReport(STELLAR_V3)).toEqual({
      feeCharged: 987_654n,
      resourceFee: { nonRefundable: 800_000n, refundable: 150_000n, rent: 0n },
    });
    expect(stellarFeeReport(STELLAR_CLASSIC)).toEqual({ feeCharged: 100n });
  });
});

describe("protocol fee", () => {
  it("equals burned minus minted for a fast transfer", () => {
    const fee = protocolFeeFromMessage(
      buildBurnMessage({ amountRaw: 25_000_000n, feeExecutedRaw: 3_250n }),
      "arc",
    );
    expect(fee).toEqual({
      asset: "USDC",
      chain: "arc",
      decimals: 6,
      amount: "0.00325",
      amountRaw: "3250",
      burned: "25",
      minted: "24.99675",
    });
    expect(Number(fee.burned) - Number(fee.minted)).toBeCloseTo(
      Number(fee.amount),
      12,
    );
  });

  it("is zero for a standard transfer and uses Stellar's 7 decimals", () => {
    expect(
      protocolFeeFromMessage(
        buildBurnMessage({ amountRaw: 100_000_000n }),
        "stellar",
      ),
    ).toMatchObject({ amount: "0", burned: "10", minted: "10", decimals: 7 });
  });
});

function fixtureReader(): { reader: CostReader; calls: string[] } {
  const calls: string[] = [];
  const byHash: Record<string, () => NetworkFeeCost> = {
    [ARC_BURN]: () => arcNetworkFee("burn", ARC_BURN, ARC_BURN_RECEIPT),
    [ARC_MINT]: () => arcNetworkFee("mint", ARC_MINT, ARC_MINT_RECEIPT),
    [STELLAR_BURN]: () =>
      stellarNetworkFee("burn", STELLAR_BURN, stellarFeeReport(STELLAR_V3)),
    [STELLAR_MINT]: () =>
      stellarNetworkFee("mint", STELLAR_MINT, stellarFeeReport(STELLAR_V4)),
  };
  return {
    calls,
    reader: {
      async networkFee(request) {
        calls.push(`${request.chain}:${request.step}`);
        const build = byHash[request.transactionHash];
        if (!build) {
          throw new Error("no fixture");
        }
        return { ...build(), step: request.step };
      },
    },
  };
}

function deps(
  feeExecutedRaw: bigint,
  amountRaw: bigint,
  costs: CostReader | undefined,
): SettlementDependencies {
  const message = buildBurnMessage({
    forwardRecipient: STELLAR_RECIPIENT,
    amountRaw,
    feeExecutedRaw,
  });
  return {
    chains: {
      arc: {
        chain: "arc",
        burn: async () => ({ transactionHash: ARC_BURN }),
        mint: async () => ({ transactionHash: ARC_MINT }),
      },
      stellar: {
        chain: "stellar",
        burn: async () => ({ transactionHash: STELLAR_BURN }),
        mint: async () => ({ transactionHash: STELLAR_MINT }),
        assertCanReceive: async () => {},
      },
    },
    attestations: {
      read: async () => ({ message, attestation: "0xa", status: "complete" }),
      poll: async () => ({ message, attestation: "0xa", status: "complete" }),
    },
    fees: { fastTransferFeeBps: async () => 13 },
    ...(costs ? { costs } : {}),
  };
}

const transfer = (
  from: "arc" | "stellar",
  speed: "fast" | "standard",
): TransferParams =>
  ({
    from,
    to: from === "arc" ? "stellar" : "arc",
    amount: "25",
    recipient: from === "arc" ? STELLAR_RECIPIENT : ARC_RECIPIENT,
    speed,
    signer: (from === "arc"
      ? { walletClient: { account: `0x${"a".repeat(40)}` } }
      : { publicKey: "GABCD", signTransaction: async () => "" }) as never,
    options: {
      destinationSigner: (from === "arc"
        ? { publicKey: "GABCD", signTransaction: async () => "" }
        : { walletClient: { account: `0x${"a".repeat(40)}` } }) as never,
    },
  }) as TransferParams;

describe("costs on executed transfers", () => {
  it.each([
    ["arc", "fast", 6, 3_250n],
    ["arc", "standard", 6, 0n],
    ["stellar", "fast", 7, 32_500n],
    ["stellar", "standard", 7, 0n],
  ] as const)(
    "records %s %s costs on the record and the result",
    async (from, speed, decimals, feeRaw) => {
      const { reader } = fixtureReader();
      const amountRaw = 25n * 10n ** BigInt(decimals);
      const store = new MemoryTransferStore();
      const { record, result } = await executeTransfer(
        createSettlementKernel(deps(feeRaw, amountRaw, reader)),
        store,
        transfer(from, speed),
        { idempotencyKey: `${from}-${speed}` },
      );

      const to = from === "arc" ? "stellar" : "arc";
      expect(
        record.costs?.networkFees.map((fee) => [
          fee.step,
          fee.chain,
          fee.asset,
        ]),
      ).toEqual([
        ["burn", from, from === "arc" ? "USDC" : "XLM"],
        ["mint", to, to === "arc" ? "USDC" : "XLM"],
      ]);
      const protocol = record.costs?.protocolFee;
      expect(protocol?.amountRaw).toBe(feeRaw.toString());
      expect(
        BigInt(Math.round(Number(protocol?.burned) * 10 ** decimals)),
      ).toBe(amountRaw);
      expect(
        BigInt(
          Math.round(
            (Number(protocol?.burned) - Number(protocol?.minted)) *
              10 ** decimals,
          ),
        ),
      ).toBe(feeRaw);
      expect(result.costs).toEqual(record.costs);
      expect((await store.get(`${from}-${speed}`))?.costs).toEqual(
        record.costs,
      );
    },
  );

  it("keeps the transfer going when a fee cannot be read", async () => {
    const failing: CostReader = {
      networkFee: async () => {
        throw new Error("RPC pruned the transaction");
      },
    };
    const { record } = await executeTransfer(
      createSettlementKernel(deps(0n, 25_000_000n, failing)),
      new MemoryTransferStore(),
      transfer("arc", "standard"),
      { idempotencyKey: "no-fees" },
    );
    expect(record.phase).toBe("minted");
    expect(record.costs).toEqual({
      protocolFee: expect.objectContaining({ amount: "0" }),
      networkFees: [],
    });
  });

  it("continues the transfer when a fee read never resolves", async () => {
    vi.useFakeTimers();
    try {
      const hung: CostReader = { networkFee: () => new Promise(() => {}) };
      const kernelDeps = deps(0n, 25_000_000n, hung);
      let mintCalls = 0;
      kernelDeps.chains.stellar.mint = async () => {
        mintCalls += 1;
        return { transactionHash: STELLAR_MINT };
      };
      const pending = executeTransfer(
        createSettlementKernel(kernelDeps),
        new MemoryTransferStore(),
        transfer("arc", "standard"),
        { idempotencyKey: "hung-fee" },
      );
      let settled = false;
      pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let i = 0; i < 10 && !settled; i += 1) {
        await vi.advanceTimersByTimeAsync(NETWORK_FEE_READ_TIMEOUT_MS);
      }
      const { record } = await pending;
      expect(mintCalls).toBe(1);
      expect(record.phase).toBe("minted");
      expect(record.costs?.networkFees).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds no costs when the dependencies cannot read them", async () => {
    const { record, result } = await executeTransfer(
      createSettlementKernel(deps(0n, 25_000_000n, undefined)),
      new MemoryTransferStore(),
      transfer("arc", "standard"),
      { idempotencyKey: "untracked" },
    );
    expect(record.costs).toBeUndefined();
    expect(result).not.toHaveProperty("costs");
  });

  it("records costs when a pending transfer is completed later", async () => {
    const { reader } = fixtureReader();
    const kernel = createSettlementKernel(deps(3_250n, 25_000_000n, reader));
    const store = new MemoryTransferStore();
    const params = transfer("arc", "fast");
    const pending = await executeTransfer(
      kernel,
      store,
      { ...params, options: {} },
      { idempotencyKey: "later" },
    );
    expect(pending.record.phase).toBe("pending");
    expect(pending.record.costs?.networkFees).toHaveLength(1);

    const stored = (await store.get("later")) as TransferRecord;
    stored.phase = "recoverable";
    delete stored.result;
    await store.put(stored);
    const { record } = await executeTransfer(kernel, store, params, {
      idempotencyKey: "later",
    });
    expect(record.phase).toBe("minted");
    expect(record.costs?.networkFees.map((fee) => fee.step)).toEqual([
      "burn",
      "mint",
    ]);
    expect(record.costs?.protocolFee?.amount).toBe("0.00325");
  });
});

describe("costs from reconciliation", () => {
  it("reads fees for evidence the record has no cost for yet, once", async () => {
    const { reader, calls } = fixtureReader();
    const store = new MemoryTransferStore();
    await store.create({
      idempotencyKey: "rec",
      phase: "burning",
      from: "stellar",
      to: "arc",
      network: "mainnet",
      amount: "25",
      recipient: ARC_RECIPIENT,
      createdAt: 1,
      updatedAt: 1,
    });

    const first = await reconcileTransfer(store, {
      idempotencyKey: "rec",
      evidence: { burnTxHash: STELLAR_BURN, mintTxHash: ARC_MINT },
      costs: reader,
    });
    expect(first.record.costs?.networkFees.map((fee) => fee.step)).toEqual([
      "burn",
      "mint",
    ]);
    expect(first.result?.costs).toEqual(first.record.costs);

    const again = await reconcileTransfer(store, {
      idempotencyKey: "rec",
      evidence: { burnTxHash: STELLAR_BURN, mintTxHash: ARC_MINT },
      costs: reader,
    });
    expect(again.changed).toBe(false);
    expect(calls).toEqual(["stellar:burn", "arc:mint"]);
  });
});

describe("cost bookkeeping", () => {
  it("resolves a hung fee read to undefined once the timeout elapses", async () => {
    vi.useFakeTimers();
    try {
      const hung: CostReader = { networkFee: () => new Promise(() => {}) };
      const read = readNetworkFee(
        hung,
        {
          step: "burn",
          chain: "arc",
          transactionHash: ARC_BURN,
          network: "testnet",
        },
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(read).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces a step's fee instead of adding a second one", () => {
    const burn = arcNetworkFee("burn", ARC_BURN, ARC_BURN_RECEIPT);
    const merged = mergeTransferCosts(
      { networkFees: [burn] },
      { networkFees: [{ ...burn, amount: "1" }] },
    );
    expect(merged.networkFees).toHaveLength(1);
    expect(merged.networkFees[0]?.amount).toBe("1");
  });

  it("reads a version 2 record as version 3 with no costs", () => {
    const upgraded = transferSchemaRegistry.upgrade({
      schemaVersion: 2,
      idempotencyKey: "old",
      fee: "0.01",
    });
    expect(upgraded.record).toEqual({
      schemaVersion: 3,
      idempotencyKey: "old",
      fee: "0.01",
    });
  });

  it("emits protocol and network fees as metrics", () => {
    const metrics = new MemoryMetrics();
    recordTransferCostMetrics(metrics, {
      protocolFee: protocolFeeFromMessage(
        buildBurnMessage({ amountRaw: 25_000_000n, feeExecutedRaw: 3_250n }),
        "arc",
      ),
      networkFees: [
        stellarNetworkFee("mint", STELLAR_MINT, stellarFeeReport(STELLAR_V4)),
      ],
    });
    expect(
      metrics
        .snapshot()
        .map((sample) => [sample.name, sample.value, sample.labels]),
    ).toEqual([
      ["parabola_transfer_protocol_fees_total", 0.00325, { chain: "arc" }],
      [
        "parabola_transfer_network_fees_total",
        0.1234567,
        { chain: "stellar", asset: "XLM", step: "mint" },
      ],
    ]);
  });
});
