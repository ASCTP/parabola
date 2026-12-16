import { createHash } from "node:crypto";
import {
  ARC_DOMAIN,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_POLL_TIMEOUT_MS,
  FINALITY_THRESHOLD_FAST,
  FINALITY_THRESHOLD_STANDARD,
  STELLAR_DOMAIN,
  arcConfig,
  stellarConfig,
} from "../constants.js";
import { AttestationNotReadyError, SubmissionTimeoutError } from "../errors.js";
import type {
  AttestationAdapter,
  AttestationPollRequest,
  AttestationReadRequest,
  AttestationRecord,
  BurnReceipt,
  BurnRequest,
  ChainAdapter,
  FeeAdapter,
  FeeRequest,
  MintReceipt,
  MintRequest,
  RecipientCheckRequest,
  SettlementDependencies,
} from "../kernel/contracts.js";
import type { ChainId, Network, Signer } from "../types.js";
import { decimalsForChain } from "../utils/amount.js";
import {
  convertPrecision,
  encodeStellarForwardHook,
  evmAddressToBytes32,
  stellarAddressToBytes32,
} from "../utils/encoding.js";
import { decodeCctpMessage } from "../utils/message.js";

export type SimulatedOperation =
  | "burn"
  | "mint"
  | "assertCanReceive"
  | "readAttestation"
  | "pollAttestation"
  | "fee";

export interface VirtualClock {
  now(): number;
  advance(ms: number): number;
  set(timestampMs: number): number;
}

export interface SimulatedBurnEntry {
  transactionHash: string;
  from: ChainId;
  to: ChainId;
  network: Network;
  sender: string;
  recipient: string;
  amountRaw: bigint;
  feeExecutedRaw: bigint;
  nonce: `0x${string}`;
  message: `0x${string}`;
  attestation: `0x${string}`;
  burnedAtMs: number;
  readyAtMs: number;
  droppedAttestation: boolean;
}

export interface SimulatedMintEntry {
  transactionHash: string;
  from: ChainId;
  to: ChainId;
  network: Network;
  recipient: string;
  amountMintedRaw: bigint;
  nonce: `0x${string}`;
  mintedAtMs: number;
}

export interface SimulatedLedgerView {
  balance(chain: ChainId, address: string): bigint;
  fund(chain: ChainId, address: string, amountRaw: bigint): void;
  setRecipientReady(chain: ChainId, address: string, ready: boolean): void;
  burns(): SimulatedBurnEntry[];
  mints(): SimulatedMintEntry[];
}

export interface SimulatedFaultController {
  failNextRpc(operation: SimulatedOperation, error?: Error): void;
  dropNextAttestation(): void;
  revertNextMint(reason?: string): void;
  loseNextResponse(operation: "burn" | "mint"): void;
  clear(): void;
}

export interface SimulatedNetworkOptions {
  initialTimeMs?: number;
  fastTransferFeeBps?: number;
  fastAttestationDelayMs?: number;
  standardAttestationDelayMs?: number;
  autoAdvanceClockOnPoll?: boolean;
  initialBalances?: Partial<Record<ChainId, Record<string, bigint>>>;
}

export interface SimulatedNetwork {
  readonly chains: Record<ChainId, ChainAdapter>;
  readonly attestations: AttestationAdapter;
  readonly fees: FeeAdapter;
  readonly dependencies: SettlementDependencies;
  readonly clock: VirtualClock;
  readonly ledger: SimulatedLedgerView;
  readonly faults: SimulatedFaultController;
}

function normalizeAddress(chain: ChainId, address: string): string {
  return chain === "arc" ? address.toLowerCase() : address;
}

function signerAddress(chain: ChainId, signer: Signer): string {
  if (chain === "arc") {
    if ("walletClient" in signer) {
      const addr = signer.walletClient.account?.address;
      if (addr) {
        return addr;
      }
    }
    throw new Error("Simulated Arc adapter requires an ArcSigner with account");
  }
  if ("publicKey" in signer && signer.publicKey) {
    return signer.publicKey;
  }
  throw new Error("Simulated Stellar adapter requires a StellarSigner");
}

