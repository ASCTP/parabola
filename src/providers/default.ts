import {
  approveUsdcOnArc,
  burnUsdcOnArcWithStellarForward,
  getArcUsdcAllowance,
  getArcUsdcBalance,
  readArcTransactionReceiptFee,
  isNonceUsedOnArc,
  receiveMessageOnArc,
} from "../chains/arc.js";
import {
  approveUsdcOnStellar,
  burnUsdcOnStellar,
  checkStellarRecipientReady,
  getStellarUsdcAllowance,
  getStellarUsdcBalance,
  isNonceUsedOnStellar,
  mintAndForwardOnStellar,
  readStellarTransactionFee,
} from "../chains/stellar.js";
import { arcNetworkFee, type CostReader, stellarNetworkFee } from "../costs.js";
import { ARC_DOMAIN, STELLAR_DOMAIN, stellarConfig } from "../constants.js";
import { findArcMintTxHashByNonce } from "../indexer/arc-mints.js";
import { findStellarMintTxHashByNonce } from "../indexer/stellar-mints.js";
import {
  fetchFastTransferFeeBps,
  getAttestation,
  pollForAttestation,
} from "../iris/poll.js";
import type {
  AttestationAdapter,
  ChainAdapter,
  FeeAdapter,
  SettlementDependencies,
} from "../kernel/contracts.js";
import type { SettlementTracer } from "../observability.js";
import type {
  ArcSigner,
  ChainId,
  Network,
  Signer,
  StellarSigner,
} from "../types.js";
import {
  encodeStellarForwardHook,
  evmAddressToBytes32,
  stellarAddressToBytes32,
} from "../utils/encoding.js";
import { ChainAdapterRegistry } from "./registry.js";

function domainFor(chain: ChainId): number {
  return chain === "arc" ? ARC_DOMAIN : STELLAR_DOMAIN;
}

function useSandbox(network: Network): boolean {
  return network === "testnet";
}

function asArcSigner(signer: Signer): ArcSigner {
  if ("walletClient" in signer) {
    return signer;
  }
  throw new Error("Arc operation requires an ArcSigner");
}

function asStellarSigner(signer: Signer): StellarSigner {
  if ("publicKey" in signer) {
    return signer;
  }
  throw new Error("Stellar operation requires a StellarSigner");
}

const arcChainAdapter: ChainAdapter = {
  chain: "arc",

  async burn(request) {
    if (request.from !== "arc" || request.to !== "stellar") {
      throw new Error(
        `Arc adapter cannot burn from ${request.from} to ${request.to}`,
      );
    }
    const signer = asArcSigner(request.signer);
    await approveUsdcOnArc(
      signer,
      request.amountRaw,
      request.network,
      request.rpcUrl,
    );
    const hookData = encodeStellarForwardHook(request.recipient);
    const mintRecipientBytes32 = stellarAddressToBytes32(
      stellarConfig(request.network).cctpForwarder,
    );
    const transactionHash = await burnUsdcOnArcWithStellarForward({
      amountRaw: request.amountRaw,
      destinationDomain: STELLAR_DOMAIN,
      mintRecipientBytes32,
      maxFeeRaw: request.maxFeeRaw,
      minFinalityThreshold: request.minFinalityThreshold,
      hookData,
      signer,
      network: request.network,
      rpcUrl: request.rpcUrl,
    });
    return { transactionHash };
  },

  async mint(request) {
    if (request.to !== "arc") {
      throw new Error(`Arc adapter cannot mint on ${request.to}`);
    }
    const signer = asArcSigner(request.signer);
    const transactionHash = await receiveMessageOnArc({
      message: request.message,
      attestation: request.attestation,
      signer,
      network: request.network,
      rpcUrl: request.rpcUrl,
    });
    return { transactionHash };
  },

  async getUsdcBalance(request) {
    return getArcUsdcBalance(
      request.address,
      request.network,
      request.rpcUrl,
      request.retry,
    );
  },

  async getUsdcAllowance(request) {
    return getArcUsdcAllowance(
      request.owner,
      request.network,
      request.rpcUrl,
      request.retry,
    );
  },

  async checkMintStatus(request) {
    const minted = await isNonceUsedOnArc({
      nonce: request.nonce,
      network: request.network,
      rpcUrl: request.rpcUrl,
    });
    if (!minted) {
      return { minted: false };
    }
    const mintTxHash = await findArcMintTxHashByNonce({
      nonce: request.nonce,
      sourceDomain: request.sourceDomain,
      network: request.network,
      rpcUrl: request.rpcUrl,
    });
    return { minted: true, mintTxHash };
  },
};

