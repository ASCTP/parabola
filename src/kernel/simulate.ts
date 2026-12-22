import {
  FINALITY_THRESHOLD_FAST,
  FINALITY_THRESHOLD_STANDARD,
} from "../constants.js";
import type {
  ChainId,
  Network,
  Signer,
  SimulateTransferParams,
  SimulateTransferReport,
  SimulationCheck,
  TransferMode,
} from "../types.js";
import {
  decimalsForChain,
  fromRawAmount,
  toRawAmount,
} from "../utils/amount.js";
import {
  isValidEvmAddress,
  isValidStellarAddress,
  parseUsdcAmount,
} from "../utils/encoding.js";
import type { ChainAdapter, SettlementDependencies } from "./contracts.js";

const FAST_ESTIMATED_DURATION_SECONDS = 15;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSupportedChain(chain: unknown): chain is ChainId {
  return chain === "arc" || chain === "stellar";
}

function chainLabel(chain: ChainId): string {
  return chain === "arc" ? "Arc" : "Stellar";
}

function isValidAddressForChain(chain: ChainId, address: string): boolean {
  return chain === "arc"
    ? isValidEvmAddress(address)
    : isValidStellarAddress(address);
}

/**
 * Extracts a public address from `params.signer` or `params.sourceAddress` using pure
 * property reads only. Never invokes any signing or RPC method on the signer.
 */
function resolveSourceAddress(
  params: SimulateTransferParams,
): string | undefined {
  const signer = params.signer as Signer | undefined;
  if (signer && typeof signer === "object") {
    if ("walletClient" in signer && signer.walletClient) {
      const account = signer.walletClient.account;
      if (account) {
        return typeof account === "string" ? account : account.address;
      }
    } else if ("publicKey" in signer && typeof signer.publicKey === "string") {
      if (signer.publicKey.trim() !== "") {
        return signer.publicKey;
      }
    }
  }
  if (
    typeof params.sourceAddress === "string" &&
    params.sourceAddress.trim() !== ""
  ) {
    return params.sourceAddress;
  }
  return undefined;
}

function checkRoute(
  deps: SettlementDependencies,
  from: unknown,
  to: unknown,
  network: Network,
): {
  check: SimulationCheck;
  sourceAdapter?: ChainAdapter;
  destinationAdapter?: ChainAdapter;
} {
  if (!isSupportedChain(from) || !isSupportedChain(to)) {
    return {
      check: {
        name: "route",
        status: "fail",
        reason: `Unsupported chain in route ${String(from)} -> ${String(to)}`,
      },
    };
  }
  if (from === to) {
    return {
      check: {
        name: "route",
        status: "fail",
        reason: `Unsupported route ${from} -> ${to}: source and destination chains must differ`,
      },
    };
  }
  const sourceAdapter = deps.chains[from];
  const destinationAdapter = deps.chains[to];
  if (!sourceAdapter || !destinationAdapter) {
    return {
      check: {
        name: "route",
        status: "fail",
        reason: `Unsupported route ${from} -> ${to}: missing registered chain adapter`,
      },
    };
  }
  return {
    check: {
      name: "route",
      status: "pass",
      reason: `Route ${from} -> ${to} is supported on ${network}`,
    },
    sourceAdapter,
    destinationAdapter,
  };
}

