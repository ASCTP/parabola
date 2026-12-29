import { describe, expect, it, vi } from "vitest";
import {
  ConformanceError,
  type ConformanceChainAdapter,
  arcAdapterValidators,
  assertChainAdapterConforms,
  assertSettlementDependenciesConform,
  createAllowedChainsValidator,
  isEvmAddress,
  isEvmTransactionHash,
  isNonEmptyString,
  isSolanaAddress,
  isSolanaTransactionSignature,
  isStellarAddress,
  isStellarTransactionHash,
  probeChainAdapter,
  probeSolanaDevnet,
  runChainAdapterTestKit,
  solanaAdapterValidators,
  stellarAdapterValidators,
} from "../../src/conformance/index.js";
import {
  ARC_SIGNER,
  STELLAR_SIGNER,
  fakeChainAdapter,
} from "../helpers/fake-chain-adapter.js";

const EVM_ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const EVM_TX_HASH = `0x${"a".repeat(64)}`;
const STELLAR_ADDRESS =
  "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";
const STELLAR_TX_HASH = "b".repeat(64);
const SOLANA_ADDRESS = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const SOLANA_BURN_SIGNATURE =
  "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SOLANA_MINT_SIGNATURE =
  "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM23wX6n8d3vN6k5Z4g7h8j9k2m3n4p5q6r7s8t9u2v3w4x";

interface FakeSolanaSigner {
  publicKey: string;
}

const SOLANA_SIGNER: FakeSolanaSigner = {
  publicKey: SOLANA_ADDRESS,
};

function fakeSolanaAdapter(
  overrides: Partial<ConformanceChainAdapter<"solana", FakeSolanaSigner>> = {},
): ConformanceChainAdapter<"solana", FakeSolanaSigner> {
  return {
    chain: "solana",
    async burn() {
      return { transactionHash: SOLANA_BURN_SIGNATURE };
    },
    async mint() {
      return { transactionHash: SOLANA_MINT_SIGNATURE };
    },
    async assertCanReceive() {},
    ...overrides,
  };
}

describe("adapter format validators", () => {
  it("validates EVM, Stellar, and Solana addresses and transaction hashes", () => {
    expect(isNonEmptyString("ok")).toBe(true);
    expect(isNonEmptyString("   ")).toBe(false);

    expect(isEvmAddress(EVM_ADDRESS)).toBe(true);
    expect(isEvmAddress(SOLANA_ADDRESS)).toBe(false);
    expect(isEvmTransactionHash(EVM_TX_HASH)).toBe(true);
    expect(isEvmTransactionHash(SOLANA_BURN_SIGNATURE)).toBe(false);

    expect(isStellarAddress(STELLAR_ADDRESS)).toBe(true);
    expect(isStellarAddress(SOLANA_ADDRESS)).toBe(false);
    expect(isStellarTransactionHash(STELLAR_TX_HASH)).toBe(true);
    expect(isStellarTransactionHash(EVM_TX_HASH)).toBe(false);

    expect(isSolanaAddress(SOLANA_ADDRESS)).toBe(true);
    expect(isSolanaAddress(EVM_ADDRESS)).toBe(false);
    expect(isSolanaTransactionSignature(SOLANA_BURN_SIGNATURE)).toBe(true);
    expect(isSolanaTransactionSignature(EVM_TX_HASH)).toBe(false);

    const allowThree = createAllowedChainsValidator([
      "arc",
      "stellar",
      "solana",
    ]);
    expect(allowThree("solana")).toBe(true);
    expect(allowThree("base")).toBe(false);
  });
});

