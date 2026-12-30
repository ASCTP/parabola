import type {
  BurnReceipt,
  ChainAdapter,
  MintReceipt,
  MintStatus,
  MintStatusRequest,
  RecipientCheckRequest,
  SettlementDependencies,
} from "../kernel/contracts.js";
import type { ChainId, Network, Signer } from "../types.js";
import type { ChainAdapterValidators } from "./validators.js";

export class ConformanceError extends Error {
  readonly check: string;

  constructor(check: string, message: string) {
    super(`${check}: ${message}`);
    this.name = "ConformanceError";
    this.check = check;
  }
}

export interface ConformanceBurnRequest<
  TChain extends string = string,
  TSigner = unknown,
> {
  from: TChain;
  to: string;
  network: Network;
  amountRaw: bigint;
  recipient: string;
  maxFeeRaw: bigint;
  minFinalityThreshold: number;
  signer: TSigner;
  rpcUrl?: string;
}

export interface ConformanceMintRequest<
  TChain extends string = string,
  TSigner = unknown,
> {
  from: string;
  to: TChain;
  network: Network;
  message: `0x${string}`;
  attestation: `0x${string}`;
  signer: TSigner;
  rpcUrl?: string;
}

export interface ConformanceChainAdapter<
  TChain extends string = string,
  TSigner = unknown,
> {
  readonly chain: TChain;
  burn(request: ConformanceBurnRequest<TChain, TSigner>): Promise<BurnReceipt>;
  mint(request: ConformanceMintRequest<TChain, TSigner>): Promise<MintReceipt>;
  assertCanReceive?(request: RecipientCheckRequest): Promise<void>;
}

export interface ChainAdapterConformanceOptions {
  validators?: ChainAdapterValidators;
}

export interface SettlementDependenciesConformanceOptions {
  requiredChains?: readonly string[];
  validatorsByChain?: Partial<Record<string, ChainAdapterValidators>>;
}

const DEFAULT_CHAINS: readonly ChainId[] = ["arc", "stellar"];

function otherChain(chain: string): string {
  return chain === "arc" ? "stellar" : "arc";
}

function assertReceiptHash(
  check: string,
  label: string,
  receipt: unknown,
  validators?: ChainAdapterValidators,
): string {
  if (typeof receipt !== "object" || receipt === null) {
    throw new ConformanceError(check, `${label} returned a non-object receipt`);
  }
  const transactionHash = (receipt as { transactionHash?: unknown })
    .transactionHash;
  if (typeof transactionHash !== "string" || transactionHash.trim() === "") {
    throw new ConformanceError(
      check,
      `${label} returned an empty transaction hash`,
    );
  }
  if (
    validators?.validateTransactionHash &&
    !validators.validateTransactionHash(transactionHash)
  ) {
    const expected = validators.transactionHashDescription
      ? ` (expected ${validators.transactionHashDescription})`
      : "";
    throw new ConformanceError(
      check,
      `${label} returned an invalid transaction hash: ${transactionHash}${expected}`,
    );
  }
  return transactionHash;
}

export function assertChainAdapterConforms<
  TChain extends string = ChainId,
  TSigner = Signer,
