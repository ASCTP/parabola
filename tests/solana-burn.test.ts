import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SolanaBurnNotFinalizedError,
  SolanaNotCctpBurnError,
} from "../src/errors.js";
import { getAttestation, pollForAttestation } from "../src/iris/poll.js";
import {
  SOLANA_CCTP_DOMAIN,
  extractCctpMessageFromMessageSentAccount,
  isSolanaSignature,
  resolveSolanaBurn,
} from "../src/iris/solana-burn.js";
import { encodeStellarForwardHook } from "../src/utils/encoding.js";

const SAMPLE_SOLANA_SIG =
  "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const MESSAGE_TRANSMITTER_V2 = "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC";
const STELLAR_RECIPIENT =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

/**
 * Build a valid CCTP V2 burn message buffer (376 bytes + optional hookData)
 * wrapped in an Anchor MessageSent account (8-byte discriminator + 32-byte rentPayer + 4-byte LE len + message).
 */
function buildMessageSentAccountFixture(options: {
  sourceDomain: number;
  destinationDomain: number;
  amountRaw: bigint;
  hookData?: Buffer;
}): Buffer {
  const hook = options.hookData ?? Buffer.alloc(0);
  const message = Buffer.alloc(376 + hook.length);

  // Header
  message.writeUInt32BE(1, 0); // version
  message.writeUInt32BE(options.sourceDomain, 4);
  message.writeUInt32BE(options.destinationDomain, 8);
  message.fill(0x11, 12, 44); // nonce
  message.fill(0x22, 44, 76); // sender
  message.fill(0x33, 76, 108); // recipient
  message.fill(0x00, 108, 140); // destinationCaller
  message.writeUInt32BE(1000, 140); // minFinalityThreshold
  message.writeUInt32BE(1000, 144); // finalityThresholdExecuted

  // Burn body
  message.writeUInt32BE(1, 148); // burnBodyVersion
  message.fill(0x44, 152, 184); // burnToken
  message.fill(0x55, 184, 216); // mintRecipient
  message.writeBigUInt64BE(options.amountRaw, 216 + 24); // amount (uint256)
  message.fill(0x66, 248, 280); // messageSender
  message.writeBigUInt64BE(500n, 280 + 24); // maxFee
  message.writeBigUInt64BE(0n, 312 + 24); // feeExecuted
  message.writeBigUInt64BE(0n, 344 + 24); // expirationBlock
  if (hook.length > 0) {
    hook.copy(message, 376);
  }

  const account = Buffer.alloc(8 + 32 + 4 + message.length);
  account.fill(0xaa, 0, 8); // Anchor discriminator
  account.fill(0xbb, 8, 40); // rent_payer
  account.writeUInt32LE(message.length, 40);
  message.copy(account, 44);
  return account;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Solana burn resolution and attestation lookup", () => {
  it("recognizes valid base58 Solana transaction signatures", () => {
    expect(isSolanaSignature(SAMPLE_SOLANA_SIG)).toBe(true);
    expect(isSolanaSignature("0x1234")).toBe(false);
    expect(isSolanaSignature("")).toBe(false);
  });

  it("decodes a finalized Solana CCTP V2 burn fixture including Stellar forward hook", async () => {
    const hookHex = encodeStellarForwardHook(STELLAR_RECIPIENT);
    const hookBytes = Buffer.from(hookHex.slice(2), "hex");
    const accountData = buildMessageSentAccountFixture({
      sourceDomain: SOLANA_CCTP_DOMAIN,
      destinationDomain: 27,
      amountRaw: 2_500_000n,
      hookData: hookBytes,
    });

    const mockFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as {
          method: string;
          params: unknown[];
        };
        if (req.method === "getTransaction") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                meta: { err: null },
                transaction: {
                  message: {
                    accountKeys: [
                      MESSAGE_TRANSMITTER_V2,
                      "EventDataAccount111111111111111111111111111",
                    ],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              value: {
                owner: MESSAGE_TRANSMITTER_V2,
                data: [accountData.toString("base64"), "base64"],
              },
            },
          }),
          { status: 200 },
        );
      },
    );

    const resolved = await resolveSolanaBurn({
      signature: SAMPLE_SOLANA_SIG,
      network: "testnet",
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(resolved.burnTxHash).toBe(SAMPLE_SOLANA_SIG);
    expect(resolved.sourceDomain).toBe(5);
    expect(resolved.destinationDomain).toBe(27);
    expect(resolved.amount).toBe("2.5");
    expect(resolved.forwardRecipient).toBe(STELLAR_RECIPIENT);
  });

  it("throws SolanaBurnNotFinalizedError when the transaction is not finalized", async () => {
    const mockFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), {
          status: 200,
        }),
    );

    await expect(
      resolveSolanaBurn({
        signature: SAMPLE_SOLANA_SIG,
        network: "testnet",
        fetchFn: mockFetch as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(SolanaBurnNotFinalizedError);
  });

  it("throws SolanaNotCctpBurnError for non-CCTP or failed transactions", async () => {
    const failedFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { meta: { err: { InstructionError: [0, "Custom"] } } },
          }),
          { status: 200 },
        ),
    );

    await expect(
      resolveSolanaBurn({
        signature: SAMPLE_SOLANA_SIG,
        network: "testnet",
        fetchFn: failedFetch as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(SolanaNotCctpBurnError);

    const noEventFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as { method: string };
        if (req.method === "getTransaction") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                meta: { err: null },
                transaction: {
                  message: {
                    accountKeys: ["11111111111111111111111111111111"],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              value: {
                owner: "11111111111111111111111111111111",
                data: ["", "base64"],
              },
            },
          }),
          { status: 200 },
        );
      },
    );

    await expect(
      resolveSolanaBurn({
        signature: SAMPLE_SOLANA_SIG,
        network: "testnet",
        fetchFn: noEventFetch as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(SolanaNotCctpBurnError);
  });

  it("rejects malformed MessageSent account buffers", () => {
    expect(() =>
      extractCctpMessageFromMessageSentAccount(new Uint8Array(10)),
    ).toThrow(/too short/);
  });

  it("polls Iris attestation for a Solana base58 signature on domain 5", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          messages: [
            {
              message: "0xdeadbeef",
              attestation: "0xcafebabe",
              status: "complete",
              eventNonce:
                "0x0000000000000000000000000000000000000000000000000000000000000001",
              cctpVersion: 2,
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const att = await pollForAttestation({
      sourceDomain: SOLANA_CCTP_DOMAIN,
      transactionHash: SAMPLE_SOLANA_SIG,
      useSandbox: true,
      pollInterval: 10,
      pollTimeout: 1000,
    });

    expect(att.attestation).toBe("0xcafebabe");
    expect(att.message).toBe("0xdeadbeef");
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `/messages/5?transactionHash=${SAMPLE_SOLANA_SIG}`,
      ),
      expect.anything(),
    );

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          messages: [
            {
              message: "0xdeadbeef",
              attestation: "0xcafebabe",
              status: "complete",
              eventNonce:
                "0x0000000000000000000000000000000000000000000000000000000000000001",
              cctpVersion: 2,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const single = await getAttestation({
      sourceDomain: SOLANA_CCTP_DOMAIN,
      transactionHash: SAMPLE_SOLANA_SIG,
      useSandbox: true,
    });
    expect(single?.attestation).toBe("0xcafebabe");
  });
});