describe("Solana conformance and configurable validators", () => {
  it("accepts a Solana adapter in the static harness with no network access", () => {
    expect(() =>
      assertChainAdapterConforms(fakeSolanaAdapter(), {
        validators: solanaAdapterValidators,
      }),
    ).not.toThrow();
  });

  it("rejects an adapter whose chain fails the configured validator", () => {
    expect(() =>
      assertChainAdapterConforms(fakeChainAdapter("arc"), {
        validators: solanaAdapterValidators,
      }),
    ).toThrow(/expected "solana", received arc/);
  });

  it("validates recipient and transaction hash formats during probeChainAdapter", async () => {
    const adapter = fakeSolanaAdapter();
    const result = await probeChainAdapter(adapter, {
      network: "testnet",
      amountRaw: 1_000_000n,
      recipient: SOLANA_ADDRESS,
      signer: SOLANA_SIGNER,
      message: "0xmessage",
      attestation: "0xattestation",
      counterpartyChain: "arc",
      validators: solanaAdapterValidators,
    });

    expect(result).toEqual({
      burn: { transactionHash: SOLANA_BURN_SIGNATURE },
      mint: { transactionHash: SOLANA_MINT_SIGNATURE },
      recipientCheck: "passed",
    });
  });

  it("rejects an invalid recipient address when validateRecipient is configured", async () => {
    await expect(
      probeChainAdapter(fakeSolanaAdapter(), {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: EVM_ADDRESS,
        signer: SOLANA_SIGNER,
        message: "0xmessage",
        attestation: "0xattestation",
        validators: solanaAdapterValidators,
      }),
    ).rejects.toMatchObject({
      name: "ConformanceError",
      check: "recipient",
    });
  });

  it("rejects an EVM-shaped transaction hash when Solana validators are configured", async () => {
    const adapter = fakeSolanaAdapter({
      async burn() {
        return { transactionHash: EVM_TX_HASH };
      },
    });

    await expect(
      probeChainAdapter(adapter, {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: SOLANA_ADDRESS,
        signer: SOLANA_SIGNER,
        message: "0xmessage",
        attestation: "0xattestation",
        validators: solanaAdapterValidators,
      }),
    ).rejects.toThrow(/burn returned an invalid transaction hash/);
  });

  it("validates custom requiredChains in assertSettlementDependenciesConform", () => {
    const dependencies = {
      chains: {
        arc: fakeChainAdapter("arc"),
        stellar: fakeChainAdapter("stellar"),
        solana: fakeSolanaAdapter(),
      },
      attestations: {
        async read() {
          return {
            attestation: null,
            message: null,
            status: "pending_confirmations" as const,
          };
        },
        async poll() {
          return {
            attestation: null,
            message: null,
            status: "pending_confirmations" as const,
          };
        },
      },
      fees: {
        async fastTransferFeeBps() {
          return 0;
        },
      },
    };

    expect(() =>
      assertSettlementDependenciesConform(dependencies, {
        requiredChains: ["arc", "stellar", "solana"],
        validatorsByChain: {
          arc: arcAdapterValidators,
          stellar: stellarAdapterValidators,
          solana: solanaAdapterValidators,
        },
      }),
    ).not.toThrow();
  });
});