function parseTransferAmount(
  amount: string,
  from: ChainId,
): { amountRaw: bigint } | { error: string } {
  try {
    const amountRaw = toRawAmount(amount, from);
    if (amountRaw <= 0n) {
      return { error: "Transfer amount must be greater than zero" };
    }
    return { amountRaw };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

function checkDestinationSigner(
  routeValid: boolean,
  to: ChainId,
  destSigner: unknown,
): { check: SimulationCheck; singleCallCompletion: boolean } {
  if (!routeValid) {
    return {
      check: {
        name: "destination_signer",
        status: "unknown",
        reason: "Cannot check destination signer for unsupported route",
      },
      singleCallCompletion: false,
    };
  }
  if (destSigner === undefined) {
    return {
      check: {
        name: "destination_signer",
        status: "unknown",
        reason:
          "No destinationSigner provided; transfer will stop in pending state after burn and attestation and require completeMint() to finish",
      },
      singleCallCompletion: false,
    };
  }
  if (to === "arc") {
    const candidate = destSigner as { walletClient?: { account?: unknown } };
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      !("walletClient" in candidate) ||
      !candidate.walletClient
    ) {
      return {
        check: {
          name: "destination_signer",
          status: "fail",
          reason:
            "Destination signer must be an ArcSigner with a walletClient for transfers to arc",
        },
        singleCallCompletion: false,
      };
    }
    if (!candidate.walletClient.account) {
      return {
        check: {
          name: "destination_signer",
          status: "fail",
          reason:
            "Destination ArcSigner's walletClient must have an account attached for single-call completion",
        },
        singleCallCompletion: false,
      };
    }
    return {
      check: {
        name: "destination_signer",
        status: "pass",
        reason:
          "Destination ArcSigner is supplied; transfer will complete mint in a single call",
      },
      singleCallCompletion: true,
    };
  }

  const candidate = destSigner as {
    publicKey?: unknown;
    keypair?: unknown;
    signTransaction?: unknown;
  };
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    typeof candidate.publicKey !== "string" ||
    candidate.publicKey.trim() === ""
  ) {
    return {
      check: {
        name: "destination_signer",
        status: "fail",
        reason:
          "Destination signer must be a StellarSigner with a publicKey for transfers to stellar",
      },
      singleCallCompletion: false,
    };
  }
  if (!candidate.keypair && typeof candidate.signTransaction !== "function") {
    return {
      check: {
        name: "destination_signer",
        status: "fail",
        reason:
          "Destination StellarSigner must provide either a keypair or a signTransaction function",
      },
      singleCallCompletion: false,
    };
  }
  return {
    check: {
      name: "destination_signer",
      status: "pass",
      reason:
        "Destination StellarSigner is supplied; transfer will complete mint in a single call",
    },
    singleCallCompletion: true,
  };
}

