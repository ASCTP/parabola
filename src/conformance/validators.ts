export interface ChainAdapterValidators {
  /** Validates the adapter's `chain` identifier. */
  validateChain?: (chain: string) => boolean;
  /** Human-readable description of expected chain IDs for error messages. */
  chainDescription?: string;
  /** Validates burn and mint receipt transaction hashes or signatures. */
  validateTransactionHash?: (hash: string) => boolean;
  /** Human-readable description of expected transaction hashes for error messages. */
  transactionHashDescription?: string;
  /** Validates recipient addresses passed to probes and recipient checks. */
  validateRecipient?: (recipient: string) => boolean;
  /** Human-readable description of expected recipient addresses for error messages. */
  recipientDescription?: string;
}

const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const STELLAR_ADDRESS_PATTERN = /^G[A-Z2-7]{55}$/;
const STELLAR_TX_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;
const SOLANA_ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_TX_SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

export function isNonEmptyString(value: string): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function isEvmAddress(address: string): boolean {
  return EVM_ADDRESS_PATTERN.test(address);
}

export function isEvmTransactionHash(hash: string): boolean {
  return EVM_TX_HASH_PATTERN.test(hash);
}

export function isStellarAddress(address: string): boolean {
  return STELLAR_ADDRESS_PATTERN.test(address);
}

export function isStellarTransactionHash(hash: string): boolean {
  return STELLAR_TX_HASH_PATTERN.test(hash);
}

export function isSolanaAddress(address: string): boolean {
  return SOLANA_ADDRESS_PATTERN.test(address);
}

export function isSolanaTransactionSignature(signature: string): boolean {
  return SOLANA_TX_SIGNATURE_PATTERN.test(signature);
}

export function createAllowedChainsValidator(
  chains: readonly string[],
): (chain: string) => boolean {
  const allowed = new Set(chains);
  return (chain: string) => allowed.has(chain);
}

export const arcAdapterValidators: ChainAdapterValidators = {
  validateChain: createAllowedChainsValidator(["arc"]),
  chainDescription: '"arc"',
  validateTransactionHash: isEvmTransactionHash,
  transactionHashDescription: "a 0x-prefixed 64-character hex transaction hash",
  validateRecipient: isEvmAddress,
  recipientDescription: "a 0x-prefixed 40-character EVM address",
};

export const stellarAdapterValidators: ChainAdapterValidators = {
  validateChain: createAllowedChainsValidator(["stellar"]),
  chainDescription: '"stellar"',
  validateTransactionHash: isStellarTransactionHash,
  transactionHashDescription: "a 64-character hex transaction hash",
  validateRecipient: isStellarAddress,
  recipientDescription: "a Stellar G-address",
};

export const solanaAdapterValidators: ChainAdapterValidators = {
  validateChain: createAllowedChainsValidator(["solana"]),
  chainDescription: '"solana"',
  validateTransactionHash: isSolanaTransactionSignature,
  transactionHashDescription: "a base58 Solana transaction signature",
  validateRecipient: isSolanaAddress,
  recipientDescription: "a base58 Solana public key",
};
