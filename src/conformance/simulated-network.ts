import { createHash } from "node:crypto";
import { ARC_DOMAIN, STELLAR_DOMAIN } from "../constants.js";
import { AttestationNotReadyError } from "../errors.js";
import type {
  AttestationAdapter,
  AttestationPollRequest,
  AttestationReadRequest,
  AttestationRecord,
  BurnReceipt,
  BurnRequest,
  ChainAdapter,
  FeeAdapter,
  MintReceipt,
  MintRequest,
  SettlementDependencies,
} from "../kernel/contracts.js";
import type { ChainId, Network, Signer } from "../types.js";
import { encodeStellarForwardHook } from "../utils/encoding.js";
import { decodeCctpMessage } from "../utils/message.js";

export interface VirtualClock {
  now(): number;
  advance(ms: number): void;
  set(ms: number): void;
}

export type SimulatedFaultType =
  | "rpc_error"
  | "attestation_never_arrives"
  | "mint_revert"
  | "lost_response_after_submit";

export type SimulatedOperation = "burn" | "mint" | "attestation" | "fee";

export interface SimulatedFault {
  type: SimulatedFaultType;
  chain?: ChainId;
  operation?: SimulatedOperation;
  message?: string;
}

export interface SimulatedFaultController {
  injectNext(fault: SimulatedFault): void;
  setAttestationNeverArrives(burnTxHash: string): void;
  clearFaults(): void;
}

export interface SimulatedBurnRecord {
  nonce: bigint;
  from: ChainId;
  to: ChainId;
  network: Network;
  burnTxHash: string;
  sender: string;
  recipient: string;
  amountRaw: bigint;
  feeRaw: bigint;
  minFinalityThreshold: number;
  burnedAt: number;
  readyAt: number;
  message: `0x${string}`;
  attestation: `0x${string}`;
}

export interface SimulatedNetworkOptions {
  initialTimeMs?: number;
  fastAttestationDelayMs?: number;
  standardAttestationDelayMs?: number;
  fastFeeBps?: number;
  balances?: Partial<Record<ChainId, Record<string, bigint>>>;
  autoAdvancePoll?: boolean;
}

export interface SimulatedNetwork {
  readonly dependencies: SettlementDependencies;
  readonly clock: VirtualClock;
  readonly faults: SimulatedFaultController;
  getBalance(chain: ChainId, address: string): bigint;
  setBalance(chain: ChainId, address: string, amountRaw: bigint): void;
  listBurns(): SimulatedBurnRecord[];
  isNonceUsed(chain: ChainId, nonce: bigint): boolean;
}

function domainFor(chain: ChainId): number {
  return chain === "arc" ? ARC_DOMAIN : STELLAR_DOMAIN;
}

function chainForDomain(domain: number): ChainId {
  return domain === ARC_DOMAIN ? "arc" : "stellar";
}

function senderAddressFor(signer: Signer): string {
  if ("publicKey" in signer) {
    return signer.publicKey;
  }
  const account = signer.walletClient.account;
  if (typeof account === "string") {
    return account;
  }
  return account?.address ?? "0x0000000000000000000000000000000000000001";
}

function writeUInt256BE(buf: Buffer, offset: number, value: bigint): void {
  const hex = value.toString(16).padStart(64, "0");
  Buffer.from(hex, "hex").copy(buf, offset);
}

function encodeSimulatedCctpMessage(params: {
  sourceDomain: number;
  destinationDomain: number;
  nonce: bigint;
  amountRaw: bigint;
  maxFeeRaw: bigint;
  feeExecutedRaw: bigint;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  recipient: string;
  to: ChainId;
}): `0x${string}` {
  const header = Buffer.alloc(148);
  header.writeUInt32BE(1, 0); // version
  header.writeUInt32BE(params.sourceDomain, 4);
  header.writeUInt32BE(params.destinationDomain, 8);
  writeUInt256BE(header, 12, params.nonce);
  header.writeUInt32BE(params.minFinalityThreshold, 140);
  header.writeUInt32BE(params.finalityThresholdExecuted, 144);

  const body = Buffer.alloc(228);
  body.writeUInt32BE(1, 0); // burnBodyVersion
  writeUInt256BE(body, 68, params.amountRaw);
  writeUInt256BE(body, 132, params.maxFeeRaw);
  writeUInt256BE(body, 164, params.feeExecutedRaw);

  const hook =
    params.to === "stellar" && params.recipient.startsWith("G")
      ? Buffer.from(encodeStellarForwardHook(params.recipient).slice(2), "hex")
      : Buffer.alloc(0);

  return `0x${Buffer.concat([header, body, hook]).toString("hex")}`;
}

function hashHex(seed: string): `0x${string}` {
  return `0x${createHash("sha256").update(seed).digest("hex")}`;
}

/**
 * Derives a simulated transaction hash in the format the chain RPC returns.
 * Arc (EVM) hashes are 0x-prefixed; Stellar hashes are unprefixed 64-character hex.
 */