function sha256Hex(input: string): `0x${string}` {
  return `0x${createHash("sha256").update(input).digest("hex")}`;
}

function writeBigUint256BE(buf: Buffer, offset: number, value: bigint): void {
  const hex = value.toString(16).padStart(64, "0");
  Buffer.from(hex, "hex").copy(buf, offset);
}

function writeBytes32Hex(
  buf: Buffer,
  offset: number,
  hex32: `0x${string}`,
): void {
  Buffer.from(hex32.slice(2), "hex").copy(buf, offset);
}

function domainFor(chain: ChainId): number {
  return chain === "arc" ? ARC_DOMAIN : STELLAR_DOMAIN;
}

function encodeSimulatedBurnMessage(params: {
  from: ChainId;
  to: ChainId;
  network: Network;
  nonceIndex: bigint;
  senderAddress: string;
  recipientAddress: string;
  amountRaw: bigint;
  maxFeeRaw: bigint;
  feeExecutedRaw: bigint;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
}): {
  nonce: `0x${string}`;
  message: `0x${string}`;
  attestation: `0x${string}`;
} {
  const hookHex =
    params.to === "stellar"
      ? encodeStellarForwardHook(params.recipientAddress)
      : null;
  const hookBuf = hookHex
    ? Buffer.from(hookHex.slice(2), "hex")
    : Buffer.alloc(0);
  const raw = Buffer.alloc(376 + hookBuf.length);

  const nonceBuf = Buffer.alloc(32);
  writeBigUint256BE(nonceBuf, 0, params.nonceIndex);
  const nonce = `0x${nonceBuf.toString("hex")}` as `0x${string}`;

  const senderBytes32 =
    params.from === "arc"
      ? evmAddressToBytes32(arcConfig(params.network).tokenMessengerV2)
      : stellarAddressToBytes32(
          stellarConfig(params.network).tokenMessengerMinter,
        );
  const destinationContractBytes32 =
    params.to === "arc"
      ? evmAddressToBytes32(arcConfig(params.network).tokenMessengerV2)
      : stellarAddressToBytes32(stellarConfig(params.network).cctpForwarder);
  const burnTokenBytes32 =
    params.from === "arc"
      ? evmAddressToBytes32(arcConfig(params.network).usdc)
      : stellarAddressToBytes32(stellarConfig(params.network).usdc);
  const mintRecipientBytes32 =
    params.to === "arc"
      ? evmAddressToBytes32(params.recipientAddress)
      : destinationContractBytes32;
  const messageSenderBytes32 =
    params.from === "arc"
      ? evmAddressToBytes32(params.senderAddress)
      : stellarAddressToBytes32(params.senderAddress);

  raw.writeUInt32BE(1, 0);
  raw.writeUInt32BE(domainFor(params.from), 4);
  raw.writeUInt32BE(domainFor(params.to), 8);
  nonceBuf.copy(raw, 12);
  writeBytes32Hex(raw, 44, senderBytes32);
  writeBytes32Hex(raw, 76, destinationContractBytes32);
  raw.writeUInt32BE(params.minFinalityThreshold, 140);
  raw.writeUInt32BE(params.finalityThresholdExecuted, 144);

  raw.writeUInt32BE(1, 148);
  writeBytes32Hex(raw, 152, burnTokenBytes32);
  writeBytes32Hex(raw, 184, mintRecipientBytes32);
  writeBigUint256BE(raw, 216, params.amountRaw);
  writeBytes32Hex(raw, 248, messageSenderBytes32);
  writeBigUint256BE(raw, 280, params.maxFeeRaw);
  writeBigUint256BE(raw, 312, params.feeExecutedRaw);
  writeBigUint256BE(raw, 344, 0n);
  if (hookBuf.length > 0) {
    hookBuf.copy(raw, 376);
  }

  const message = `0x${raw.toString("hex")}` as `0x${string}`;
  const attestation = sha256Hex(`attest:${message}`);
  return { nonce, message, attestation };
}