>(
  adapter: ChainAdapter | ConformanceChainAdapter<TChain, TSigner>,
  options?: ChainAdapterConformanceOptions,
): void {
  if (typeof adapter !== "object" || adapter === null) {
    throw new ConformanceError("chain", "adapter must be an object");
  }

  const optionalMembers = adapter as {
    getUsdcBalance?: unknown;
    getUsdcAllowance?: unknown;
    checkMintStatus?: unknown;
  };

  const validators = options?.validators;
  if (validators?.validateChain) {
    if (
      typeof adapter.chain !== "string" ||
      !validators.validateChain(adapter.chain)
    ) {
      const expected = validators.chainDescription ?? "a supported chain";
      throw new ConformanceError(
        "chain",
        `expected ${expected}, received ${String(adapter.chain)}`,
      );
    }
  } else if (adapter.chain !== "arc" && adapter.chain !== "stellar") {
    throw new ConformanceError(
      "chain",
      `expected "arc" or "stellar", received ${String(adapter.chain)}`,
    );
  }

  if (typeof adapter.burn !== "function") {
    throw new ConformanceError("burn", "burn must be a function");
  }
  if (typeof adapter.mint !== "function") {
    throw new ConformanceError("mint", "mint must be a function");
  }
  if (
    adapter.assertCanReceive !== undefined &&
    typeof adapter.assertCanReceive !== "function"
  ) {
    throw new ConformanceError(
      "assertCanReceive",
      "assertCanReceive must be a function when present",
    );
  }
  if (
    optionalMembers.getUsdcBalance !== undefined &&
    typeof optionalMembers.getUsdcBalance !== "function"
  ) {
    throw new ConformanceError(
      "getUsdcBalance",
      "getUsdcBalance must be a function when present",
    );
  }
  if (
    optionalMembers.getUsdcAllowance !== undefined &&
    typeof optionalMembers.getUsdcAllowance !== "function"
  ) {
    throw new ConformanceError(
      "getUsdcAllowance",
      "getUsdcAllowance must be a function when present",
    );
  }
  if (
    optionalMembers.checkMintStatus !== undefined &&
    typeof optionalMembers.checkMintStatus !== "function"
  ) {
    throw new ConformanceError(
      "checkMintStatus",
      "checkMintStatus must be a function when present",
    );
  }
}

export interface ChainAdapterProbeOptions<TSigner = Signer> {
  network: Network;
  amountRaw: bigint;
  recipient: string;
  signer: TSigner;
  message: `0x${string}`;
  attestation: `0x${string}`;
  counterpartyChain?: string;
  maxFeeRaw?: bigint;
  minFinalityThreshold?: number;
  rpcUrl?: string;
  checkRecipient?: boolean;
  validators?: ChainAdapterValidators;
  checkMintStatus?: boolean;
  mintStatusProbe?: {
    sourceDomain: number;
    nonce: `0x${string}`;
  };
}

export interface ChainAdapterProbeResult {
  burn: BurnReceipt;
  mint: MintReceipt;
  recipientCheck: "passed" | "skipped";
  mintStatusCheck?: "passed" | "skipped";
}

export async function probeChainAdapter<
  TChain extends string = ChainId,
  TSigner = Signer,
>(
  adapter: ChainAdapter | ConformanceChainAdapter<TChain, TSigner>,
  options: ChainAdapterProbeOptions<TSigner>,
): Promise<ChainAdapterProbeResult> {
  assertChainAdapterConforms(adapter, { validators: options.validators });

  if (
    options.validators?.validateRecipient &&
    !options.validators.validateRecipient(options.recipient)
  ) {
    const expected = options.validators.recipientDescription
      ? ` (expected ${options.validators.recipientDescription})`
      : "";
    throw new ConformanceError(
      "recipient",
      `invalid recipient address: ${options.recipient}${expected}`,
    );
  }

  const from = adapter.chain;
  const to = options.counterpartyChain ?? otherChain(from);

  let recipientCheck: "passed" | "skipped" = "skipped";
  if (options.checkRecipient !== false && adapter.assertCanReceive) {
    await adapter.assertCanReceive({
      recipient: options.recipient,
      network: options.network,
      rpcUrl: options.rpcUrl,
    });
    recipientCheck = "passed";
  }

  let mintStatusCheck: "passed" | "skipped" = "skipped";
  const mintStatusAdapter = adapter as {
    checkMintStatus?: (request: MintStatusRequest) => Promise<MintStatus>;
  };
  if (
    options.checkMintStatus !== false &&
    mintStatusAdapter.checkMintStatus &&
    options.mintStatusProbe
  ) {
    const status = await mintStatusAdapter.checkMintStatus({
      sourceDomain: options.mintStatusProbe.sourceDomain,
      nonce: options.mintStatusProbe.nonce,
      network: options.network,
      rpcUrl: options.rpcUrl,
    });
    if (
      typeof status !== "object" ||
      status === null ||
      typeof status.minted !== "boolean"
    ) {
      throw new ConformanceError(
        "checkMintStatus",
        "checkMintStatus must return an object with a boolean minted field",
      );
    }
    mintStatusCheck = "passed";
  }

  const burn = await (adapter as ConformanceChainAdapter<string, TSigner>).burn(
    {
      from,
      to,
      network: options.network,
      amountRaw: options.amountRaw,
      recipient: options.recipient,
      maxFeeRaw: options.maxFeeRaw ?? 0n,
      minFinalityThreshold: options.minFinalityThreshold ?? 2000,
      signer: options.signer,
      rpcUrl: options.rpcUrl,
    },
  );
  assertReceiptHash("burn", "burn", burn, options.validators);

  const mint = await (adapter as ConformanceChainAdapter<string, TSigner>).mint(
    {
      from: to,
      to: from,
      network: options.network,
      message: options.message,
      attestation: options.attestation,
      signer: options.signer,
      rpcUrl: options.rpcUrl,
    },
  );
  assertReceiptHash("mint", "mint", mint, options.validators);

  if (options.mintStatusProbe !== undefined) {
    return { burn, mint, recipientCheck, mintStatusCheck };
  }
  return { burn, mint, recipientCheck };
}

