import { nativeToScVal } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertChainAdapterConforms,
  ConformanceError,
  probeChainAdapter,
} from "../src/conformance/chain-adapter.js";
import { ARC_DOMAIN, STELLAR_DOMAIN } from "../src/constants.js";
import { executeTransfer } from "../src/execution/executor.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { AlreadyMintedError } from "../src/index.js";
import type {
  ChainAdapter,
  SettlementDependencies,
} from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";

const mockReadContract = vi.fn();
const mockGetBlockNumber = vi.fn();
const mockGetLogs = vi.fn();

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      readContract: mockReadContract,
      getBlockNumber: mockGetBlockNumber,
      getLogs: mockGetLogs,
      waitForTransactionReceipt: vi.fn(),
    })),
  };
});

const mockSimulateTransaction = vi.fn();
const mockGetLatestLedger = vi.fn();
const mockGetEvents = vi.fn();

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(function Server() {
        return {
          simulateTransaction: mockSimulateTransaction,
          getLatestLedger: mockGetLatestLedger,
          getEvents: mockGetEvents,
        };
      }),
    },
  };
});

import { isNonceUsedOnArc } from "../src/chains/arc.js";
import { isNonceUsedOnStellar } from "../src/chains/stellar.js";
import { findArcMintTxHashByNonce } from "../src/indexer/arc-mints.js";
import { findStellarMintTxHashByNonce } from "../src/indexer/stellar-mints.js";

function buildCctpV2Message(
  sourceDomain: number,
  nonceHex: `0x${string}`,
): `0x${string}` {
  const buf = Buffer.alloc(376);
  buf.writeUInt32BE(1, 0);
  buf.writeUInt32BE(sourceDomain, 4);
  buf.writeUInt32BE(
    sourceDomain === ARC_DOMAIN ? STELLAR_DOMAIN : ARC_DOMAIN,
    8,
  );
  Buffer.from(nonceHex.slice(2), "hex").copy(buf, 12);
  return `0x${buf.toString("hex")}`;
}

const TEST_NONCE =
  "0x1111111111111111111111111111111111111111111111111111111111111111" as const;

