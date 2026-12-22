import type { ChainId, Signer } from "../types.js";
import { evmAddressToBytes32, stellarAddressToBytes32 } from "./encoding.js";

/** Unbounded CCTP destinationCaller (all-zero bytes32): any submitter may relay the mint. */
export const ZERO_DESTINATION_CALLER: `0x${string}` =
  `0x${"00".repeat(32)}` as `0x${string}`;

/**
 * Thrown before submitting a destination mint when the CCTP message restricts
 * `destinationCaller` to a specific address that does not match the provided signer.
 */
export class DestinationCallerMismatchError extends Error {
  readonly chain: ChainId;
  readonly expected: `0x${string}`;
  readonly actual: `0x${string}`;

  constructor(chain: ChainId, expected: `0x${string}`, actual: `0x${string}`) {
    super(
      `Destination signer (${actual}) does not match restricted ${chain} destinationCaller (${expected})`,
    );
    this.name = "DestinationCallerMismatchError";
    this.chain = chain;
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Encode an optional destination caller address for `chain` into a 32-byte CCTP
 * `destinationCaller` value. Returns `ZERO_DESTINATION_CALLER` when omitted.
 */
export function encodeDestinationCaller(
  chain: ChainId,
  caller?: string,
): `0x${string}` {
  if (caller === undefined || caller.trim() === "") {
    return ZERO_DESTINATION_CALLER;
  }
  return chain === "arc"
    ? evmAddressToBytes32(caller)
    : stellarAddressToBytes32(caller);
}

function signerAddressFor(chain: ChainId, signer: Signer): string {
  if (chain === "arc") {
    if (!("walletClient" in signer)) {
      throw new Error("Arc mint requires an ArcSigner");
    }
    const account = signer.walletClient.account;
    if (!account) {
      throw new Error("ArcSigner walletClient must have an account attached");
    }
    return typeof account === "string" ? account : account.address;
  }
  if (!("publicKey" in signer)) {
    throw new Error("Stellar mint requires a StellarSigner");
  }
  return signer.publicKey;
}

/**
 * Verify that `signer` is authorized to submit a mint for `expectedBytes32`.
 * No-op when `expectedBytes32` is `ZERO_DESTINATION_CALLER` (unrestricted).
 * Throws `DestinationCallerMismatchError` when restricted to a different caller.
 */
export function assertDestinationCallerMatches(
  chain: ChainId,
  expectedBytes32: `0x${string}`,
  signer: Signer,
): void {
  const normalizedExpected = expectedBytes32.toLowerCase() as `0x${string}`;
  if (normalizedExpected === ZERO_DESTINATION_CALLER) {
    return;
  }
  const actualAddress = signerAddressFor(chain, signer);
  const actualBytes32 = encodeDestinationCaller(
    chain,
    actualAddress,
  ).toLowerCase() as `0x${string}`;

  if (actualBytes32 !== normalizedExpected) {
    throw new DestinationCallerMismatchError(
      chain,
      normalizedExpected,
      actualBytes32,
    );
  }
}