describe("shared chain adapter test kit", () => {
  it("verifies a Solana adapter end-to-end with no network access", async () => {
    const report = await runChainAdapterTestKit({
      adapter: fakeSolanaAdapter(),
      validators: solanaAdapterValidators,
      probe: {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: SOLANA_ADDRESS,
        signer: SOLANA_SIGNER,
        message: "0xmessage",
        attestation: "0xattestation",
        counterpartyChain: "arc",
      },
    });

    expect(report).toEqual({
      chain: "solana",
      staticCheck: "passed",
      requestImmutability: "passed",
      probe: {
        burn: { transactionHash: SOLANA_BURN_SIGNATURE },
        mint: { transactionHash: SOLANA_MINT_SIGNATURE },
        recipientCheck: "passed",
      },
    });
  });

  it("verifies Arc and Stellar adapters with their preset validators", async () => {
    const arcAdapter = {
      ...fakeChainAdapter("arc"),
      async burn() {
        return { transactionHash: EVM_TX_HASH };
      },
      async mint() {
        return { transactionHash: EVM_TX_HASH };
      },
    };
    const stellarAdapter = {
      ...fakeChainAdapter("stellar"),
      async burn() {
        return { transactionHash: STELLAR_TX_HASH };
      },
      async mint() {
        return { transactionHash: STELLAR_TX_HASH };
      },
    };

    const arcReport = await runChainAdapterTestKit({
      adapter: arcAdapter,
      validators: arcAdapterValidators,
      probe: {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: EVM_ADDRESS,
        signer: ARC_SIGNER,
        message: "0xmessage",
        attestation: "0xattestation",
      },
    });
    const stellarReport = await runChainAdapterTestKit({
      adapter: stellarAdapter,
      validators: stellarAdapterValidators,
      probe: {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: STELLAR_ADDRESS,
        signer: STELLAR_SIGNER,
        message: "0xmessage",
        attestation: "0xattestation",
      },
    });

    expect(arcReport.staticCheck).toBe("passed");
    expect(stellarReport.staticCheck).toBe("passed");
  });

  it("fails when an adapter mutates its burn request object", async () => {
    const mutatingAdapter = fakeSolanaAdapter({
      async burn(request) {
        (request as { recipient: string }).recipient = "mutated";
        return { transactionHash: SOLANA_BURN_SIGNATURE };
      },
    });

    await expect(
      runChainAdapterTestKit({
        adapter: mutatingAdapter,
        validators: solanaAdapterValidators,
        probe: {
          network: "testnet",
          amountRaw: 1_000_000n,
          recipient: SOLANA_ADDRESS,
          signer: SOLANA_SIGNER,
          message: "0xmessage",
          attestation: "0xattestation",
        },
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe("Solana devnet live probe", () => {
  it("skips with a clear message when credentials are not set", async () => {
    const createSigner = vi.fn(() => SOLANA_SIGNER);
    const result = await probeSolanaDevnet({
      adapter: fakeSolanaAdapter(),
      createSigner,
      recipient: EVM_ADDRESS,
      amountRaw: 1_000_000n,
      env: {},
    });

    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.reason).toContain("SOLANA_PRIVATE_KEY");
      expect(result.reason).toContain("SOLANA_RPC_URL");
    }
    expect(createSigner).not.toHaveBeenCalled();
  });

  it("skips when only SOLANA_PRIVATE_KEY is set", async () => {
    const result = await probeSolanaDevnet({
      adapter: fakeSolanaAdapter(),
      createSigner: () => SOLANA_SIGNER,
      recipient: EVM_ADDRESS,
      amountRaw: 1_000_000n,
      env: { SOLANA_PRIVATE_KEY: "test-key" },
    });

    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.reason).toContain("SOLANA_RPC_URL");
      expect(result.reason).not.toContain("SOLANA_PRIVATE_KEY");
    }
  });

  it("runs burn and recipient check when SOLANA_PRIVATE_KEY and SOLANA_RPC_URL are set", async () => {
    const burnSpy = vi.fn(async () => ({
      transactionHash: SOLANA_BURN_SIGNATURE,
    }));
    const receiveSpy = vi.fn(async () => {});
    const adapter = fakeSolanaAdapter({
      burn: burnSpy,
      assertCanReceive: receiveSpy,
    });

    const result = await probeSolanaDevnet({
      adapter,
      createSigner: () => SOLANA_SIGNER,
      recipient: SOLANA_ADDRESS,
      amountRaw: 1_000_000n,
      env: {
        SOLANA_PRIVATE_KEY: "test-secret",
        SOLANA_RPC_URL: "https://api.devnet.solana.com",
      },
    });

    expect(result).toEqual({
      status: "passed",
      burn: { transactionHash: SOLANA_BURN_SIGNATURE },
      recipientCheck: "passed",
    });
    expect(receiveSpy).toHaveBeenCalledWith({
      recipient: SOLANA_ADDRESS,
      network: "testnet",
      rpcUrl: "https://api.devnet.solana.com",
    });
    expect(burnSpy).toHaveBeenCalledTimes(1);
  });

  it("runs mint when message and attestation are provided", async () => {
    const result = await probeSolanaDevnet({
      adapter: fakeSolanaAdapter(),
      createSigner: () => SOLANA_SIGNER,
      recipient: SOLANA_ADDRESS,
      amountRaw: 1_000_000n,
      message: "0xmessage",
      attestation: "0xattestation",
      env: {
        SOLANA_PRIVATE_KEY: "test-secret",
        SOLANA_RPC_URL: "https://api.devnet.solana.com",
      },
    });

    expect(result).toEqual({
      status: "passed",
      burn: { transactionHash: SOLANA_BURN_SIGNATURE },
      mint: { transactionHash: SOLANA_MINT_SIGNATURE },
      recipientCheck: "passed",
    });
  });

  it("rejects an invalid burn signature in the devnet probe", async () => {
    const adapter = fakeSolanaAdapter({
      async burn() {
        return { transactionHash: "not-a-solana-signature" };
      },
    });

    await expect(
      probeSolanaDevnet({
        adapter,
        createSigner: () => SOLANA_SIGNER,
        recipient: SOLANA_ADDRESS,
        amountRaw: 1_000_000n,
        env: {
          SOLANA_PRIVATE_KEY: "test-secret",
          SOLANA_RPC_URL: "https://api.devnet.solana.com",
        },
      }),
    ).rejects.toThrow(ConformanceError);
  });
});
