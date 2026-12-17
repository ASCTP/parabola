import { StrKey, nativeToScVal, xdr, type rpc } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { stellarConfig } from "../../src/constants.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import {
  LedgerRangeUnavailableError,
  createHorizonEventReader,
  extractContractEventsFromMetaXdr,
  indexStellarMints,
  type StellarEventReader,
  type StellarHorizonReader,
} from "../../src/indexer/index.js";

function makeMintEvent(params: {
  ledger: number;
  txHash: string;
  recipient: string;
  amount: bigint;
  network?: "mainnet" | "testnet";
}): rpc.Api.EventResponse {
  const stellar = stellarConfig(params.network ?? "testnet");
  return {
    id: `${params.ledger}-${params.txHash}`,
    type: "contract",
    ledger: params.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    contractId:
      stellar.cctpForwarder as unknown as rpc.Api.EventResponse["contractId"],
    pagingToken: `${params.ledger}`,
    topic: [nativeToScVal("mint_and_forward", { type: "symbol" })],
    value: xdr.ScVal.scvVec([
      nativeToScVal(params.recipient, { type: "address" }),
      nativeToScVal(stellar.usdc, { type: "address" }),
      nativeToScVal(params.amount, { type: "i128" }),
    ]),
    inSuccessfulContractCall: true,
    txHash: params.txHash,
    transactionIndex: 0,
    operationIndex: 0,
  } as unknown as rpc.Api.EventResponse;
}

function makeMetaXdrForMint(params: {
  recipient: string;
  amount: bigint;
  network?: "mainnet" | "testnet";
}): string {
  const stellar = stellarConfig(params.network ?? "testnet");
  const contractHash = StrKey.decodeContract(stellar.cctpForwarder);
  const XdrAny = xdr as unknown as Record<string, unknown>;
  const ExtensionPoint = XdrAny.ExtensionPoint as { v0(): unknown };
  const ContractEvent = XdrAny.ContractEvent as new (
    args: Record<string, unknown>,
  ) => unknown;
  const ContractEventType = XdrAny.ContractEventType as {
    contract: unknown;
  };
  const ContractEventBody = XdrAny.ContractEventBody as {
    v0(v: unknown): unknown;
  };
  const ContractEventV0 = XdrAny.ContractEventV0 as new (
    args: Record<string, unknown>,
  ) => unknown;
  const SorobanTransactionMeta = XdrAny.SorobanTransactionMeta as new (
    args: Record<string, unknown>,
  ) => unknown;
  const SorobanTransactionMetaExt = XdrAny.SorobanTransactionMetaExt as {
    v0(): unknown;
  };
  const TransactionMetaV3 = XdrAny.TransactionMetaV3 as new (
    args: Record<string, unknown>,
  ) => unknown;
  const TransactionMeta = XdrAny.TransactionMeta as {
    v3(v: unknown): { toXDR(enc: string): string };
  };

  const ContractId = XdrAny.ContractId as new (bytes: Uint8Array) => unknown;
  const contractEvent = new ContractEvent({
    ext: ExtensionPoint.v0(),
    contractId: new ContractId(contractHash),
    type: ContractEventType.contract,
    body: ContractEventBody.v0(
      new ContractEventV0({
        topics: [nativeToScVal("mint_and_forward", { type: "symbol" })],
        data: xdr.ScVal.scvVec([
          nativeToScVal(params.recipient, { type: "address" }),
          nativeToScVal(stellar.usdc, { type: "address" }),
          nativeToScVal(params.amount, { type: "i128" }),
        ]),
      }),
    ),
  });

  const sorobanMeta = new SorobanTransactionMeta({
    ext: SorobanTransactionMetaExt.v0(),
    events: [contractEvent],
    returnValue: xdr.ScVal.scvVoid(),
    diagnosticEvents: [],
  });

  const txMetaV3 = new TransactionMetaV3({
    ext: ExtensionPoint.v0(),
    txChangesBefore: [],
    operations: [],
    txChangesAfter: [],
    sorobanMeta,
  });

  return TransactionMeta.v3(txMetaV3).toXDR("base64");
}