const stellarChainAdapter: ChainAdapter = {
  chain: "stellar",

  async burn(request) {
    if (request.from !== "stellar" || request.to !== "arc") {
      throw new Error(
        `Stellar adapter cannot burn from ${request.from} to ${request.to}`,
      );
    }
    const signer = asStellarSigner(request.signer);
    await approveUsdcOnStellar(
      request.amountRaw,
      signer,
      request.network,
      request.rpcUrl,
      request.retry,
    );
    const transactionHash = await burnUsdcOnStellar({
      amountRaw: request.amountRaw,
      destinationDomain: ARC_DOMAIN,
      mintRecipientBytes32: evmAddressToBytes32(request.recipient),
      maxFeeRaw: request.maxFeeRaw,
      minFinalityThreshold: request.minFinalityThreshold,
      signer,
      network: request.network,
      rpcUrl: request.rpcUrl,
      retry: request.retry,
    });
    return { transactionHash };
  },

  async mint(request) {
    if (request.to !== "stellar") {
      throw new Error(`Stellar adapter cannot mint on ${request.to}`);
    }
    const signer = asStellarSigner(request.signer);
    const transactionHash = await mintAndForwardOnStellar({
      message: request.message,
      attestation: request.attestation,
      signer,
      network: request.network,
      rpcUrl: request.rpcUrl,
      retry: request.retry,
    });
    return { transactionHash };
  },

  async assertCanReceive(request) {
    const status = await checkStellarRecipientReady(
      request.recipient,
      request.network,
      request.rpcUrl,
      request.retry,
    );
    if (!status.exists) {
      throw new Error(
        `Stellar recipient ${request.recipient} does not exist yet. It must be funded with at least the minimum XLM reserve before it can receive USDC.`,
      );
    }
    if (!status.hasTrustline) {
      throw new Error(
        `Stellar recipient ${request.recipient} exists but has no USDC trustline. It must add a trustline for the USDC asset before it can receive USDC.`,
      );
    }
  },

  async checkMintStatus(request) {
    const minted = await isNonceUsedOnStellar({
      nonce: request.nonce,
      network: request.network,
      rpcUrl: request.rpcUrl,
    });
    if (!minted) {
      return { minted: false };
    }
    const mintTxHash = await findStellarMintTxHashByNonce({
      nonce: request.nonce,
      network: request.network,
      rpcUrl: request.rpcUrl,
    });
    return { minted: true, mintTxHash };
  },

  async getUsdcBalance(request) {
    return getStellarUsdcBalance(
      request.address,
      request.network,
      request.rpcUrl,
      request.retry,
    );
  },

  async getUsdcAllowance(request) {
    return getStellarUsdcAllowance(
      request.owner,
      request.network,
      request.rpcUrl,
      request.retry,
    );
  },
};

export interface DefaultSettlementDependenciesOptions {
  tracer?: SettlementTracer;
}

function createIrisAttestationAdapter(
  tracer?: SettlementTracer,
): AttestationAdapter {
  return {
    async read(request) {
      const message = await getAttestation({
        sourceDomain: domainFor(request.source),
        transactionHash: request.transactionHash,
        useSandbox: useSandbox(request.network),
        retry: request.retry,
        ...(tracer
          ? {
              tracer,
              parentTraceContext: request.traceContext,
              route: request.route,
              network: request.network,
              idempotencyKey: request.idempotencyKey,
            }
          : {}),
      });
      return {
        attestation: message.attestation,
        message: message.message,
        status: message.status,
      };
    },

    async poll(request) {
      const message = await pollForAttestation({
        sourceDomain: domainFor(request.source),
        transactionHash: request.transactionHash,
        useSandbox: useSandbox(request.network),
        pollInterval: request.pollInterval,
        pollTimeout: request.pollTimeout,
        signal: request.signal,
        ...(tracer
          ? {
              tracer,
              parentTraceContext: request.traceContext,
              route: request.route,
              network: request.network,
              idempotencyKey: request.idempotencyKey,
            }
          : {}),
      });
      return {
        attestation: message.attestation,
        message: message.message,
        status: message.status,
      };
    },
  };
}

function createIrisFeeAdapter(tracer?: SettlementTracer): FeeAdapter {
  return {
    fastTransferFeeBps(request) {
      if (!tracer) {
        return fetchFastTransferFeeBps(
          domainFor(request.from),
          domainFor(request.to),
          useSandbox(request.network),
          undefined,
          request.retry,
        );
      }
      return fetchFastTransferFeeBps(
        domainFor(request.from),
        domainFor(request.to),
        useSandbox(request.network),
        {
          tracer,
          parentTraceContext: request.traceContext,
          route: `${request.from}->${request.to}`,
          network: request.network,
          idempotencyKey: request.idempotencyKey,
        },
        request.retry,
      );
    },
  };
}

const chainAdapters = new ChainAdapterRegistry([
  arcChainAdapter,
  stellarChainAdapter,
]);

/** Reads fees from the Arc receipt and from Stellar `getTransaction`. */
export const rpcCostReader: CostReader = {
  async networkFee(request) {
    if (request.chain === "arc") {
      const receipt = await readArcTransactionReceiptFee(
        request.transactionHash,
        request.network,
        request.rpcUrl,
      );
      return arcNetworkFee(request.step, request.transactionHash, receipt);
    }
    const report = await readStellarTransactionFee(
      request.transactionHash,
      request.network,
      request.rpcUrl,
    );
    return report
      ? stellarNetworkFee(request.step, request.transactionHash, report)
      : undefined;
  },
};

export function createDefaultSettlementDependencies(
  options: DefaultSettlementDependenciesOptions = {},
): SettlementDependencies {
  return {
    chains: chainAdapters.toRecord(),
    attestations: createIrisAttestationAdapter(options.tracer),
    fees: createIrisFeeAdapter(options.tracer),
    costs: rpcCostReader,
    ...(options.tracer ? { tracer: options.tracer } : {}),
  };
}

export const defaultSettlementDependencies: SettlementDependencies =
  createDefaultSettlementDependencies();
