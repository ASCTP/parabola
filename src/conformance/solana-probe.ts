import type { BurnReceipt, MintReceipt } from "../kernel/contracts.js";
import {
  ConformanceError,
  type ConformanceChainAdapter,
  assertChainAdapterConforms,
} from "./chain-adapter.js";
import {
  type ChainAdapterValidators,
  solanaAdapterValidators,
} from "./validators.js";

export interface SolanaDevnetProbeEnv {
  SOLANA_PRIVATE_KEY?: string;
  SOLANA_RPC_URL?: string;
}

export interface SolanaDevnetProbeOptions<TSigner = unknown> {
  adapter: ConformanceChainAdapter<"solana", TSigner>;
  createSigner: (privateKey: string) => TSigner | Promise<TSigner>;
  recipient: string;
  amountRaw: bigint;
  counterpartyChain?: string;
  maxFeeRaw?: bigint;
  minFinalityThreshold?: number;
  checkRecipient?: boolean;
  message?: `0x${string}`;
  attestation?: `0x${string}`;
  validators?: ChainAdapterValidators;
  env?: SolanaDevnetProbeEnv;
}

export type SolanaDevnetProbeResult =
  | {
      status: "skipped";
      reason: string;
    }
  | {
      status: "passed";
      burn: BurnReceipt;
      mint?: MintReceipt;
      recipientCheck: "passed" | "skipped";
    };

function assertValidHash(
  check: string,
  receipt: unknown,
  validators: ChainAdapterValidators,
): BurnReceipt {
  if (typeof receipt !== "object" || receipt === null) {
    throw new ConformanceError(check, `${check} returned a non-object receipt`);
  }
  const transactionHash = (receipt as { transactionHash?: unknown })
    .transactionHash;
  if (typeof transactionHash !== "string" || transactionHash.trim() === "") {
    throw new ConformanceError(
      check,
      `${check} returned an empty transaction hash`,
    );
  }
  if (
    validators.validateTransactionHash &&
    !validators.validateTransactionHash(transactionHash)
  ) {
    const expected = validators.transactionHashDescription
      ? ` (expected ${validators.transactionHashDescription})`
      : "";
    throw new ConformanceError(
      check,
      `${check} returned an invalid transaction hash: ${transactionHash}${expected}`,
    );
  }
  return { transactionHash };
}

export async function probeSolanaDevnet<TSigner = unknown>(
  options: SolanaDevnetProbeOptions<TSigner>,
): Promise<SolanaDevnetProbeResult> {
  const env = options.env ?? process.env;
  const privateKey = env.SOLANA_PRIVATE_KEY?.trim();
  const rpcUrl = env.SOLANA_RPC_URL?.trim();

  const missing: string[] = [];
  if (!privateKey) {
    missing.push("SOLANA_PRIVATE_KEY");
  }
  if (!rpcUrl) {
    missing.push("SOLANA_RPC_URL");
  }

  if (missing.length > 0) {
    return {
      status: "skipped",
      reason: `Skipped Solana devnet probe: set ${missing.join(" and ")} to enable live devnet burn and recipient checks.`,
    };
  }

  const validators = options.validators ?? solanaAdapterValidators;
  assertChainAdapterConforms(options.adapter, { validators });

  if (
    validators.validateRecipient &&
    !validators.validateRecipient(options.recipient)
  ) {
    const expected = validators.recipientDescription
      ? ` (expected ${validators.recipientDescription})`
      : "";
    throw new ConformanceError(
      "recipient",
      `invalid recipient address: ${options.recipient}${expected}`,
    );
  }

  const signer = await options.createSigner(privateKey as string);
  const counterparty = options.counterpartyChain ?? "arc";

  let recipientCheck: "passed" | "skipped" = "skipped";
  if (options.checkRecipient !== false && options.adapter.assertCanReceive) {
    await options.adapter.assertCanReceive({
      recipient: options.recipient,
      network: "testnet",
      rpcUrl,
    });
    recipientCheck = "passed";
  }

  const burn = assertValidHash(
    "burn",
    await options.adapter.burn({
      from: "solana",
      to: counterparty,
      network: "testnet",
      amountRaw: options.amountRaw,
      recipient: options.recipient,
      maxFeeRaw: options.maxFeeRaw ?? 0n,
      minFinalityThreshold: options.minFinalityThreshold ?? 2000,
      signer,
      rpcUrl,
    }),
    validators,
  );

  let mint: MintReceipt | undefined;
  if (options.message && options.attestation) {
    mint = assertValidHash(
      "mint",
      await options.adapter.mint({
        from: counterparty,
        to: "solana",
        network: "testnet",
        message: options.message,
        attestation: options.attestation,
        signer,
        rpcUrl,
      }),
      validators,
    );
  }

  return {
    status: "passed",
    burn,
    ...(mint ? { mint } : {}),
    recipientCheck,
  };
}