export async function simulateTransferWithDeps(
  deps: SettlementDependencies,
  params: SimulateTransferParams,
): Promise<SimulateTransferReport> {
  const network: Network = params.network ?? "mainnet";
  const options = params.options ?? {};
  const arcRpcUrl = options.arcRpcUrl;
  const stellarRpcUrl = options.stellarRpcUrl;

  // 1. Route support
  const routeResult = checkRoute(deps, params.from, params.to, network);
  const routeValid = routeResult.check.status === "pass";
  const sourceAdapter = routeResult.sourceAdapter;
  const destinationAdapter = routeResult.destinationAdapter;

  const parsedAmount = routeValid
    ? parseTransferAmount(params.amount, params.from)
    : undefined;
  const amountRaw =
    parsedAmount && "amountRaw" in parsedAmount
      ? parsedAmount.amountRaw
      : undefined;
  const amountError =
    parsedAmount && "error" in parsedAmount ? parsedAmount.error : undefined;

  // 2. Iris reachability
  let irisCheck: SimulationCheck;
  let quotedFeeBps: number | undefined;
  let feeQuoteError: unknown;

  if (!routeValid) {
    irisCheck = {
      name: "iris",
      status: "unknown",
      reason: `Cannot check Iris reachability for unsupported route ${String(params.from)} -> ${String(params.to)}`,
    };
  } else if (deps.attestations.checkReachable) {
    try {
      await deps.attestations.checkReachable({
        from: params.from,
        to: params.to,
        network,
      });
      irisCheck = {
        name: "iris",
        status: "pass",
        reason: `Circle Iris API is reachable on ${network}`,
      };
    } catch (err) {
      irisCheck = {
        name: "iris",
        status: "fail",
        reason: `Circle Iris API is unreachable on ${network}: ${errorMessage(err)}`,
      };
    }
  } else {
    try {
      quotedFeeBps = await deps.fees.fastTransferFeeBps({
        from: params.from,
        to: params.to,
        network,
      });
      irisCheck = {
        name: "iris",
        status: "pass",
        reason: `Circle Iris API is reachable on ${network}`,
      };
    } catch (err) {
      feeQuoteError = err;
      irisCheck = {
        name: "iris",
        status: "fail",
        reason: `Circle Iris API is unreachable on ${network}: ${errorMessage(err)}`,
      };
    }
  }

  // 3. Fee and finality mode
  let feeCheck: SimulationCheck;
  let transferMode: TransferMode | null = null;
  let feeRaw: bigint | null = null;
  let fee: string | null = null;
  let minFinalityThreshold: number | null = null;

  if (!routeValid) {
    feeCheck = {
      name: "fee",
      status: "unknown",
      reason: "Cannot evaluate fee and finality mode for unsupported route",
    };
  } else if (amountError !== undefined || amountRaw === undefined) {
    feeCheck = {
      name: "fee",
      status: "fail",
      reason: `Invalid transfer amount: ${amountError ?? params.amount}`,
    };
  } else if (params.speed !== "fast" && params.speed !== "standard") {
    feeCheck = {
      name: "fee",
      status: "fail",
      reason: `Invalid transfer speed: ${String(params.speed)} (expected fast or standard)`,
    };
  } else {
    let maxFeeRaw: bigint | undefined;
    let maxFeeError: string | undefined;
    if (options.maxFee !== undefined) {
      try {
        maxFeeRaw = parseUsdcAmount(
          options.maxFee,
          decimalsForChain(params.from),
        );
      } catch (err) {
        maxFeeError = errorMessage(err);
      }
    }

    if (maxFeeError !== undefined) {
      feeCheck = {
        name: "fee",
        status: "fail",
        reason: `Invalid maxFee option: ${maxFeeError}`,
      };
    } else if (params.speed === "standard") {
      transferMode = "standard";
      feeRaw = 0n;
      fee = "0";
      minFinalityThreshold = FINALITY_THRESHOLD_STANDARD;
      feeCheck = {
        name: "fee",
        status: "pass",
        reason: `Standard finality (threshold ${FINALITY_THRESHOLD_STANDARD}), protocol fee 0 USDC`,
      };
    } else if (
      options.maxWait !== undefined &&
      FAST_ESTIMATED_DURATION_SECONDS > options.maxWait
    ) {
      transferMode = "standard";
      feeRaw = 0n;
      fee = "0";
      minFinalityThreshold = FINALITY_THRESHOLD_STANDARD;
      feeCheck = {
        name: "fee",
        status: "pass",
        reason: `Fast transfer duration (${FAST_ESTIMATED_DURATION_SECONDS}s) exceeds maxWait (${options.maxWait}s); falling back to standard finality (threshold ${FINALITY_THRESHOLD_STANDARD}), protocol fee 0 USDC`,
      };
    } else {
      if (quotedFeeBps === undefined && feeQuoteError === undefined) {
        try {
          quotedFeeBps = await deps.fees.fastTransferFeeBps({
            from: params.from,
            to: params.to,
            network,
          });
        } catch (err) {
          feeQuoteError = err;
        }
      }

      if (feeQuoteError !== undefined || quotedFeeBps === undefined) {
        feeCheck = {
          name: "fee",
          status: "fail",
          reason: `Unable to quote fast transfer fee: ${errorMessage(feeQuoteError)}`,
        };
      } else {
        const quotedRaw = (amountRaw * BigInt(quotedFeeBps)) / 10_000n;
        const quotedFee = fromRawAmount(quotedRaw, params.from);
        if (maxFeeRaw !== undefined && quotedRaw > maxFeeRaw) {
          transferMode = "standard";
          feeRaw = 0n;
          fee = "0";
          minFinalityThreshold = FINALITY_THRESHOLD_STANDARD;
          feeCheck = {
            name: "fee",
            status: "pass",
            reason: `Quoted fast fee (${quotedFee} USDC) exceeds maxFee (${options.maxFee} USDC); falling back to standard finality (threshold ${FINALITY_THRESHOLD_STANDARD}), protocol fee 0 USDC`,
          };
        } else {
          transferMode = "fast";
          feeRaw = quotedRaw;
          fee = quotedFee;
          minFinalityThreshold = FINALITY_THRESHOLD_FAST;
          feeCheck = {
            name: "fee",
            status: "pass",
            reason: `Fast finality (threshold ${FINALITY_THRESHOLD_FAST}), protocol fee ${quotedFee} USDC (${quotedFeeBps} bps)`,
          };
        }
      }
    }
  }

  const sourceAddress = resolveSourceAddress(params);
  const sourceRpcUrl = params.from === "arc" ? arcRpcUrl : stellarRpcUrl;
  const destRpcUrl = params.to === "arc" ? arcRpcUrl : stellarRpcUrl;

  // 4, 5, 6: source_balance, allowance, destination_recipient (read-only, run concurrently)
  const checkSourceBalance = async (): Promise<SimulationCheck> => {
    if (!routeValid || !sourceAdapter) {
      return {
        name: "source_balance",
        status: "unknown",
        reason: "Cannot check source balance for unsupported route",
      };
    }
    if (amountError !== undefined || amountRaw === undefined) {
      return {
        name: "source_balance",
        status: "fail",
        reason: `Invalid transfer amount: ${amountError ?? params.amount}`,
      };
    }
    if (!sourceAddress) {
      return {
        name: "source_balance",
        status: "unknown",
        reason:
          "No source address or signer account supplied; cannot check source USDC balance",
      };
    }
    if (!isValidAddressForChain(params.from, sourceAddress)) {
      return {
        name: "source_balance",
        status: "fail",
        reason: `Invalid ${params.from} source address: ${sourceAddress}`,
      };
    }
    if (!sourceAdapter.getUsdcBalance) {
      return {
        name: "source_balance",
        status: "unknown",
        reason: `Chain adapter for ${params.from} does not support balance checks`,
      };
    }

    let balanceRaw: bigint;
    try {
      balanceRaw = await sourceAdapter.getUsdcBalance({
        address: sourceAddress,
        network,
        rpcUrl: sourceRpcUrl,
      });
    } catch (err) {
      return {
        name: "source_balance",
        status: "fail",
        reason: `Failed to check source USDC balance on ${params.from}: ${errorMessage(err)}`,
      };
    }

    const balanceStr = fromRawAmount(balanceRaw, params.from);
    if (feeRaw === null) {
      if (balanceRaw < amountRaw) {
        return {
          name: "source_balance",
          status: "fail",
          reason: `Insufficient source USDC balance on ${params.from}: have ${balanceStr} USDC, need at least ${params.amount} USDC (fee unknown)`,
        };
      }
      return {
        name: "source_balance",
        status: "unknown",
        reason: `Source balance is ${balanceStr} USDC, but protocol fee could not be determined to compare against amount plus fee`,
      };
    }

    const requiredRaw = amountRaw + feeRaw;
    const requiredStr = fromRawAmount(requiredRaw, params.from);
    if (balanceRaw >= requiredRaw) {
      return {
        name: "source_balance",
        status: "pass",
        reason:
          feeRaw > 0n
            ? `Source balance ${balanceStr} USDC covers ${params.amount} USDC plus ${fee} USDC fee (${requiredStr} USDC required)`
            : `Source balance ${balanceStr} USDC covers required ${requiredStr} USDC`,
      };
    }
    return {
      name: "source_balance",
      status: "fail",
      reason:
        feeRaw > 0n
          ? `Insufficient source USDC balance on ${params.from}: have ${balanceStr} USDC, need ${requiredStr} USDC (${params.amount} USDC plus ${fee} USDC fee)`
          : `Insufficient source USDC balance on ${params.from}: have ${balanceStr} USDC, need ${requiredStr} USDC`,
    };
  };

  let approvalNeeded: boolean | null = null;
  const checkAllowance = async (): Promise<SimulationCheck> => {
    if (!routeValid || !sourceAdapter) {
      return {
        name: "allowance",
        status: "unknown",
        reason: "Cannot check USDC allowance for unsupported route",
      };
    }
    if (amountError !== undefined || amountRaw === undefined) {
      return {
        name: "allowance",
        status: "fail",
        reason: `Invalid transfer amount: ${amountError ?? params.amount}`,
      };
    }
    if (!sourceAddress) {
      return {
        name: "allowance",
        status: "unknown",
        reason: `No source address or signer account supplied; cannot check ${chainLabel(params.from)} USDC allowance`,
      };
    }
    if (!isValidAddressForChain(params.from, sourceAddress)) {
      return {
        name: "allowance",
        status: "fail",
        reason: `Invalid ${params.from} source address: ${sourceAddress}`,
      };
    }
    if (!sourceAdapter.getUsdcAllowance) {
      return {
        name: "allowance",
        status: "unknown",
        reason: `Chain adapter for ${params.from} does not support allowance checks`,
      };
    }

    let allowanceRaw: bigint;
    try {
      allowanceRaw = await sourceAdapter.getUsdcAllowance({
        owner: sourceAddress,
        network,
        rpcUrl: sourceRpcUrl,
      });
    } catch (err) {
      return {
        name: "allowance",
        status: "fail",
        reason: `Failed to check ${chainLabel(params.from)} USDC allowance: ${errorMessage(err)}`,
      };
    }

    const allowanceStr = fromRawAmount(allowanceRaw, params.from);
    approvalNeeded = allowanceRaw < amountRaw;
    if (approvalNeeded) {
      return {
        name: "allowance",
        status: "pass",
        reason: `${chainLabel(params.from)} USDC allowance (${allowanceStr} USDC) is below ${params.amount} USDC; an approval transaction will be needed before burn`,
      };
    }
    return {
      name: "allowance",
      status: "pass",
      reason: `${chainLabel(params.from)} USDC allowance (${allowanceStr} USDC) covers ${params.amount} USDC; no approval transaction needed`,
    };
  };

  const checkDestinationRecipient = async (): Promise<SimulationCheck> => {
    if (!routeValid || !destinationAdapter) {
      return {
        name: "destination_recipient",
        status: "unknown",
        reason: "Cannot check destination recipient for unsupported route",
      };
    }
    if (!isValidAddressForChain(params.to, params.recipient)) {
      return {
        name: "destination_recipient",
        status: "fail",
        reason: `Invalid ${params.to} recipient address: ${params.recipient}`,
      };
    }
    if (destinationAdapter.assertCanReceive) {
      try {
        await destinationAdapter.assertCanReceive({
          recipient: params.recipient,
          network,
          rpcUrl: destRpcUrl,
        });
        return {
          name: "destination_recipient",
          status: "pass",
          reason:
            params.to === "stellar"
              ? `Stellar recipient ${params.recipient} exists on-ledger and holds a USDC trustline`
              : `Destination recipient ${params.recipient} is ready to receive USDC on ${params.to}`,
        };
      } catch (err) {
        return {
          name: "destination_recipient",
          status: "fail",
          reason: errorMessage(err),
        };
      }
    }
    if (params.to === "arc") {
      return {
        name: "destination_recipient",
        status: "pass",
        reason: `Arc recipient ${params.recipient} is a valid EVM address (no trustline required)`,
      };
    }
    return {
      name: "destination_recipient",
      status: "unknown",
      reason: `Destination adapter for ${params.to} does not support recipient readiness checks`,
    };
  };

  const [sourceBalanceCheck, allowanceCheck, destinationRecipientCheck] =
    await Promise.all([
      checkSourceBalance(),
      checkAllowance(),
      checkDestinationRecipient(),
    ]);

  // 7. Destination signer for single-call completion
  const destinationSignerResult = checkDestinationSigner(
    routeValid,
    params.to,
    (options as { destinationSigner?: unknown }).destinationSigner,
  );

  const checks: SimulationCheck[] = [
    routeResult.check,
    irisCheck,
    feeCheck,
    sourceBalanceCheck,
    allowanceCheck,
    destinationRecipientCheck,
    destinationSignerResult.check,
  ];

  return {
    ok: checks.every((check) => check.status !== "fail"),
    from: params.from,
    to: params.to,
    network,
    amount: params.amount,
    recipient: params.recipient,
    transferMode,
    fee,
    minFinalityThreshold,
    approvalNeeded,
    singleCallCompletion: destinationSignerResult.singleCallCompletion,
    checks,
  };
}
