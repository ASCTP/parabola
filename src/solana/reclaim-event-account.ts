// Instruction and account layouts from Circle's MessageTransmitterV2 program:
// https://github.com/circlefin/solana-cctp-contracts/tree/master/programs/v2/message-transmitter-v2/src

import { SOLANA_MAINNET, assertValidSolanaAddress } from "./index.js";

/** How long Circle keeps an event account locked after the burn: five days. */
export const SOLANA_EVENT_ACCOUNT_WINDOW_SECONDS = 432_000;

/** The program's `message_transmitter` state account, the same on mainnet and devnet. */
export const SOLANA_MESSAGE_TRANSMITTER_STATE =
  "W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU";

// The first eight bytes of sha256("account:MessageSent") and
// sha256("global:reclaim_event_account").
const MESSAGE_SENT = [131, 100, 133, 56, 166, 225, 151, 60];
const RECLAIM_EVENT_ACCOUNT = [94, 198, 180, 159, 131, 236, 15, 174];

// discriminator (8), rent payer (32), created at (8), message length (4), message
const CREATED_AT_OFFSET = 40;
const MESSAGE_OFFSET = 52;

export interface SolanaEventAccount {
  /** Public key that paid the rent, and the only one that can reclaim it. */
  rentPayer: Uint8Array;
  /** Unix seconds. */
  createdAt: number;
  /** The CCTP message as burned, before Circle fills in its nonce. */
  message: Uint8Array;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Decode the data of a `MessageSent` event account. */
export function decodeSolanaEventAccount(data: Uint8Array): SolanaEventAccount {
  if (
    data.length < MESSAGE_OFFSET ||
    !MESSAGE_SENT.every((byte, i) => data[i] === byte)
  ) {
    throw new RangeError("Not a CCTP V2 MessageSent event account");
  }
  const fields = view(data);
  const end = MESSAGE_OFFSET + fields.getUint32(CREATED_AT_OFFSET + 8, true);
  if (data.length < end) {
    throw new RangeError("Truncated CCTP V2 MessageSent event account");
  }
  return {
    rentPayer: data.slice(8, CREATED_AT_OFFSET),
    createdAt: Number(fields.getBigInt64(CREATED_AT_OFFSET, true)),
    message: data.slice(MESSAGE_OFFSET, end),
  };
}

export type SolanaReclaimStatus =
  | { status: "eligible" }
  /** `eligibleAt` is in Unix seconds. */
  | { status: "early"; eligibleAt: number }
  | { status: "closed" }
  | { status: "not_minted" };

/** Decide whether the rent of an event account can be reclaimed yet. */
export function solanaReclaimStatus(options: {
  /** The account's data, or `null` when the account does not exist. */
  data: Uint8Array | null;
  /** Whether the transfer has been minted on its destination chain. */
  minted: boolean;
  /** Unix seconds. Defaults to the current time. */
  now?: number;
}): SolanaReclaimStatus {
  if (options.data === null) {
    return { status: "closed" };
  }
  if (!options.minted) {
    return { status: "not_minted" };
  }
  const eligibleAt =
    decodeSolanaEventAccount(options.data).createdAt +
    SOLANA_EVENT_ACCOUNT_WINDOW_SECONDS;
  return (options.now ?? Date.now() / 1000) >= eligibleAt
    ? { status: "eligible" }
    : { status: "early", eligibleAt };
}

export interface SolanaInstruction {
  programId: string;
  accounts: { address: string; signer: boolean; writable: boolean }[];
  data: Uint8Array;
}

/**
 * Build Circle's `reclaim_event_account` instruction, which closes an event account and
 * returns its rent to `payee`.
 */
export function createReclaimEventAccountInstruction(options: {
  /** The account that paid the rent. It must sign. */
  payee: string;
  eventAccount: string;
  /** From Circle's attestation service, for the burn that created the account. */
  attestation: Uint8Array;
  /** The attested message from the same response, with its nonce filled in. */
  destinationMessage: Uint8Array;
}): SolanaInstruction {
  const { payee, eventAccount, attestation, destinationMessage } = options;
  assertValidSolanaAddress(payee);
  assertValidSolanaAddress(eventAccount);

  const data = new Uint8Array(
    16 + attestation.length + destinationMessage.length,
  );
  data.set(RECLAIM_EVENT_ACCOUNT);
  view(data).setUint32(8, attestation.length, true);
  data.set(attestation, 12);
  const next = 12 + attestation.length;
  view(data).setUint32(next, destinationMessage.length, true);
  data.set(destinationMessage, next + 4);

  return {
    programId: SOLANA_MAINNET.messageTransmitterV2,
    accounts: [
      { address: payee, signer: true, writable: true },
      {
        address: SOLANA_MESSAGE_TRANSMITTER_STATE,
        signer: false,
        writable: true,
      },
      { address: eventAccount, signer: false, writable: true },
    ],
    data,
  };
}
