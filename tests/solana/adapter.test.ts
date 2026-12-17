import { describe, expect, it } from "vitest";
import { assertChainAdapterConforms } from "../../src/conformance/index.js";
import type { ChainAdapter } from "../../src/kernel/contracts.js";
import {
  SOLANA_DEVNET,
  SOLANA_DOMAIN,
  SOLANA_MAINNET,
  SolanaNotImplementedError,
  assertValidSolanaAddress,
  createSolanaSigner,
  decodeBase58,
  solanaChainAdapter,
  solanaConfig,
} from "../../src/solana/index.js";

const VALID_SOLANA_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("@asctp/parabola/solana", () => {
  it("exposes mainnet and devnet Solana CCTP V2 configuration", () => {
    expect(SOLANA_DOMAIN).toBe(5);
    expect(solanaConfig("mainnet")).toBe(SOLANA_MAINNET);
    expect(solanaConfig("testnet")).toBe(SOLANA_DEVNET);
    expect(SOLANA_MAINNET.usdcDecimals).toBe(6);
    expect(SOLANA_DEVNET.usdcDecimals).toBe(6);
    expect(() =>
      assertValidSolanaAddress(SOLANA_MAINNET.messageTransmitterV2),
    ).not.toThrow();
    expect(() =>
      assertValidSolanaAddress(SOLANA_MAINNET.tokenMessengerMinterV2),
    ).not.toThrow();
    expect(() => assertValidSolanaAddress(SOLANA_MAINNET.usdc)).not.toThrow();
    expect(() => assertValidSolanaAddress(SOLANA_DEVNET.usdc)).not.toThrow();
  });

  it("validates base58 Solana addresses", () => {
    expect(decodeBase58(VALID_SOLANA_ADDRESS).length).toBe(32);
    expect(() => assertValidSolanaAddress(VALID_SOLANA_ADDRESS)).not.toThrow();
    expect(() => assertValidSolanaAddress("")).toThrow(RangeError);
    expect(() => assertValidSolanaAddress("0x1234")).toThrow(RangeError);
    expect(() => assertValidSolanaAddress("1111")).toThrow(RangeError);
  });

  it("creates validated SolanaSigners from key pairs or external sign functions", () => {
    const fnSigner = createSolanaSigner({
      address: VALID_SOLANA_ADDRESS,
      signTransaction: async () => new Uint8Array(64),
    });
    expect(fnSigner.address).toBe(VALID_SOLANA_ADDRESS);

    const kpSigner = createSolanaSigner({
      address: VALID_SOLANA_ADDRESS,
      keyPair: { publicKey: {}, privateKey: {} },
    });
    expect(kpSigner.address).toBe(VALID_SOLANA_ADDRESS);

    expect(() =>
      createSolanaSigner({
        address: "not-a-solana-address!",
        signTransaction: async () => new Uint8Array(64),
      }),
    ).toThrow(RangeError);
  });

  it("passes the static conformance harness checks", () => {
    expect(() =>
      assertChainAdapterConforms(solanaChainAdapter as unknown as ChainAdapter),
    ).not.toThrow();
  });

  it("throws SolanaNotImplementedError for burn and mint and validates recipients", async () => {
    await expect(solanaChainAdapter.burn({} as never)).rejects.toBeInstanceOf(
      SolanaNotImplementedError,
    );

    await expect(solanaChainAdapter.mint({} as never)).rejects.toBeInstanceOf(
      SolanaNotImplementedError,
    );

    await expect(
      solanaChainAdapter.assertCanReceive({
        recipient: VALID_SOLANA_ADDRESS,
        network: "testnet",
      }),
    ).resolves.toBeUndefined();

    await expect(
      solanaChainAdapter.assertCanReceive({
        recipient: "invalid-address",
        network: "testnet",
      }),
    ).rejects.toThrow(RangeError);
  });
});
