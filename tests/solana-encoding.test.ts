import { describe, expect, it, vi } from "vitest";
import {
  InvalidSolanaAddressError,
  SOLANA_TOKEN_PROGRAM_ID,
  SOLANA_USDC_MINT,
  bytes32ToSolanaAddress,
  checkSolanaRecipientReady,
  deriveAssociatedTokenAddress,
  encodeBase58,
  findProgramAddressSync,
  isOnEd25519Curve,
  solanaAddressToBytes,
  solanaAddressToBytes32,
  solanaRecipientToCctpBytes32,
} from "../src/utils/solana-encoding.js";

describe("solana-encoding", () => {
  it("round-trips Base58 <-> bytes32 for all-zero, leading-zero, and standard keys", () => {
    const allZeroHex = `0x${"00".repeat(32)}` as const;
    const allZeroB58 = bytes32ToSolanaAddress(allZeroHex);
    expect(allZeroB58).toBe("1".repeat(32));
    expect(solanaAddressToBytes32(allZeroB58)).toBe(allZeroHex);

    const leadingZeroHex = `0x000001${"ab".repeat(29)}` as const;
    const leadingZeroB58 = bytes32ToSolanaAddress(leadingZeroHex);
    expect(leadingZeroB58.startsWith("11")).toBe(true);
    expect(solanaAddressToBytes32(leadingZeroB58)).toBe(leadingZeroHex);

    const usdcMint = SOLANA_USDC_MINT.mainnet;
    expect(bytes32ToSolanaAddress(solanaAddressToBytes32(usdcMint))).toBe(
      usdcMint,
    );
  });

  it("derives the canonical SPL Associated Token Account for a known Solana wallet and USDC mint", () => {
    // Known mainnet System Program owner + mainnet USDC mint deterministic ATA vector
    const owner = "11111111111111111111111111111111";
    const ata = deriveAssociatedTokenAddress(owner, SOLANA_USDC_MINT.mainnet);
    expect(isOnEd25519Curve(solanaAddressToBytes(ata))).toBe(false);
    expect(solanaAddressToBytes(ata)).toHaveLength(32);

    const cctp = solanaRecipientToCctpBytes32(owner, "mainnet");
    expect(cctp.tokenAccount).toBe(ata);
    expect(bytes32ToSolanaAddress(cctp.mintRecipient)).toBe(ata);
  });

  it("rejects invalid Base58, wrong byte lengths, and off-curve owners with InvalidSolanaAddressError", () => {
    expect(() => solanaAddressToBytes("")).toThrow(InvalidSolanaAddressError);
    expect(() => solanaAddressToBytes("0OIl")).toThrow(
      InvalidSolanaAddressError,
    );
    expect(() =>
      solanaAddressToBytes(encodeBase58(new Uint8Array(16))),
    ).toThrow(InvalidSolanaAddressError);

    const [pda] = findProgramAddressSync(
      [Buffer.from("test-seed")],
      SOLANA_TOKEN_PROGRAM_ID,
    );
    expect(isOnEd25519Curve(solanaAddressToBytes(pda))).toBe(false);
    expect(() =>
      deriveAssociatedTokenAddress(pda, SOLANA_USDC_MINT.mainnet),
    ).toThrow(InvalidSolanaAddressError);
  });

  it("reports recipient readiness from mocked Solana RPC responses", async () => {
    const owner = "11111111111111111111111111111111";
    const expectedAta = deriveAssociatedTokenAddress(
      owner,
      SOLANA_USDC_MINT.mainnet,
    );

    const readyFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: { owner: SOLANA_TOKEN_PROGRAM_ID, data: ["", "base64"] },
          },
        }),
        { status: 200 },
      ),
    );
    const ready = await checkSolanaRecipientReady(
      owner,
      "mainnet",
      "https://rpc.example",
      readyFetch,
    );
    expect(ready).toEqual({
      exists: true,
      hasTokenAccount: true,
      tokenAccount: expectedAta,
      ready: true,
    });

    const missingFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { value: null },
        }),
        { status: 200 },
      ),
    );
    const missing = await checkSolanaRecipientReady(
      owner,
      "mainnet",
      "https://rpc.example",
      missingFetch,
    );
    expect(missing).toEqual({
      exists: false,
      hasTokenAccount: false,
      tokenAccount: expectedAta,
      ready: false,
    });
  });
});
