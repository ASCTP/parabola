import { describe, expect, it } from "vitest";
import { ARC_DOMAIN, STELLAR_DOMAIN } from "../src/constants.js";
import {
  SOLANA_FAST_FINALITY_THRESHOLD,
  SOLANA_STANDARD_FINALITY_THRESHOLD,
  SolanaBurnError,
  anchorInstructionDiscriminator,
  classifySolanaBurnError,
  encodeSolanaDepositForBurnInstruction,
} from "../src/solana/deposit-for-burn.js";
import { decodeStellarForwardHook } from "../src/utils/encoding.js";

const ARC_RECIPIENT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const STELLAR_RECIPIENT =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

describe("encodeSolanaDepositForBurnInstruction", () => {
  it("encodes deposit_for_burn for an Arc destination with 6-decimal raw units", () => {
    const encoded = encodeSolanaDepositForBurnInstruction({
      destination: "arc",
      network: "testnet",
      amount: "25.5",
      recipient: ARC_RECIPIENT,
      maxFee: 10_000n,
      transferMode: "fast",
    });

    expect(encoded.method).toBe("deposit_for_burn");
    expect(encoded.destinationDomain).toBe(ARC_DOMAIN);
    expect(encoded.amountRaw).toBe(25_500_000n);
    expect(encoded.minFinalityThreshold).toBe(SOLANA_FAST_FINALITY_THRESHOLD);
    expect(encoded.data).toHaveLength(96);
    expect(encoded.data.subarray(0, 8)).toEqual(
      anchorInstructionDiscriminator("deposit_for_burn"),
    );

    const view = Buffer.from(encoded.data);
    expect(view.readBigUInt64LE(8)).toBe(25_500_000n);
    expect(view.readUInt32LE(16)).toBe(ARC_DOMAIN);
    expect(view.readBigUInt64LE(84)).toBe(10_000n);
    expect(view.readUInt32LE(92)).toBe(SOLANA_FAST_FINALITY_THRESHOLD);
  });

  it("encodes deposit_for_burn_with_hook for a Stellar destination with CctpForwarder hook payload", () => {
    const encoded = encodeSolanaDepositForBurnInstruction({
      destination: "stellar",
      network: "testnet",
      amount: "100",
      recipient: STELLAR_RECIPIENT,
      maxFee: 0n,
      transferMode: "standard",
    });

    expect(encoded.method).toBe("deposit_for_burn_with_hook");
    expect(encoded.destinationDomain).toBe(STELLAR_DOMAIN);
    expect(encoded.minFinalityThreshold).toBe(
      SOLANA_STANDARD_FINALITY_THRESHOLD,
    );
    expect(encoded.hookData.length).toBeGreaterThan(32);

    const hookHex = `0x${Buffer.from(encoded.hookData).toString("hex")}`;
    expect(decodeStellarForwardHook(hookHex)).toBe(STELLAR_RECIPIENT);

    const view = Buffer.from(encoded.data);
    expect(view.readUInt32LE(96)).toBe(encoded.hookData.length);
  });

  it("rejects non-positive amounts and fees greater than or equal to amount", () => {
    expect(() =>
      encodeSolanaDepositForBurnInstruction({
        destination: "arc",
        network: "testnet",
        amount: "0",
        recipient: ARC_RECIPIENT,
        maxFee: 0n,
      }),
    ).toThrow(/greater than zero/);

    expect(() =>
      encodeSolanaDepositForBurnInstruction({
        destination: "arc",
        network: "testnet",
        amount: "1",
        recipient: ARC_RECIPIENT,
        maxFee: 1_000_000n,
      }),
    ).toThrow(/maxFee/);
  });

  it("classifies insufficient balance, missing token account, expired blockhash, and program errors", () => {
    const bal = classifySolanaBurnError(
      new Error("Simulation failed: insufficient funds for instruction"),
    );
    expect(bal).toBeInstanceOf(SolanaBurnError);
    expect(bal.reason).toBe("insufficient_balance");

    const missing = classifySolanaBurnError(
      new Error("Transaction simulation failed: Account not found"),
    );
    expect(missing.reason).toBe("missing_token_account");

    const expired = classifySolanaBurnError(
      new Error(
        "TransactionExpiredBlockheightExceededError: Blockhash not found",
      ),
    );
    expect(expired.reason).toBe("expired_blockhash");

    const prog = classifySolanaBurnError(
      new Error("InstructionError: custom program error: 0x1771"),
    );
    expect(prog.reason).toBe("program_error");
    expect(prog.programCode).toBe(0x1771);
  });
});