export function createSimulatedNetwork(
  options: SimulatedNetworkOptions = {},
): SimulatedNetwork {
  let currentTimeMs = options.initialTimeMs ?? 1_700_000_000_000;
  const fastFeeBps = options.fastTransferFeeBps ?? 10;
  const fastDelayMs = options.fastAttestationDelayMs ?? 1_000;
  const standardDelayMs = options.standardAttestationDelayMs ?? 15_000;
  const autoAdvanceOnPoll = options.autoAdvanceClockOnPoll ?? true;

  if (!Number.isInteger(fastFeeBps) || fastFeeBps < 0 || fastFeeBps >= 10_000) {
    throw new RangeError("fastTransferFeeBps must be an integer in [0, 9999]");
  }
  if (fastDelayMs < 0 || standardDelayMs < 0) {
    throw new RangeError("Attestation delays must be non-negative");
  }

  const balances: Record<ChainId, Map<string, bigint>> = {
    arc: new Map(),
    stellar: new Map(),
  };
  const blockedRecipients: Record<ChainId, Set<string>> = {
    arc: new Set(),
    stellar: new Set(),
  };
  for (const chain of ["arc", "stellar"] as const) {
    const seeded = options.initialBalances?.[chain];
    if (seeded) {
      for (const [addr, amount] of Object.entries(seeded)) {
        balances[chain].set(normalizeAddress(chain, addr), amount);
      }
    }
  }

  let txCounter = 0n;
  const noncesByChain: Record<ChainId, bigint> = { arc: 0n, stellar: 0n };
  const burnsByHash = new Map<string, SimulatedBurnEntry>();
  const mintHistory: SimulatedMintEntry[] = [];
  const consumedNonces = new Set<string>();

  const rpcFailures = new Map<SimulatedOperation, Error[]>();
  const lostResponses = new Set<"burn" | "mint">();
  let dropAttestationNext = false;
  let revertMintReason: string | undefined;

  const consumeRpcFault = (op: SimulatedOperation): void => {
    const queue = rpcFailures.get(op);
    const err = queue?.shift();
    if (err) {
      throw err;
    }
  };

  const clock: VirtualClock = {
    now: () => currentTimeMs,
    advance(ms: number): number {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError("Clock advance must be a non-negative number");
      }
      currentTimeMs += ms;
      return currentTimeMs;
    },
    set(timestampMs: number): number {
      if (!Number.isFinite(timestampMs)) {
        throw new RangeError("Clock timestamp must be finite");
      }
      currentTimeMs = timestampMs;
      return currentTimeMs;
    },
  };

  const ledger: SimulatedLedgerView = {
    balance(chain: ChainId, address: string): bigint {
      return balances[chain].get(normalizeAddress(chain, address)) ?? 0n;
    },
    fund(chain: ChainId, address: string, amountRaw: bigint): void {
      if (amountRaw < 0n) {
        throw new RangeError("Funded amount must be non-negative");
      }
      const key = normalizeAddress(chain, address);
      const existing = balances[chain].get(key) ?? 0n;
      balances[chain].set(key, existing + amountRaw);
    },
    setRecipientReady(chain: ChainId, address: string, ready: boolean): void {
      const key = normalizeAddress(chain, address);
      if (ready) {
        blockedRecipients[chain].delete(key);
      } else {
        blockedRecipients[chain].add(key);
      }
    },
    burns: () => [...burnsByHash.values()],
    mints: () => [...mintHistory],
  };

  const faults: SimulatedFaultController = {
    failNextRpc(operation: SimulatedOperation, error?: Error): void {
      const list = rpcFailures.get(operation) ?? [];
      list.push(error ?? new Error(`Simulated RPC failure on ${operation}`));
      rpcFailures.set(operation, list);
    },
    dropNextAttestation(): void {
      dropAttestationNext = true;
    },
    revertNextMint(reason = "Simulated mint revert"): void {
      revertMintReason = reason;
    },
    loseNextResponse(operation: "burn" | "mint"): void {
      lostResponses.add(operation);
    },
    clear(): void {
      rpcFailures.clear();
      lostResponses.clear();
      dropAttestationNext = false;
      revertMintReason = undefined;
    },
  };

  const makeChainAdapter = (chain: ChainId): ChainAdapter => ({
    chain,
    ...(chain === "stellar"
      ? {
          async assertCanReceive(
            request: RecipientCheckRequest,
          ): Promise<void> {
            consumeRpcFault("assertCanReceive");
            stellarAddressToBytes32(request.recipient);
            const key = normalizeAddress(chain, request.recipient);
            if (blockedRecipients[chain].has(key)) {
              throw new Error(
                `Recipient ${request.recipient} is not ready to receive USDC on ${chain}`,
              );
            }
          },
        }
      : {}),
    async burn(request: BurnRequest): Promise<BurnReceipt> {
      consumeRpcFault("burn");
      if (request.from !== chain) {
        throw new Error(`Adapter ${chain} cannot burn from ${request.from}`);
      }
      if (request.amountRaw <= 0n) {
        throw new RangeError("Burn amount must be positive");
      }
      const sender = signerAddress(chain, request.signer);
      const senderKey = normalizeAddress(chain, sender);
      const currentBalance = balances[chain].get(senderKey) ?? 0n;
      if (currentBalance < request.amountRaw) {
        throw new Error(
          `Insufficient ${chain} USDC balance: have ${currentBalance}, need ${request.amountRaw}`,
        );
      }

      const isFast = request.minFinalityThreshold <= FINALITY_THRESHOLD_FAST;
      const feeExecutedRaw = isFast
        ? (request.amountRaw * BigInt(fastFeeBps)) / 10_000n
        : 0n;
      if (isFast && feeExecutedRaw > request.maxFeeRaw) {
        throw new Error(
          `Fast fee ${feeExecutedRaw} exceeds maxFeeRaw ${request.maxFeeRaw}`,
        );
      }

      noncesByChain[chain] += 1n;
      txCounter += 1n;
      const nonceIndex = noncesByChain[chain];
      const finalityExecuted = isFast
        ? FINALITY_THRESHOLD_FAST
        : FINALITY_THRESHOLD_STANDARD;
      const { nonce, message, attestation } = encodeSimulatedBurnMessage({
        from: request.from,
        to: request.to,
        network: request.network,
        nonceIndex,
        senderAddress: sender,
        recipientAddress: request.recipient,
        amountRaw: request.amountRaw,
        maxFeeRaw: request.maxFeeRaw,
        feeExecutedRaw,
        minFinalityThreshold: request.minFinalityThreshold,
        finalityThresholdExecuted: finalityExecuted,
      });

      balances[chain].set(senderKey, currentBalance - request.amountRaw);
      const txHash = sha256Hex(`burn:${chain}:${txCounter}:${nonce}`);
      const dropped = dropAttestationNext;
      dropAttestationNext = false;

      burnsByHash.set(txHash, {
        transactionHash: txHash,
        from: request.from,
        to: request.to,
        network: request.network,
        sender,
        recipient: request.recipient,
        amountRaw: request.amountRaw,
        feeExecutedRaw,
        nonce,
        message,
        attestation,
        burnedAtMs: currentTimeMs,
        readyAtMs: currentTimeMs + (isFast ? fastDelayMs : standardDelayMs),
        droppedAttestation: dropped,
      });

      if (lostResponses.delete("burn")) {
        throw new SubmissionTimeoutError(
          `Simulated lost burn response after commit for ${txHash}`,
          txHash,
        );
      }
      return { transactionHash: txHash };
    },
    async mint(request: MintRequest): Promise<MintReceipt> {
      consumeRpcFault("mint");
      if (request.to !== chain) {
        throw new Error(`Adapter ${chain} cannot mint on ${request.to}`);
      }
      signerAddress(chain, request.signer);

      if (revertMintReason !== undefined) {
        const reason = revertMintReason;
        revertMintReason = undefined;
        throw new Error(reason);
      }

      const expectedAttestation = sha256Hex(`attest:${request.message}`);
      if (request.attestation.toLowerCase() !== expectedAttestation) {
        throw new Error("Invalid CCTP attestation for message");
      }

      const decoded = decodeCctpMessage(request.message);
      if (decoded.destinationDomain !== domainFor(chain)) {
        throw new Error(
          `Message destination domain ${decoded.destinationDomain} does not match ${chain}`,
        );
      }
      const nonceKey = `${decoded.sourceDomain}:${decoded.nonce}`;
      if (consumedNonces.has(nonceKey)) {
        throw new Error(`CCTP message nonce already minted: ${nonceKey}`);
      }

      let recipient: string;
      if (chain === "stellar") {
        if (!decoded.forwardRecipient) {
          throw new Error(
            "Stellar mint requires a valid forward hook recipient",
          );
        }
        recipient = decoded.forwardRecipient;
      } else {
        recipient = `0x${decoded.mintRecipient.slice(26)}`;
      }

      const netSourceAmount = decoded.amountRaw - decoded.feeExecutedRaw;
      const mintedRaw = convertPrecision(
        netSourceAmount,
        decimalsForChain(request.from),
        decimalsForChain(chain),
      );

      consumedNonces.add(nonceKey);
      const recipientKey = normalizeAddress(chain, recipient);
      balances[chain].set(
        recipientKey,
        (balances[chain].get(recipientKey) ?? 0n) + mintedRaw,
      );

      txCounter += 1n;
      const mintHash = sha256Hex(`mint:${chain}:${txCounter}:${nonceKey}`);
      mintHistory.push({
        transactionHash: mintHash,
        from: request.from,
        to: chain,
        network: request.network,
        recipient,
        amountMintedRaw: mintedRaw,
        nonce: decoded.nonce,
        mintedAtMs: currentTimeMs,
      });

      if (lostResponses.delete("mint")) {
        throw new SubmissionTimeoutError(
          `Simulated lost mint response after commit for ${mintHash}`,
          mintHash,
        );
      }
      return { transactionHash: mintHash };
    },
  });

  const readRecord = (request: AttestationReadRequest): AttestationRecord => {
    const entry = burnsByHash.get(request.transactionHash);
    if (
      !entry ||
      entry.from !== request.source ||
      entry.network !== request.network
    ) {
      throw new AttestationNotReadyError(
        `Burn ${request.transactionHash} has not been indexed`,
        request.transactionHash,
      );
    }
    if (entry.droppedAttestation || currentTimeMs < entry.readyAtMs) {
      return {
        message: entry.message,
        attestation: null,
        status: "pending_confirmations",
      };
    }
    return {
      message: entry.message,
      attestation: entry.attestation,
      status: "complete",
    };
  };

  const attestations: AttestationAdapter = {
    async read(request: AttestationReadRequest): Promise<AttestationRecord> {
      consumeRpcFault("readAttestation");
      return readRecord(request);
    },
    async poll(request: AttestationPollRequest): Promise<AttestationRecord> {
      consumeRpcFault("pollAttestation");
      const interval = Math.max(
        1,
        request.pollInterval ?? DEFAULT_POLL_INTERVAL_MS,
      );
      const timeout = Math.max(
        0,
        request.pollTimeout ?? DEFAULT_POLL_TIMEOUT_MS,
      );
      const deadline = currentTimeMs + timeout;

      while (true) {
        const record = readRecord(request);
        if (record.status === "complete" && record.attestation) {
          return record;
        }
        if (!autoAdvanceOnPoll || currentTimeMs >= deadline) {
          throw new AttestationNotReadyError(
            `Attestation for ${request.transactionHash} not ready before deadline`,
            request.transactionHash,
          );
        }
        currentTimeMs = Math.min(deadline, currentTimeMs + interval);
      }
    },
  };

  const fees: FeeAdapter = {
    async fastTransferFeeBps(_request: FeeRequest): Promise<number> {
      consumeRpcFault("fee");
      return fastFeeBps;
    },
  };

  const chains: Record<ChainId, ChainAdapter> = {
    arc: makeChainAdapter("arc"),
    stellar: makeChainAdapter("stellar"),
  };

  return {
    chains,
    attestations,
    fees,
    dependencies: { chains, attestations, fees },
    clock,
    ledger,
    faults,
  };
}
