import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { ArcSigner, StellarSigner } from "../src/types.js";
import {
  DestinationCallerMismatchError,
  ZERO_DESTINATION_CALLER,
  assertDestinationCallerMatches,
  encodeDestinationCaller,
} from "../src/utils/destination-caller.js";

const ARC_CALLER_A = "0x1111111111111111111111111111111111111111";
const ARC_CALLER_B = "0x2222222222222222222222222222222222222222";
const STELLAR_CALLER_A =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const STELLAR_CALLER_B = Keypair.random().publicKey();

function makeArcSigner(address: string): ArcSigner {
  return {
    walletClient: { account: { address } } as never,
  };
}

function makeStellarSigner(publicKey: string): StellarSigner {
  return {
    publicKey,
    signTransaction: async (xdr) => xdr,
  };
}

describe("destinationCaller encoding and mint verification", () => {
  it("encodes Arc, Stellar, and absent destinationCallers", () => {
    expect(encodeDestinationCaller("arc")).toBe(ZERO_DESTINATION_CALLER);
    expect(encodeDestinationCaller("stellar", "")).toBe(
      ZERO_DESTINATION_CALLER,
    );

    const arcEncoded = encodeDestinationCaller("arc", ARC_CALLER_A);
    expect(arcEncoded).toBe(
      "0x0000000000000000000000001111111111111111111111111111111111111111",
    );

    const stellarEncoded = encodeDestinationCaller("stellar", STELLAR_CALLER_A);
    expect(stellarEncoded).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("allows any signer when destinationCaller is unrestricted (zero)", () => {
    expect(() =>
      assertDestinationCallerMatches(
        "arc",
        ZERO_DESTINATION_CALLER,
        makeArcSigner(ARC_CALLER_A),
      ),
    ).not.toThrow();
    expect(() =>
      assertDestinationCallerMatches(
        "stellar",
        ZERO_DESTINATION_CALLER,
        makeStellarSigner(STELLAR_CALLER_A),
      ),
    ).not.toThrow();
  });

  it("accepts matching signers and rejects mismatching signers with DestinationCallerMismatchError", () => {
    const arcExpected = encodeDestinationCaller("arc", ARC_CALLER_A);
    expect(() =>
      assertDestinationCallerMatches(
        "arc",
        arcExpected,
        makeArcSigner(ARC_CALLER_A),
      ),
    ).not.toThrow();
    expect(() =>
      assertDestinationCallerMatches(
        "arc",
        arcExpected,
        makeArcSigner(ARC_CALLER_B),
      ),
    ).toThrow(DestinationCallerMismatchError);

    const stellarExpected = encodeDestinationCaller(
      "stellar",
      STELLAR_CALLER_A,
    );
    expect(() =>
      assertDestinationCallerMatches(
        "stellar",
        stellarExpected,
        makeStellarSigner(STELLAR_CALLER_A),
      ),
    ).not.toThrow();
    expect(() =>
      assertDestinationCallerMatches(
        "stellar",
        stellarExpected,
        makeStellarSigner(STELLAR_CALLER_B),
      ),
    ).toThrow(DestinationCallerMismatchError);
  });
});
