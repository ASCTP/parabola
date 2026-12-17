import {
  Address,
  Keypair,
  StrKey,
  nativeToScVal,
  scValToNative,
  type rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { CctpMessageDecodeError } from "../../src/errors.js";
import { decodeBurn } from "../../src/indexer/stellar-burns.js";
import { decodeMint } from "../../src/indexer/stellar-mints.js";
import {
  decodeStellarForwardHook,
  encodeStellarForwardHook,
} from "../../src/utils/encoding.js";
import {
  type CctpBurnBody,
  type CctpBurnMessage,
  decodeCctpBurnBody,
  decodeCctpMessage,
} from "../../src/utils/message.js";
import { buildBurnMessage } from "../helpers/cctp-message.js";
import { FUZZ_TEST_TIMEOUT_MS, fuzz, mutate, rng } from "./runner.js";

// A burn message Circle's Iris sandbox returned on testnet, with a forward hook (also pinned in
// tests/message.test.ts).
const LIVE_TESTNET_BURN_MESSAGE =
  "000000010000001a0000001b57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44" +
  "0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa" +
  "da6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "000007d0000007d0" +
  "00000001" +
  "0000000000000000000000003600000000000000000000000000000000000000" +
  "3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e" +
  "00000000000000000000000000000000000000000000000000000000000f4240" +
  "00000000000000000000000019400f3b62f91c0f08eb8708e6d0228f7b53f0e6" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000038" +
  "47435933504c475a515a57564b51454c573747434851564c565a47524d4749355234484f445836515a4d3745544a5350484246564a505932";

const ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));

const fromHex = (hex: string) =>
  Uint8Array.from(Buffer.from(hex.replace(/^0x/, ""), "hex"));