export function assertSettlementDependenciesConform(
  dependencies:
    | SettlementDependencies
    | {
        chains: Record<string, ConformanceChainAdapter>;
        attestations: SettlementDependencies["attestations"];
        fees: SettlementDependencies["fees"];
      },
  options?: SettlementDependenciesConformanceOptions,
): void {
  if (typeof dependencies !== "object" || dependencies === null) {
    throw new ConformanceError(
      "dependencies",
      "dependencies must be an object",
    );
  }

  const requiredChains = options?.requiredChains ?? DEFAULT_CHAINS;
  const chains = dependencies.chains as
    | Partial<Record<string, ConformanceChainAdapter>>
    | undefined;
  for (const chain of requiredChains) {
    const adapter = chains?.[chain];
    if (!adapter) {
      throw new ConformanceError(
        "dependencies.chains",
        `missing ${chain} adapter`,
      );
    }
    const chainValidators =
      options?.validatorsByChain?.[chain] ??
      (options?.requiredChains
        ? {
            validateChain: (value: string) => value === chain,
            chainDescription: `"${chain}"`,
          }
        : undefined);
    try {
      assertChainAdapterConforms(adapter, { validators: chainValidators });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ConformanceError(
        "dependencies.chains",
        `${chain} adapter failed: ${message}`,
      );
    }
    if (adapter.chain !== chain) {
      throw new ConformanceError(
        "dependencies.chains",
        `${chain} slot contains a ${adapter.chain} adapter`,
      );
    }
  }

  const attestations = dependencies.attestations as
    | { read?: unknown; poll?: unknown; checkReachable?: unknown }
    | undefined;
  if (typeof attestations?.read !== "function") {
    throw new ConformanceError(
      "dependencies.attestations",
      "read must be a function",
    );
  }
  if (typeof attestations.poll !== "function") {
    throw new ConformanceError(
      "dependencies.attestations",
      "poll must be a function",
    );
  }
  if (
    attestations.checkReachable !== undefined &&
    typeof attestations.checkReachable !== "function"
  ) {
    throw new ConformanceError(
      "dependencies.attestations",
      "checkReachable must be a function when present",
    );
  }

  const fees = dependencies.fees as
    | { fastTransferFeeBps?: unknown }
    | undefined;
  if (typeof fees?.fastTransferFeeBps !== "function") {
    throw new ConformanceError(
      "dependencies.fees",
      "fastTransferFeeBps must be a function",
    );
  }
}