describe("preflight already-minted nonce checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("Arc usedNonces", () => {
    it("returns true when MessageTransmitterV2.usedNonces returns 1n", async () => {
      mockReadContract.mockResolvedValueOnce(1n);
      const used = await isNonceUsedOnArc({
        nonce: TEST_NONCE,
        network: "testnet",
      });
      expect(used).toBe(true);
      expect(mockReadContract).toHaveBeenCalledWith(
        expect.objectContaining({
          functionName: "usedNonces",
          args: [TEST_NONCE],
        }),
      );
    });

    it("returns false when MessageTransmitterV2.usedNonces returns 0n", async () => {
      mockReadContract.mockResolvedValueOnce(0n);
      const used = await isNonceUsedOnArc({
        nonce: TEST_NONCE,
        network: "mainnet",
      });
      expect(used).toBe(false);
    });

    it("finds the Arc mint tx hash from recent MessageReceived logs", async () => {
      mockGetBlockNumber.mockResolvedValueOnce(50_000n);
      mockGetLogs.mockResolvedValueOnce([
        {
          transactionHash: "0xmint_arc_tx",
          args: { sourceDomain: STELLAR_DOMAIN, nonce: TEST_NONCE },
        },
      ]);
      const hash = await findArcMintTxHashByNonce({
        nonce: TEST_NONCE,
        sourceDomain: STELLAR_DOMAIN,
        network: "testnet",
      });
      expect(hash).toBe("0xmint_arc_tx");
    });

    it("returns undefined if Arc mint log lookup fails", async () => {
      mockGetBlockNumber.mockRejectedValueOnce(new Error("rpc down"));
      const hash = await findArcMintTxHashByNonce({
        nonce: TEST_NONCE,
        network: "testnet",
      });
      expect(hash).toBeUndefined();
    });
  });

  describe("Stellar is_nonce_used", () => {
    it("returns true when simulation returns true", async () => {
      mockSimulateTransaction.mockResolvedValueOnce({
        id: "1",
        latestLedger: 100,
        transactionData: {},
        result: { retval: nativeToScVal(true, { type: "bool" }) },
      });
      const used = await isNonceUsedOnStellar({
        nonce: TEST_NONCE,
        network: "testnet",
      });
      expect(used).toBe(true);
    });

    it("returns false when simulation returns false", async () => {
      mockSimulateTransaction.mockResolvedValueOnce({
        id: "1",
        latestLedger: 100,
        transactionData: {},
        result: { retval: nativeToScVal(false, { type: "bool" }) },
      });
      const used = await isNonceUsedOnStellar({
        nonce: TEST_NONCE,
        network: "mainnet",
      });
      expect(used).toBe(false);
    });

    it("throws when simulation returns an error", async () => {
      mockSimulateTransaction.mockResolvedValueOnce({
        id: "1",
        latestLedger: 100,
        error: "HostError: contract error",
      });
      await expect(
        isNonceUsedOnStellar({ nonce: TEST_NONCE, network: "testnet" }),
      ).rejects.toThrow(
        "Failed to check Stellar MessageTransmitter nonce state",
      );
    });

    it("finds the Stellar mint tx hash from recent message_received events", async () => {
      mockGetLatestLedger.mockResolvedValueOnce({ sequence: 5000 });
      mockGetEvents.mockResolvedValueOnce({
        events: [
          {
            type: "contract",
            inSuccessfulContractCall: true,
            txHash: "stellar_mint_tx_hash",
            topic: [
              nativeToScVal("message_received", { type: "symbol" }),
              nativeToScVal("caller", { type: "string" }),
              nativeToScVal(Buffer.from(TEST_NONCE.slice(2), "hex"), {
                type: "bytes",
              }),
            ],
            value: nativeToScVal([]),
          },
        ],
        latestLedger: 5000,
      });
      const hash = await findStellarMintTxHashByNonce({
        nonce: TEST_NONCE,
        network: "testnet",
      });
      expect(hash).toBe("stellar_mint_tx_hash");
    });
  });

  describe("kernel and durable executor preflight", () => {
    const message = buildCctpV2Message(STELLAR_DOMAIN, TEST_NONCE);
    const attestation = "0xattestation" as const;
    const dummyArcSigner = {
      walletClient: { account: "0x1111111111111111111111111111111111111111" },
    } as never;
    const dummyStellarSigner = {
      publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      signTransaction: vi.fn(),
    };

    function makeDeps(checkMintStatus: ChainAdapter["checkMintStatus"]) {
      const arcMint = vi
        .fn()
        .mockResolvedValue({ transactionHash: "0xnew_mint" });
      const stellarBurn = vi
        .fn()
        .mockResolvedValue({ transactionHash: "stellar_burn_1" });
      const deps: SettlementDependencies = {
        chains: {
          arc: {
            chain: "arc",
            burn: vi.fn().mockResolvedValue({ transactionHash: "0xarc_burn" }),
            mint: arcMint,
            checkMintStatus,
          },
          stellar: {
            chain: "stellar",
            burn: stellarBurn,
            mint: vi
              .fn()
              .mockResolvedValue({ transactionHash: "stellar_mint" }),
          },
        },
        attestations: {
          read: vi.fn().mockResolvedValue({
            message,
            attestation,
            status: "complete",
          }),
          poll: vi.fn().mockResolvedValue({
            message,
            attestation,
            status: "complete",
          }),
        },
        fees: {
          fastTransferFeeBps: vi.fn().mockResolvedValue(0),
        },
      };
      return { deps, arcMint };
    }

    it("throws AlreadyMintedError and skips mint() when nonce is used", async () => {
      const { deps, arcMint } = makeDeps(async () => ({
        minted: true,
        mintTxHash: "0xexisting_mint",
      }));
      const kernel = createSettlementKernel(deps);

      await expect(
        kernel.completeMint({
          from: "stellar",
          to: "arc",
          burnTxHash: "stellar_burn_1",
          network: "testnet",
          signer: dummyArcSigner,
        }),
      ).rejects.toThrow(AlreadyMintedError);

      expect(arcMint).not.toHaveBeenCalled();

      try {
        await kernel.completeMint({
          from: "stellar",
          to: "arc",
          burnTxHash: "stellar_burn_1",
          network: "testnet",
          signer: dummyArcSigner,
        });
      } catch (err) {
        expect(err).toBeInstanceOf(AlreadyMintedError);
        const already = err as AlreadyMintedError;
        expect(already.burnTxHash).toBe("stellar_burn_1");
        expect(already.mintTxHash).toBe("0xexisting_mint");
        expect(already.attestationHash).toBe(attestation);
      }
    });

    it("returns idempotent success when treatAlreadyMintedAsSuccess is true", async () => {
      const { deps, arcMint } = makeDeps(async () => ({
        minted: true,
        mintTxHash: "0xexisting_mint",
      }));
      const kernel = createSettlementKernel(deps);

      const result = await kernel.completeMint({
        from: "stellar",
        to: "arc",
        burnTxHash: "stellar_burn_1",
        network: "testnet",
        signer: dummyArcSigner,
        options: { treatAlreadyMintedAsSuccess: true },
      });

      expect(arcMint).not.toHaveBeenCalled();
      expect(result).toEqual({
        mintTxHash: "0xexisting_mint",
        attestationHash: attestation,
        alreadyMinted: true,
      });
    });

    it("proceeds to mint() when nonce is unused", async () => {
      const { deps, arcMint } = makeDeps(async () => ({ minted: false }));
      const kernel = createSettlementKernel(deps);

      const result = await kernel.completeMint({
        from: "stellar",
        to: "arc",
        burnTxHash: "stellar_burn_1",
        network: "testnet",
        signer: dummyArcSigner,
      });

      expect(arcMint).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        mintTxHash: "0xnew_mint",
        attestationHash: attestation,
      });
    });

    it("reconciles a resumed durable transfer to minted when already minted on-chain", async () => {
      const { deps, arcMint } = makeDeps(async () => ({
        minted: true,
        mintTxHash: "0xexisting_mint",
      }));
      const kernel = createSettlementKernel(deps);
      const store = new MemoryTransferStore();
      await store.create({
        idempotencyKey: "key-1",
        phase: "recoverable",
        from: "stellar",
        to: "arc",
        network: "testnet",
        amount: "10.00",
        recipient: "0x1111111111111111111111111111111111111111",
        sourceAddress: dummyStellarSigner.publicKey,
        burnTxHash: "stellar_burn_1",
        createdAt: Date.now() - 1000,
        updatedAt: Date.now() - 1000,
      });

      const outcome = await executeTransfer(
        kernel,
        store,
        {
          from: "stellar",
          to: "arc",
          amount: "10.00",
          recipient: "0x1111111111111111111111111111111111111111",
          speed: "standard",
          network: "testnet",
          signer: dummyStellarSigner,
          options: { destinationSigner: dummyArcSigner },
        },
        { idempotencyKey: "key-1" },
      );

      expect(arcMint).not.toHaveBeenCalled();
      expect(outcome.record.phase).toBe("minted");
      expect(outcome.record.mintTxHash).toBe("0xexisting_mint");
      expect(outcome.result.status).toBe("success");
      expect(outcome.result.mintTxHash).toBe("0xexisting_mint");
    });
  });

  describe("conformance harness", () => {
    it("rejects a non-function checkMintStatus capability", () => {
      const badAdapter = {
        chain: "arc",
        burn: vi.fn(),
        mint: vi.fn(),
        checkMintStatus: "not-a-function",
      } as unknown as ChainAdapter;

      expect(() => assertChainAdapterConforms(badAdapter)).toThrow(
        ConformanceError,
      );
    });

    it("probes checkMintStatus when mintStatusProbe is provided", async () => {
      const checkMintStatus = vi.fn().mockResolvedValue({ minted: false });
      const adapter: ChainAdapter = {
        chain: "arc",
        burn: vi.fn().mockResolvedValue({ transactionHash: "0xburn" }),
        mint: vi.fn().mockResolvedValue({ transactionHash: "0xmint" }),
        checkMintStatus,
      };

      const result = await probeChainAdapter(adapter, {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        signer: {} as never,
        message: "0x1234",
        attestation: "0x5678",
        mintStatusProbe: {
          sourceDomain: STELLAR_DOMAIN,
          nonce: TEST_NONCE,
        },
      });

      expect(result.mintStatusCheck).toBe("passed");
      expect(checkMintStatus).toHaveBeenCalledWith({
        sourceDomain: STELLAR_DOMAIN,
        nonce: TEST_NONCE,
        network: "testnet",
        rpcUrl: undefined,
      });
    });
  });
});