describe("Stellar event history beyond RPC retention window", () => {
  const recipient = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

  it("reads purely from RPC when range is inside retention window", async () => {
    const store = new MemoryTransferStore();
    await store.put({
      idempotencyKey: "in-window",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient,
      burnTxHash: "0xburn-in",
      createdAt: 1,
      updatedAt: 1,
    });

    const rpcReader: StellarEventReader = {
      getHealth: vi.fn(async () => ({ oldestLedger: 500, latestLedger: 1000 })),
      getEvents: vi.fn(async () => ({
        events: [
          makeMintEvent({
            ledger: 600,
            txHash: "mint-rpc-600",
            recipient,
            amount: 100_000_000n,
          }),
        ],
        latestLedger: 1000,
      })) as unknown as StellarEventReader["getEvents"],
    };
    const horizonReader: StellarHorizonReader = {
      getContractEvents: vi.fn(async () => []),
    };

    const summary = await indexStellarMints(store, {
      network: "testnet",
      startLedger: 550,
      endLedger: 650,
      reader: rpcReader,
      horizonReader,
    });

    expect(summary.reconciled).toHaveLength(1);
    expect(summary.reconciled[0]?.record.mintTxHash).toBe("mint-rpc-600");
    expect(summary.sources).toEqual({ rpc: 1 });
    expect(horizonReader.getContractEvents).not.toHaveBeenCalled();
  });

  it("reads purely from Horizon when range is entirely before RPC retention window", async () => {
    const store = new MemoryTransferStore();
    await store.put({
      idempotencyKey: "old-transfer",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "15",
      recipient,
      burnTxHash: "0xburn-old",
      createdAt: 1,
      updatedAt: 1,
    });

    const rpcReader: StellarEventReader = {
      getHealth: vi.fn(async () => ({ oldestLedger: 500, latestLedger: 1000 })),
      getEvents: vi.fn() as unknown as StellarEventReader["getEvents"],
    };

    const metaXdr = makeMetaXdrForMint({
      recipient,
      amount: 150_000_000n,
      network: "testnet",
    });
    const fakeFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        _embedded: {
          records: [
            { hash: "failed-tx", ledger: 100, successful: false },
            {
              hash: "mint-horizon-100",
              ledger: 100,
              successful: true,
              result_meta_xdr: metaXdr,
            },
          ],
        },
        _links: {},
      }),
    })) as unknown as typeof globalThis.fetch;

    // Non-matching contractId returns empty
    expect(
      extractContractEventsFromMetaXdr(metaXdr, "COTHER", 100, "tx-other"),
    ).toEqual([]);

    const summary = await indexStellarMints(store, {
      network: "testnet",
      startLedger: 100,
      endLedger: 100,
      reader: rpcReader,
      horizonReader: createHorizonEventReader({
        network: "testnet",
        fetch: fakeFetch,
      }),
    });

    expect(summary.reconciled).toHaveLength(1);
    expect(summary.reconciled[0]?.record.phase).toBe("minted");
    expect(summary.reconciled[0]?.record.mintTxHash).toBe("mint-horizon-100");
    expect(summary.sources).toEqual({ horizon: 1 });
    expect(rpcReader.getEvents).not.toHaveBeenCalled();
  });

  it("splits ranges crossing the RPC retention boundary and matches events identically from both sources", async () => {
    const store = new MemoryTransferStore();
    await store.put({
      idempotencyKey: "before-boundary",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient,
      burnTxHash: "0xburn-1",
      createdAt: 1,
      updatedAt: 1,
    });
    await store.put({
      idempotencyKey: "after-boundary",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "20",
      recipient,
      burnTxHash: "0xburn-2",
      createdAt: 2,
      updatedAt: 2,
    });

    const rpcReader: StellarEventReader = {
      getHealth: vi.fn(async () => ({ oldestLedger: 500, latestLedger: 1000 })),
      getEvents: vi.fn(async () => ({
        events: [
          makeMintEvent({
            ledger: 505,
            txHash: "mint-rpc-505",
            recipient,
            amount: 200_000_000n,
          }),
        ],
        latestLedger: 1000,
      })) as unknown as StellarEventReader["getEvents"],
    };
    const horizonReader: StellarHorizonReader = {
      getContractEvents: vi.fn(async () => [
        makeMintEvent({
          ledger: 495,
          txHash: "mint-horizon-495",
          recipient,
          amount: 100_000_000n,
        }),
      ]),
    };

    const summary = await indexStellarMints(store, {
      network: "testnet",
      startLedger: 490,
      endLedger: 510,
      reader: rpcReader,
      horizonReader,
    });

    expect(horizonReader.getContractEvents).toHaveBeenCalledWith({
      contractId: stellarConfig("testnet").cctpForwarder,
      startLedger: 490,
      endLedger: 499,
    });
    expect(rpcReader.getEvents).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 500, endLedger: 510 }),
    );
    expect(summary.reconciled).toHaveLength(2);
    expect(summary.sources).toEqual({ horizon: 1, rpc: 1 });
  });

  it("throws LedgerRangeUnavailableError naming the range when neither source can provide it", async () => {
    const store = new MemoryTransferStore();
    await store.put({
      idempotencyKey: "unavail-1",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient,
      burnTxHash: "0xburn-x",
      createdAt: 1,
      updatedAt: 1,
    });

    const rpcReader: StellarEventReader = {
      getHealth: vi.fn(async () => ({ oldestLedger: 500, latestLedger: 1000 })),
      getEvents: vi.fn() as unknown as StellarEventReader["getEvents"],
    };

    await expect(
      indexStellarMints(store, {
        network: "testnet",
        startLedger: 100,
        endLedger: 200,
        reader: rpcReader,
      }),
    ).rejects.toThrow(LedgerRangeUnavailableError);

    // Invalid XDR returns empty safely
    expect(
      extractContractEventsFromMetaXdr("not-valid-xdr", "C123", 1, "tx1"),
    ).toEqual([]);

    // Horizon HTTP error and network error throw LedgerRangeUnavailableError
    const failingHttpReader = createHorizonEventReader({
      network: "mainnet",
      horizonUrl: "https://horizon.example.com/",
      fetch: vi.fn(async () => ({
        ok: false,
        status: 404,
        json: async () => ({}),
      })) as unknown as typeof globalThis.fetch,
    });
    await expect(
      failingHttpReader.getContractEvents({
        contractId: "C123",
        startLedger: 10,
        endLedger: 10,
      }),
    ).rejects.toThrow(LedgerRangeUnavailableError);

    const failingNetReader = createHorizonEventReader({
      network: "testnet",
      fetch: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof globalThis.fetch,
    });
    await expect(
      failingNetReader.getContractEvents({
        contractId: "C123",
        startLedger: 10,
        endLedger: 10,
      }),
    ).rejects.toThrow(LedgerRangeUnavailableError);
  });
});