const toHex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString("hex")}`;

const MESSAGES = [
  fromHex(LIVE_TESTNET_BURN_MESSAGE),
  fromHex(buildBurnMessage()),
  fromHex(buildBurnMessage({ forwardRecipient: ACCOUNT })),
  fromHex(buildBurnMessage({ forwardRecipient: CONTRACT })),
];
const BODIES = MESSAGES.map((m) => m.slice(148));
const HOOKS = [
  fromHex(encodeStellarForwardHook(ACCOUNT)),
  fromHex(encodeStellarForwardHook(CONTRACT)),
  fromHex(LIVE_TESTNET_BURN_MESSAGE).slice(376),
];

function word(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(64, "0"), "hex");
}
function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}
function bytes32(hex: string): Buffer {
  const raw = Buffer.from(hex.slice(2), "hex");
  if (raw.length !== 32) throw new Error(`not 32 bytes: ${hex}`);
  return raw;
}

/** The burn body back to bytes, from the decoded fields alone. */
function encodeBody(b: CctpBurnBody | CctpBurnMessage): Buffer {
  return Buffer.concat([
    u32(b.burnBodyVersion),
    bytes32(b.burnToken),
    bytes32(b.mintRecipient),
    word(b.amountRaw),
    bytes32(b.messageSender),
    word(b.maxFeeRaw),
    word(b.feeExecutedRaw),
    word(b.expirationBlockRaw),
    b.hookData ? Buffer.from(b.hookData.slice(2), "hex") : Buffer.alloc(0),
  ]);
}

function encodeMessage(m: CctpBurnMessage): Buffer {
  return Buffer.concat([
    u32(m.version),
    u32(m.sourceDomain),
    u32(m.destinationDomain),
    bytes32(m.nonce),
    bytes32(m.sender),
    bytes32(m.recipient),
    bytes32(m.destinationCaller),
    u32(m.minFinalityThreshold),
    u32(m.finalityThresholdExecuted),
    encodeBody(m),
  ]);
}

/** A decode either returns a value or throws the library's typed error, nothing else. */
function decodesOrRefuses<T>(decode: () => T): T | undefined {
  try {
    return decode();
  } catch (err) {
    if (err instanceof CctpMessageDecodeError) return undefined;
    throw err;
  }
}

/** The same input as text that is not valid hex: odd length, or a character outside hex. */
function brokenHex(bytes: Uint8Array, next: () => number): string {
  const hex = Buffer.from(bytes).toString("hex");
  return next() < 0.5 ? `0x${hex}0` : `0x${hex.slice(0, -2)}zz`;
}

describe("fuzzing the CCTP message decoders", {
  timeout: FUZZ_TEST_TIMEOUT_MS,
}, () => {
  it("decodeCctpMessage re-encodes to the same bytes or throws CctpMessageDecodeError", () => {
    const next = rng(1);
    const report = fuzz("decodeCctpMessage", MESSAGES, (bytes) => {
      const decoded = decodesOrRefuses(() => decodeCctpMessage(toHex(bytes)));
      if (decoded) {
        expect(toHex(encodeMessage(decoded))).toBe(toHex(bytes));
        expect(decoded.forwardRecipient).toBe(
          decoded.hookData
            ? (decodeStellarForwardHook(decoded.hookData) ?? null)
            : null,
        );
      } else {
        expect(bytes.length).toBeLessThan(376);
      }
      expect(() => decodeCctpMessage(brokenHex(bytes, next))).toThrow(
        CctpMessageDecodeError,
      );
    });
    expect(report.cases).toBeGreaterThan(MESSAGES.length);
  });

  it("decodeCctpBurnBody re-encodes to the same bytes or throws CctpMessageDecodeError", () => {
    const next = rng(2);
    fuzz("decodeCctpBurnBody", BODIES, (bytes) => {
      const decoded = decodesOrRefuses(() => decodeCctpBurnBody(toHex(bytes)));
      if (decoded) {
        expect(toHex(encodeBody(decoded))).toBe(toHex(bytes));
      } else {
        expect(bytes.length).toBeLessThan(228);
      }
      expect(() => decodeCctpBurnBody(brokenHex(bytes, next))).toThrow(
        CctpMessageDecodeError,
      );
    });
  });
});

describe("fuzzing the Stellar forward hook decoder", {
  timeout: FUZZ_TEST_TIMEOUT_MS,
}, () => {
  it("returns undefined or a strkey that re-encodes to the bytes it read, and never throws", () => {
    const next = rng(3);
    fuzz("decodeStellarForwardHook", HOOKS, (bytes) => {
      const recipient = decodeStellarForwardHook(toHex(bytes));
      if (recipient !== undefined) {
        expect(
          StrKey.isValidEd25519PublicKey(recipient) ||
            StrKey.isValidContract(recipient),
        ).toBe(true);
        // The decoder reads the version, the length and the strkey (bytes 24 onwards) and
        // ignores anything after the strkey; re-encoding reproduces exactly those bytes.
        const reencoded = fromHex(encodeStellarForwardHook(recipient));
        expect(toHex(reencoded.slice(24))).toBe(
          toHex(bytes.slice(24, reencoded.length)),
        );
      }
      expect(decodeStellarForwardHook(brokenHex(bytes, next))).toBeUndefined();
    });
  });
});

/** An RPC event with the given topics and value, as the indexers receive it. */
function event(topic: xdr.ScVal[], value: xdr.ScVal): rpc.Api.EventResponse {
  return {
    id: "event-1",
    type: "contract",
    ledger: 11,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "ab".repeat(32),
    topic,
    value,
  } as unknown as rpc.Api.EventResponse;
}

const BURN_TOPICS = [
  nativeToScVal("deposit_for_burn", { type: "symbol" }),
  Address.fromString(CONTRACT).toScVal(),
  Address.fromString(ACCOUNT).toScVal(),
  nativeToScVal(2000, { type: "u32" }),
];
const BURN_VALUE = xdr.ScVal.scvVec([
  nativeToScVal(1_000_000n, { type: "i128" }),
  nativeToScVal(Buffer.alloc(32, 1), { type: "bytes" }),
  nativeToScVal(26, { type: "u32" }),
  nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
  nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
  nativeToScVal(0n, { type: "i128" }),
  nativeToScVal(
    Buffer.from(encodeStellarForwardHook(ACCOUNT).slice(2), "hex"),
    {
      type: "bytes",
    },
  ),
]);
const MINT_TOPICS = [nativeToScVal("mint_and_forward", { type: "symbol" })];
const MINT_VALUE = xdr.ScVal.scvVec([
  Address.fromString(ACCOUNT).toScVal(),
  Address.fromString(CONTRACT).toScVal(),
  nativeToScVal(1_000_000n, { type: "i128" }),
]);

/** Event values as XDR, plus other shapes an event value can take, as the mutation corpus. */
const VALUE_CORPUS = [
  BURN_VALUE,
  MINT_VALUE,
  xdr.ScVal.scvVec([]),
  nativeToScVal("deposit_for_burn", { type: "symbol" }),
  nativeToScVal(new Map([["amount", 5n]])),
].map((value) => Uint8Array.from(value.toXDR()));

/** Mutated XDR that the Stellar SDK still parses; what it refuses never reaches a decoder. */
function parseValue(bytes: Uint8Array): xdr.ScVal | undefined {
  try {
    return xdr.ScVal.fromXDR(Buffer.from(bytes));
  } catch {
    return undefined;
  }
}

describe("fuzzing the Stellar event decoders", {
  timeout: FUZZ_TEST_TIMEOUT_MS,
}, () => {
  it("decodeBurn returns a burn whose fields match the event, or undefined, and never throws", () => {
    const next = rng(4);
    fuzz("decodeBurn", VALUE_CORPUS, (bytes) => {
      const value = parseValue(bytes);
      if (!value) return;
      // Sometimes swap a topic for a mutated value too.
      const topics = [...BURN_TOPICS];
      if (next() < 0.3) {
        const other = parseValue(mutate(next, VALUE_CORPUS).bytes);
        if (other) topics[1 + Math.floor(next() * 2)] = other;
      }
      const burn = decodeBurn(event(topics, value));
      if (burn) {
        const data = scValToNative(value) as unknown[];
        expect(burn.amount).toBe(data[0]);
        expect(burn.destinationDomain).toBe(data[2]);
        expect(burn.mintRecipient).toBe(toHex(data[1] as Uint8Array));
        expect(burn.hookData).toBe(toHex(data[6] as Uint8Array));
        expect(typeof burn.burnToken).toBe("string");
        expect(typeof burn.depositor).toBe("string");
      }
    });
  });

  it("decodeMint returns a mint whose fields match the event, or undefined, and never throws", () => {
    fuzz("decodeMint", VALUE_CORPUS, (bytes) => {
      const value = parseValue(bytes);
      if (!value) return;
      const mint = decodeMint(event(MINT_TOPICS, value));
      if (mint) {
        const [recipient, token, amount] = scValToNative(value) as unknown[];
        expect(mint).toMatchObject({
          forwardRecipient: recipient,
          token,
          amount,
        });
      }
    });
  });
});

describe("the fuzz runner", () => {
  it("is deterministic for a seed and reports it", () => {
    const seen = (seed: number) => {
      const inputs: string[] = [];
      const report = fuzz(
        "record",
        HOOKS,
        (bytes) => void inputs.push(toHex(bytes)),
        {
          seed,
          maxCases: 50,
          budgetMs: 10_000,
        },
      );
      return { report, inputs };
    };
    const a = seen(42);
    const b = seen(42);
    expect(a.report).toEqual({ seed: 42, cases: 50 });
    expect(a.inputs).toEqual(b.inputs);
    expect(seen(43).inputs).not.toEqual(a.inputs);
  });

  it("names the seed, the case and the input when a check fails", () => {
    expect(() =>
      fuzz(
        "always-fails",
        HOOKS,
        () => {
          throw new Error("boom");
        },
        { seed: 7, artifactDir: null },
      ),
    ).toThrow(
      /always-fails: case 1 \(corpus\) failed with seed 7: Error: boom\ninput: 0x/,
    );
  });
});