function transactionHashFor(chain: ChainId, seed: string): string {
  const digest = createHash("sha256").update(seed).digest("hex");
  return chain === "stellar" ? digest : `0x${digest}`;
}

export function createSimulatedNetwork(
  options: SimulatedNetworkOptions = {},
): SimulatedNetwork {
  let currentTime = options.initialTimeMs ?? 1_700_000_000_000;
  const fastDelayMs = options.fastAttestationDelayMs ?? 1_000;
  const standardDelayMs = options.standardAttestationDelayMs ?? 10_000;
  const fastFeeBps = options.fastFeeBps ?? 10;
  const autoAdvancePoll = options.autoAdvancePoll ?? true;

  const balances: Record<ChainId, Map<string, bigint>> = {
    arc: new Map(Object.entries(options.balances?.arc ?? {})),
    stellar: new Map(Object.entries(options.balances?.stellar ?? {})),
  };

  let nextNonce = 1n;
  const burnsByTxHash = new Map<string, SimulatedBurnRecord>();
  const burnsByMessage = new Map<string, SimulatedBurnRecord>();
  const usedNonces: Record<ChainId, Set<bigint>> = {
    arc: new Set(),
    stellar: new Set(),
  };

  const queuedFaults: SimulatedFault[] = [];
  const stuckAttestations = new Set<string>();

  const clock: VirtualClock = {
    now: () => currentTime,
    advance(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError("Virtual clock advance must be non-negative");
      }
      currentTime += ms;
    },
    set(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError("Virtual clock timestamp must be non-negative");
      }
      currentTime = ms;
    },
  };

  const faults: SimulatedFaultController = {
    injectNext(fault: SimulatedFault) {
      queuedFaults.push({ ...fault });
    },
    setAttestationNeverArrives(burnTxHash: string) {
      stuckAttestations.add(burnTxHash);
    },
    clearFaults() {
      queuedFaults.length = 0;
      stuckAttestations.clear();
    },
  };

  function consumeFault(
    operation: SimulatedOperation,
    chain?: ChainId,
  ): SimulatedFault | undefined {
    const idx = queuedFaults.findIndex(
      (f) =>
        (f.operation === undefined || f.operation === operation) &&
        (f.chain === undefined || f.chain === chain),
    );
    if (idx === -1) {
      return undefined;
    }
    return queuedFaults.splice(idx, 1)[0];
  }

  function makeChainAdapter(chain: ChainId): ChainAdapter {
    return {
      chain,
      async assertCanReceive() {
        // All simulated recipients are ready by default.
      },
      async burn(request: BurnRequest): Promise<BurnReceipt> {
        const fault = consumeFault("burn", chain);
        if (fault?.type === "rpc_error") {
          throw new Error(
            fault.message ?? `Simulated RPC error on ${chain} burn`,
          );
        }

        const sender = senderAddressFor(request.signer);
        const chainBalances = balances[chain];
        if (chainBalances.has(sender)) {
          const current = chainBalances.get(sender) ?? 0n;
          if (current < request.amountRaw) {
            throw new Error(
              `Insufficient simulated ${chain} balance for ${sender}`,
            );
          }
          chainBalances.set(sender, current - request.amountRaw);
        }

        const nonce = nextNonce;
        nextNonce += 1n;
        const isFast = request.minFinalityThreshold <= 1000;
        const feeRaw = isFast
          ? (request.amountRaw * BigInt(fastFeeBps)) / 10_000n
          : 0n;
        const finalityExecuted = isFast ? 1000 : 2000;
        const delayMs = isFast ? fastDelayMs : standardDelayMs;
        const burnTxHash = transactionHashFor(
          chain,
          `burn:${chain}:${request.network}:${nonce.toString()}:${currentTime}`,
        );
        const message = encodeSimulatedCctpMessage({
          sourceDomain: domainFor(request.from),
          destinationDomain: domainFor(request.to),
          nonce,
          amountRaw: request.amountRaw,
          maxFeeRaw: request.maxFeeRaw,
          feeExecutedRaw: feeRaw,
          minFinalityThreshold: request.minFinalityThreshold,
          finalityThresholdExecuted: finalityExecuted,
          recipient: request.recipient,
          to: request.to,
        });
        const attestation = hashHex(`attestation:${burnTxHash}:${message}`);

        const record: SimulatedBurnRecord = {
          nonce,
          from: request.from,
          to: request.to,
          network: request.network,
          burnTxHash,
          sender,
          recipient: request.recipient,
          amountRaw: request.amountRaw,
          feeRaw,
          minFinalityThreshold: request.minFinalityThreshold,
          burnedAt: currentTime,
          readyAt: currentTime + delayMs,
          message,
          attestation,
        };
        burnsByTxHash.set(burnTxHash, record);
        burnsByMessage.set(message, record);

        if (fault?.type === "lost_response_after_submit") {
          throw new Error(
            fault.message ??
              `Simulated lost response after ${chain} burn submission (${burnTxHash})`,
          );
        }

        return { transactionHash: burnTxHash };
      },

      async mint(request: MintRequest): Promise<MintReceipt> {
        const fault = consumeFault("mint", chain);
        if (fault?.type === "rpc_error") {
          throw new Error(
            fault.message ?? `Simulated RPC error on ${chain} mint`,
          );
        }
        if (fault?.type === "mint_revert") {
          throw new Error(fault.message ?? `Simulated ${chain} mint revert`);
        }

        const burnRecord = burnsByMessage.get(request.message);
        let nonce: bigint;
        let destChain = chain;
        let netAmount = 0n;
        let recipient = "";

        if (burnRecord) {
          nonce = burnRecord.nonce;
          destChain = burnRecord.to;
          netAmount = burnRecord.amountRaw - burnRecord.feeRaw;
          recipient = burnRecord.recipient;
        } else {
          const decoded = decodeCctpMessage(request.message);
          nonce = BigInt(decoded.nonce);
          destChain = chainForDomain(decoded.destinationDomain);
          netAmount = decoded.amountRaw - decoded.feeExecutedRaw;
          recipient = decoded.forwardRecipient ?? decoded.mintRecipient;
        }

        if (usedNonces[destChain].has(nonce)) {
          throw new Error(
            `Simulated ${destChain} mint rejected: nonce ${nonce.toString()} already used`,
          );
        }
        usedNonces[destChain].add(nonce);

        if (recipient !== "" && netAmount > 0n) {
          const prev = balances[destChain].get(recipient) ?? 0n;
          balances[destChain].set(recipient, prev + netAmount);
        }

        const mintTxHash = transactionHashFor(
          destChain,
          `mint:${destChain}:${nonce.toString()}:${currentTime}`,
        );

        if (fault?.type === "lost_response_after_submit") {
          throw new Error(
            fault.message ??
              `Simulated lost response after ${chain} mint submission (${mintTxHash})`,
          );
        }

        return { transactionHash: mintTxHash };
      },
    };
  }

  const attestations: AttestationAdapter = {
    async read(request: AttestationReadRequest): Promise<AttestationRecord> {
      const fault = consumeFault("attestation", request.source);
      if (fault?.type === "rpc_error") {
        throw new Error(
          fault.message ?? "Simulated Iris RPC error during attestation read",
        );
      }

      const burn = burnsByTxHash.get(request.transactionHash);
      if (!burn) {
        throw new AttestationNotReadyError(
          `Simulated Iris has not indexed burn ${request.transactionHash}`,
          request.transactionHash,
        );
      }

      if (
        fault?.type === "attestation_never_arrives" ||
        stuckAttestations.has(request.transactionHash)
      ) {
        stuckAttestations.add(request.transactionHash);
        return {
          status: "pending_confirmations",
          message: burn.message,
          attestation: null,
        };
      }

      if (currentTime < burn.readyAt) {
        return {
          status: "pending_confirmations",
          message: burn.message,
          attestation: null,
        };
      }

      return {
        status: "complete",
        message: burn.message,
        attestation: burn.attestation,
      };
    },

    async poll(request: AttestationPollRequest): Promise<AttestationRecord> {
      const pollInterval = request.pollInterval ?? 500;
      const pollTimeout = request.pollTimeout ?? 60_000;
      const deadline = currentTime + pollTimeout;

      while (true) {
        const record = await this.read(request);
        if (record.status === "complete" && record.attestation) {
          return record;
        }
        if (!autoAdvancePoll || currentTime >= deadline) {
          throw new AttestationNotReadyError(
            `Simulated attestation timed out after ${pollTimeout}ms for ${request.transactionHash}`,
            request.transactionHash,
          );
        }
        const step = Math.min(pollInterval, deadline - currentTime);
        clock.advance(Math.max(1, step));
      }
    },
  };

  const fees: FeeAdapter = {
    async fastTransferFeeBps(request): Promise<number> {
      const fault = consumeFault("fee", request.from);
      if (fault?.type === "rpc_error") {
        throw new Error(
          fault.message ?? "Simulated Iris RPC error during fee lookup",
        );
      }
      return fastFeeBps;
    },
  };

  const dependencies: SettlementDependencies = {
    chains: {
      arc: makeChainAdapter("arc"),
      stellar: makeChainAdapter("stellar"),
    },
    attestations,
    fees,
  };

  return {
    dependencies,
    clock,
    faults,
    getBalance(chain: ChainId, address: string): bigint {
      return balances[chain].get(address) ?? 0n;
    },
    setBalance(chain: ChainId, address: string, amountRaw: bigint): void {
      balances[chain].set(address, amountRaw);
    },
    listBurns(): SimulatedBurnRecord[] {
      return [...burnsByTxHash.values()].map((entry) => ({ ...entry }));
    },
    isNonceUsed(chain: ChainId, nonce: bigint): boolean {
      return usedNonces[chain].has(nonce);
    },
  };
}
