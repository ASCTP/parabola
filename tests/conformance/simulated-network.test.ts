import { describe, expect, it } from "vitest";
import {
  assertChainAdapterConforms,
  assertSettlementDependenciesConform,
  probeChainAdapter,
} from "../../src/conformance/chain-adapter.js";
import { createSimulatedNetwork } from "../../src/conformance/simulated-network.js";
import {
  isStellarTransactionHash,
  stellarAdapterValidators,
} from "../../src/conformance/validators.js";
import { AttestationNotReadyError } from "../../src/errors.js";
import { createSettlementKernel } from "../../src/kernel/kernel.js";
import type { ArcSigner, StellarSigner } from "../../src/types.js";
import { buildBurnMessage } from "../helpers/cctp-message.js";

const ARC_SENDER = "0x00000000000000000000000000000000000000aa";
const STELLAR_ADDR = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

const arcSigner = {
  walletClient: {
    account: { address: ARC_SENDER },
  },
} as unknown as ArcSigner;

const stellarSigner = {
  publicKey: STELLAR_ADDR,
  signTransaction: async (xdr: string) => xdr,
} as unknown as StellarSigner;

describe("createSimulatedNetwork", () => {
  it("passes the provider conformance harness for every adapter", async () => {
    const sim = createSimulatedNetwork();

    expect(() =>
      assertSettlementDependenciesConform(sim.dependencies),
    ).not.toThrow();
    expect(() =>
      assertChainAdapterConforms(sim.dependencies.chains.arc),
    ).not.toThrow();
    expect(() =>
      assertChainAdapterConforms(sim.dependencies.chains.stellar),
    ).not.toThrow();

    const arcProbe = await probeChainAdapter(sim.dependencies.chains.arc, {
      network: "testnet",
      amountRaw: 1_000_000n,
      recipient: STELLAR_ADDR,
      signer: arcSigner,
      message: buildBurnMessage({ forwardRecipient: STELLAR_ADDR }),
      attestation: `0x${"11".repeat(65)}`,
    });
    // The burn settles on Arc (0x-prefixed); the mint settles on the Stellar
    // destination named in the message (unprefixed).
    expect(arcProbe.burn.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(arcProbe.mint.transactionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(arcProbe.recipientCheck).toBe("passed");

    const sim2 = createSimulatedNetwork();
    const stellarProbe = await probeChainAdapter(
      sim2.dependencies.chains.stellar,
      {
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: ARC_SENDER,
        signer: stellarSigner,
        message: buildBurnMessage({ forwardRecipient: STELLAR_ADDR }),
        attestation: `0x${"22".repeat(65)}`,
      },
    );
    expect(stellarProbe.burn.transactionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stellarProbe.mint.transactionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("emits Stellar hashes that pass the Stellar adapter validators", async () => {
    const sim = createSimulatedNetwork();
    const stellar = sim.dependencies.chains.stellar;

    expect(() =>
      assertChainAdapterConforms(stellar, {
        validators: stellarAdapterValidators,
      }),
    ).not.toThrow();

    const probe = await probeChainAdapter(stellar, {
      network: "testnet",
      amountRaw: 1_000_000n,
      recipient: STELLAR_ADDR,
      signer: stellarSigner,
      message: buildBurnMessage({ forwardRecipient: STELLAR_ADDR }),
      attestation: `0x${"33".repeat(65)}`,
      validators: stellarAdapterValidators,
    });
    expect(isStellarTransactionHash(probe.burn.transactionHash)).toBe(true);
    expect(isStellarTransactionHash(probe.mint.transactionHash)).toBe(true);
    expect(probe.burn.transactionHash.startsWith("0x")).toBe(false);

    const [burn] = sim.listBurns();
    expect(burn?.burnTxHash).toBe(probe.burn.transactionHash);
    expect(isStellarTransactionHash(burn?.burnTxHash ?? "")).toBe(true);
  });

  it("runs full transfers in both directions under 1 second with balances, fees, and replay protection", async () => {
    const started = Date.now();
    const sim = createSimulatedNetwork({
      fastAttestationDelayMs: 2_000,
      standardAttestationDelayMs: 15_000,
      fastFeeBps: 10, // 0.10%
      balances: {
        arc: { [ARC_SENDER]: 10_000_000n }, // 10 USDC (6 dec)
        stellar: { [STELLAR_ADDR]: 50_000_000n }, // 5 USDC (7 dec)
      },
    });
    const kernel = createSettlementKernel(sim.dependencies);

    // 1. Arc -> Stellar (fast mode)
    const arcToStellar = await kernel.transfer({
      from: "arc",
      to: "stellar",
      amount: "2.00",
      recipient: STELLAR_ADDR,
      speed: "fast",
      network: "testnet",
      signer: arcSigner,
      options: { destinationSigner: stellarSigner },
    });
    expect(arcToStellar.status).toBe("success");
    expect(sim.getBalance("arc", ARC_SENDER)).toBe(8_000_000n);
    // 2_000_000 raw minus 0.10% fee (2_000) = 1_998_000 credited on stellar ledger
    expect(sim.getBalance("stellar", STELLAR_ADDR)).toBe(51_998_000n);
    expect(sim.isNonceUsed("stellar", 1n)).toBe(true);

    // Replay protection: minting the same message again must throw
    const firstBurn = sim.listBurns()[0];
    expect(firstBurn).toBeDefined();
    await expect(
      sim.dependencies.chains.stellar.mint({
        from: "arc",
        to: "stellar",
        network: "testnet",
        message: firstBurn?.message as `0x${string}`,
        attestation: firstBurn?.attestation as `0x${string}`,
        signer: stellarSigner,
      }),
    ).rejects.toThrow(/nonce 1 already used/);

    // 2. Stellar -> Arc (standard mode, 0 fee)
    const stellarToArc = await kernel.transfer({
      from: "stellar",
      to: "arc",
      amount: "1.00",
      recipient: ARC_SENDER,
      speed: "standard",
      network: "testnet",
      signer: stellarSigner,
      options: { destinationSigner: arcSigner },
    });
    expect(stellarToArc.status).toBe("success");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("advances virtual clock without sleeping and models attestation delay", async () => {
    const sim = createSimulatedNetwork({
      initialTimeMs: 100_000,
      fastAttestationDelayMs: 5_000,
      autoAdvancePoll: false,
    });

    const burn = await sim.dependencies.chains.arc.burn({
      from: "arc",
      to: "stellar",
      network: "testnet",
      amountRaw: 1_000_000n,
      recipient: STELLAR_ADDR,
      maxFeeRaw: 1_000n,
      minFinalityThreshold: 1000,
      signer: arcSigner,
    });

    const early = await sim.dependencies.attestations.read({
      source: "arc",
      transactionHash: burn.transactionHash,
      network: "testnet",
    });
    expect(early.status).toBe("pending_confirmations");
    expect(early.attestation).toBeNull();

    sim.clock.advance(5_000);
    expect(sim.clock.now()).toBe(105_000);

    const ready = await sim.dependencies.attestations.read({
      source: "arc",
      transactionHash: burn.transactionHash,
      network: "testnet",
    });
    expect(ready.status).toBe("complete");
    expect(ready.attestation).toMatch(/^0x/);
  });

  it("reproduces every fault type deterministically", async () => {
    const sim = createSimulatedNetwork({
      fastAttestationDelayMs: 500,
      balances: { arc: { [ARC_SENDER]: 10_000_000n } },
    });

    // 1. rpc_error on burn
    sim.faults.injectNext({
      type: "rpc_error",
      chain: "arc",
      operation: "burn",
      message: "injected rpc failure",
    });
    await expect(
      sim.dependencies.chains.arc.burn({
        from: "arc",
        to: "stellar",
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: STELLAR_ADDR,
        maxFeeRaw: 0n,
        minFinalityThreshold: 1000,
        signer: arcSigner,
      }),
    ).rejects.toThrow("injected rpc failure");
    expect(sim.getBalance("arc", ARC_SENDER)).toBe(10_000_000n);

    // 2. lost_response_after_submit on burn (burn succeeds on ledger, call throws)
    sim.faults.injectNext({
      type: "lost_response_after_submit",
      chain: "arc",
      operation: "burn",
    });
    await expect(
      sim.dependencies.chains.arc.burn({
        from: "arc",
        to: "stellar",
        network: "testnet",
        amountRaw: 1_000_000n,
        recipient: STELLAR_ADDR,
        maxFeeRaw: 0n,
        minFinalityThreshold: 1000,
        signer: arcSigner,
      }),
    ).rejects.toThrow(/lost response/);
    expect(sim.getBalance("arc", ARC_SENDER)).toBe(9_000_000n);
    expect(sim.listBurns()).toHaveLength(1);

    const burn = sim.listBurns()[0];
    expect(burn).toBeDefined();

    // 3. attestation_never_arrives -> poll times out with AttestationNotReadyError
    sim.faults.setAttestationNeverArrives(burn?.burnTxHash as string);
    await expect(
      sim.dependencies.attestations.poll({
        source: "arc",
        transactionHash: burn?.burnTxHash as string,
        network: "testnet",
        pollInterval: 100,
        pollTimeout: 500,
      }),
    ).rejects.toBeInstanceOf(AttestationNotReadyError);

    // Clear faults -> attestation arrives
    sim.faults.clearFaults();
    const attested = await sim.dependencies.attestations.poll({
      source: "arc",
      transactionHash: burn?.burnTxHash as string,
      network: "testnet",
    });
    expect(attested.status).toBe("complete");

    // 4. mint_revert -> reverts without consuming nonce
    sim.faults.injectNext({
      type: "mint_revert",
      chain: "stellar",
      operation: "mint",
    });
    await expect(
      sim.dependencies.chains.stellar.mint({
        from: "arc",
        to: "stellar",
        network: "testnet",
        message: attested.message as `0x${string}`,
        attestation: attested.attestation as `0x${string}`,
        signer: stellarSigner,
      }),
    ).rejects.toThrow(/mint revert/);
    expect(sim.isNonceUsed("stellar", 1n)).toBe(false);

    // Retry mint succeeds after revert
    const mintReceipt = await sim.dependencies.chains.stellar.mint({
      from: "arc",
      to: "stellar",
      network: "testnet",
      message: attested.message as `0x${string}`,
      attestation: attested.attestation as `0x${string}`,
      signer: stellarSigner,
    });
    expect(mintReceipt.transactionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sim.isNonceUsed("stellar", 1n)).toBe(true);
  });
});
