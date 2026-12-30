import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SOLANA_EVENT_ACCOUNT_WINDOW_SECONDS,
  SOLANA_MAINNET,
  SOLANA_MESSAGE_TRANSMITTER_STATE,
  createReclaimEventAccountInstruction,
  decodeBase58,
  decodeSolanaEventAccount,
  solanaReclaimStatus,
} from "../../src/solana/index.js";
import fixture from "../fixtures/solana-event-account.json" with {
  type: "json",
};

// A real event account from devnet, with Circle's attestation for its burn.
const data = new Uint8Array(Buffer.from(fixture.data, "base64"));
const hex = (value: string) =>
  new Uint8Array(Buffer.from(value.replace(/^0x/, ""), "hex"));
const attestation = hex(fixture.attestation);
const destinationMessage = hex(fixture.destinationMessage);
const eligibleAt = fixture.createdAt + SOLANA_EVENT_ACCOUNT_WINDOW_SECONDS;

const discriminator = (name: string) =>
  new Uint8Array(createHash("sha256").update(name).digest().subarray(0, 8));

describe("decodeSolanaEventAccount", () => {
  it("reads a real devnet account", () => {
    const account = decodeSolanaEventAccount(data);
    expect(account.rentPayer).toEqual(decodeBase58(fixture.rentPayer));
    expect(account.createdAt).toBe(fixture.createdAt);
    // The attested message is the same one with a nonce and finality filled in.
    expect(account.message).toHaveLength(destinationMessage.length);
    expect(account.message.slice(0, 12)).toEqual(
      destinationMessage.slice(0, 12),
    );
    expect(data.slice(0, 8)).toEqual(discriminator("account:MessageSent"));
  });

  it("rejects other accounts and truncated data", () => {
    const other = data.slice();
    other[0] = 0;
    expect(() => decodeSolanaEventAccount(other)).toThrow(RangeError);
    expect(() => decodeSolanaEventAccount(data.slice(0, 20))).toThrow(
      RangeError,
    );
    expect(() => decodeSolanaEventAccount(data.slice(0, -1))).toThrow(
      "Truncated",
    );
  });
});

describe("solanaReclaimStatus", () => {
  it("is eligible from the moment the window ends", () => {
    expect(
      solanaReclaimStatus({ data, minted: true, now: eligibleAt }),
    ).toEqual({ status: "eligible" });
  });

  it("is early until then, and says when it will be eligible", () => {
    expect(
      solanaReclaimStatus({ data, minted: true, now: eligibleAt - 1 }),
    ).toEqual({ status: "early", eligibleAt });
  });

  it("skips closed accounts and transfers that are not minted", () => {
    expect(solanaReclaimStatus({ data: null, minted: true })).toEqual({
      status: "closed",
    });
    expect(
      solanaReclaimStatus({ data, minted: false, now: eligibleAt }),
    ).toEqual({ status: "not_minted" });
  });
});

describe("createReclaimEventAccountInstruction", () => {
  const options = {
    payee: fixture.rentPayer,
    eventAccount: fixture.eventAccount,
    attestation,
    destinationMessage,
  };

  it("matches Circle's accounts and argument layout", () => {
    const instruction = createReclaimEventAccountInstruction(options);
    expect(instruction.programId).toBe(SOLANA_MAINNET.messageTransmitterV2);
    expect(instruction.accounts).toEqual([
      { address: fixture.rentPayer, signer: true, writable: true },
      {
        address: SOLANA_MESSAGE_TRANSMITTER_STATE,
        signer: false,
        writable: true,
      },
      { address: fixture.eventAccount, signer: false, writable: true },
    ]);

    const bytes = Buffer.from(instruction.data);
    const messageAt = 12 + attestation.length;
    expect(new Uint8Array(bytes.subarray(0, 8))).toEqual(
      discriminator("global:reclaim_event_account"),
    );
    expect(bytes.readUInt32LE(8)).toBe(attestation.length);
    expect(new Uint8Array(bytes.subarray(12, messageAt))).toEqual(attestation);
    expect(bytes.readUInt32LE(messageAt)).toBe(destinationMessage.length);
    expect(new Uint8Array(bytes.subarray(messageAt + 4))).toEqual(
      destinationMessage,
    );
  });

  it("rejects invalid addresses", () => {
    expect(() =>
      createReclaimEventAccountInstruction({ ...options, payee: "0x1" }),
    ).toThrow(RangeError);
  });
});
