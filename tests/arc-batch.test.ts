import { describe, expect, it, vi } from "vitest";
import {
  Eip5792BatchError,
  sendAtomicApproveAndBurnBatch,
  supportsAtomicBatching,
} from "../src/chains/arc-batch.js";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as const;
const ARC_TESTNET_CHAIN_ID = 5042002;
const ARC_TESTNET_HEX = `0x${ARC_TESTNET_CHAIN_ID.toString(16)}`;

describe("EIP-5792 atomic approve+burn batching", () => {
  it("detects supported and unsupported wallets via wallet_getCapabilities", async () => {
    const supportedWallet = {
      request: vi.fn(async () => ({
        [ARC_TESTNET_HEX]: { atomic: { status: "supported" } },
      })),
    };
    expect(
      await supportsAtomicBatching(
        supportedWallet,
        ACCOUNT,
        ARC_TESTNET_CHAIN_ID,
      ),
    ).toBe(true);

    const unsupportedWallet = {
      request: vi.fn(async () => {
        throw new Error("Method not found (-32601)");
      }),
    };
    expect(
      await supportsAtomicBatching(
        unsupportedWallet,
        ACCOUNT,
        ARC_TESTNET_CHAIN_ID,
      ),
    ).toBe(false);
  });

  it("submits atomic batch, polls until confirmed, and extracts burn tx hash", async () => {
    let polls = 0;
    const wallet = {
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === "wallet_sendCalls") {
          return { id: "batch_0x123" };
        }
        if (method === "wallet_getCallsStatus") {
          polls += 1;
          if (polls === 1) {
            return { status: 100 };
          }
          return {
            status: 200,
            receipts: [{ transactionHash: "0xburnhash1234", status: "0x1" }],
          };
        }
        throw new Error(`Unexpected method ${method}`);
      }),
    };

    const result = await sendAtomicApproveAndBurnBatch({
      wallet,
      account: ACCOUNT,
      chainId: ARC_TESTNET_CHAIN_ID,
      calls: [
        { to: ACCOUNT, data: "0x095ea7b3" },
        { to: ACCOUNT, data: "0xabcdef01" },
      ],
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });

    expect(result).toEqual({
      batchId: "batch_0x123",
      transactionHash: "0xburnhash1234",
    });
    expect(polls).toBe(2);
  });

  it("throws Eip5792BatchError when a batch fails or contains a reverted receipt", async () => {
    const failedWallet = {
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === "wallet_sendCalls") return "batch_fail";
        return { status: 500 };
      }),
    };

    await expect(
      sendAtomicApproveAndBurnBatch({
        wallet: failedWallet,
        account: ACCOUNT,
        chainId: ARC_TESTNET_CHAIN_ID,
        calls: [{ to: ACCOUNT, data: "0x01" }],
        sleep: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(Eip5792BatchError);

    const revertedWallet = {
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === "wallet_sendCalls") return "batch_rev";
        return {
          status: 200,
          receipts: [{ transactionHash: "0xbad", status: "0x0" }],
        };
      }),
    };

    await expect(
      sendAtomicApproveAndBurnBatch({
        wallet: revertedWallet,
        account: ACCOUNT,
        chainId: ARC_TESTNET_CHAIN_ID,
        calls: [{ to: ACCOUNT, data: "0x01" }],
        sleep: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(Eip5792BatchError);
  });
});
