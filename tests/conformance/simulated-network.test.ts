import { Keypair } from "@stellar/stellar-sdk";
import type { WalletClient } from "viem";
import { describe, expect, it } from "vitest";
import {
  assertChainAdapterConforms,
  assertSettlementDependenciesConform,
  createSimulatedNetwork,
  probeChainAdapter,
} from "../../src/conformance/index.js";
import {
  AttestationNotReadyError,
  SubmissionTimeoutError,
  TransferError,
} from "../../src/errors.js";
import { createSettlementKernel } from "../../src/kernel/kernel.js";
import type { ArcSigner, StellarSigner } from "../../src/types.js";

const ARC_SENDER = "0x1111111111111111111111111111111111111111";
const ARC_RECIPIENT = "0x2222222222222222222222222222222222222222";
const STELLAR_KEYPAIR = Keypair.random();
const STELLAR_RECIPIENT_KEYPAIR = Keypair.random();

const arcSigner: ArcSigner = {
  walletClient: {
    account: { address: ARC_SENDER },
  } as unknown as WalletClient,
};

const arcDestSigner: ArcSigner = {
  walletClient: {
    account: { address: ARC_RECIPIENT },
  } as unknown as WalletClient,
};

const stellarSigner: StellarSigner = {
  publicKey: STELLAR_KEYPAIR.publicKey(),
  keypair: STELLAR_KEYPAIR,
};

const stellarDestSigner: StellarSigner = {
  publicKey: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
  keypair: STELLAR_RECIPIENT_KEYPAIR,
};

describe("createSimulatedNetwork", () => {
  it("completes full transfers in both directions and modes in under one second", async () => {
    const startWallMs = Date.now();
    const sim = createSimulatedNetwork({
      fastTransferFeeBps: 10,
      initialBalances: {
        arc: { [ARC_SENDER]: 100_000_000n },
        stellar: { [STELLAR_KEYPAIR.publicKey()]: 500_000_000n },
      },
    });
    const kernel = createSettlementKernel(sim.dependencies);

    const arcToStellarFast = await kernel.transfer({
      from: "arc",
      to: "stellar",
      amount: "20",
      recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
      speed: "fast",
      network: "testnet",
      signer: arcSigner,
      options: { destinationSigner: stellarDestSigner },
    });

    expect(arcToStellarFast.status).toBe("success");
    expect(arcToStellarFast.transferMode).toBe("fast");
    expect(arcToStellarFast.fee).toBe("0.02");
    expect(sim.ledger.balance("arc", ARC_SENDER)).toBe(80_000_000n);
    expect(
      sim.ledger.balance("stellar", STELLAR_RECIPIENT_KEYPAIR.publicKey()),
    ).toBe(199_800_000n);

    const stellarToArcStandard = await kernel.transfer({
      from: "stellar",
      to: "arc",
      amount: "15",
      recipient: ARC_RECIPIENT,
      speed: "standard",
      network: "testnet",
      signer: stellarSigner,
      options: { destinationSigner: arcDestSigner },
    });

    expect(stellarToArcStandard.status).toBe("success");
    expect(stellarToArcStandard.transferMode).toBe("standard");
    expect(stellarToArcStandard.fee).toBe("0");
    expect(sim.ledger.balance("stellar", STELLAR_KEYPAIR.publicKey())).toBe(
      350_000_000n,
    );
    expect(sim.ledger.balance("arc", ARC_RECIPIENT)).toBe(15_000_000n);
    expect(sim.ledger.burns()).toHaveLength(2);
    expect(sim.ledger.mints()).toHaveLength(2);
    expect(Date.now() - startWallMs).toBeLessThan(1_000);
  });

  it("passes the provider conformance harness and probeChainAdapter for both chains", async () => {
    const sim = createSimulatedNetwork({
      initialBalances: {
        arc: { [ARC_SENDER]: 50_000_000n },
        stellar: { [STELLAR_KEYPAIR.publicKey()]: 500_000_000n },
      },
    });

    expect(() => assertChainAdapterConforms(sim.chains.arc)).not.toThrow();
    expect(() => assertChainAdapterConforms(sim.chains.stellar)).not.toThrow();
    expect(() =>
      assertSettlementDependenciesConform(sim.dependencies),
    ).not.toThrow();

    const burnOnStellar = await sim.chains.stellar.burn({
      from: "stellar",
      to: "arc",
      network: "testnet",
      amountRaw: 10_000_000n,
      recipient: ARC_RECIPIENT,
      maxFeeRaw: 0n,
      minFinalityThreshold: 2000,
      signer: stellarSigner,
    });
    sim.clock.advance(20_000);
    const stellarAtt = await sim.attestations.read({
      source: "stellar",
      transactionHash: burnOnStellar.transactionHash,
      network: "testnet",
    });

    const arcProbe = await probeChainAdapter(sim.chains.arc, {
      network: "testnet",
      amountRaw: 5_000_000n,
      recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
      signer: arcSigner,
      message: stellarAtt.message as `0x${string}`,
      attestation: stellarAtt.attestation as `0x${string}`,
    });
    expect(arcProbe.recipientCheck).toBe("skipped");

    const burnOnArc = await sim.chains.arc.burn({
      from: "arc",
      to: "stellar",
      network: "testnet",
      amountRaw: 5_000_000n,
      recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
      maxFeeRaw: 0n,
      minFinalityThreshold: 2000,
      signer: arcSigner,
    });
    sim.clock.advance(20_000);
    const arcAtt = await sim.attestations.read({
      source: "arc",
      transactionHash: burnOnArc.transactionHash,
      network: "testnet",
    });

    const stellarProbe = await probeChainAdapter(sim.chains.stellar, {
      network: "testnet",
      amountRaw: 10_000_000n,
      recipient: ARC_RECIPIENT,
      signer: stellarSigner,
      message: arcAtt.message as `0x${string}`,
      attestation: arcAtt.attestation as `0x${string}`,
      checkRecipient: false,
    });
    expect(stellarProbe.recipientCheck).toBe("skipped");
  });

  it("supports virtual clock attestation delays, replay protection, and all fault injections", async () => {
    const sim = createSimulatedNetwork({
      autoAdvanceClockOnPoll: false,
      fastAttestationDelayMs: 2_000,
      initialBalances: {
        arc: { [ARC_SENDER]: 100_000_000n },
      },
    });
    const kernel = createSettlementKernel(sim.dependencies);

    sim.faults.failNextRpc("burn", new Error("arc rpc offline"));
    await expect(
      kernel.transfer({
        from: "arc",
        to: "stellar",
        amount: "5",
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        speed: "fast",
        network: "testnet",
        signer: arcSigner,
      }),
    ).rejects.toThrow("arc rpc offline");
    expect(sim.ledger.balance("arc", ARC_SENDER)).toBe(100_000_000n);

    sim.faults.dropNextAttestation();
    await expect(
      kernel.transfer({
        from: "arc",
        to: "stellar",
        amount: "5",
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        speed: "fast",
        network: "testnet",
        signer: arcSigner,
        options: { pollTimeout: 5_000, pollInterval: 1_000 },
      }),
    ).rejects.toMatchObject({
      name: "TransferError",
      code: "ATTESTATION_NOT_READY",
    });

    sim.faults.loseNextResponse("burn");
    let lostBurnHash = "";
    try {
      await sim.chains.arc.burn({
        from: "arc",
        to: "stellar",
        network: "testnet",
        amountRaw: 10_000_000n,
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        maxFeeRaw: 50_000n,
        minFinalityThreshold: 1000,
        signer: arcSigner,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(SubmissionTimeoutError);
      lostBurnHash = (err as SubmissionTimeoutError).hash;
    }
    expect(lostBurnHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(
      sim.ledger.burns().some((b) => b.transactionHash === lostBurnHash),
    ).toBe(true);

    const earlyRead = await sim.attestations.read({
      source: "arc",
      transactionHash: lostBurnHash,
      network: "testnet",
    });
    expect(earlyRead.status).toBe("pending_confirmations");
    expect(earlyRead.attestation).toBeNull();

    sim.clock.advance(2_000);
    const resolved = await kernel.resolveBurn({
      from: "arc",
      burnTxHash: lostBurnHash,
      network: "testnet",
    });
    expect(resolved.forwardRecipient).toBe(
      STELLAR_RECIPIENT_KEYPAIR.publicKey(),
    );

    sim.faults.revertNextMint("soroban resource limit exceeded");
    await expect(
      kernel.completeMint({
        from: "arc",
        to: "stellar",
        burnTxHash: lostBurnHash,
        network: "testnet",
        signer: stellarDestSigner,
      }),
    ).rejects.toThrow("soroban resource limit exceeded");

    sim.faults.loseNextResponse("mint");
    await expect(
      sim.chains.stellar.mint({
        from: "arc",
        to: "stellar",
        network: "testnet",
        message: earlyRead.message as `0x${string}`,
        attestation: resolved.attestation as `0x${string}`,
        signer: stellarDestSigner,
      }),
    ).rejects.toBeInstanceOf(SubmissionTimeoutError);

    expect(
      sim.ledger.balance("stellar", STELLAR_RECIPIENT_KEYPAIR.publicKey()),
    ).toBe(99_900_000n);

    await expect(
      kernel.completeMint({
        from: "arc",
        to: "stellar",
        burnTxHash: lostBurnHash,
        network: "testnet",
        signer: stellarDestSigner,
      }),
    ).rejects.toThrow(/nonce already minted/);
  });

  it("validates configuration bounds, funding, recipient readiness, and invalid messages", async () => {
    expect(() =>
      createSimulatedNetwork({ fastTransferFeeBps: 10_000 }),
    ).toThrow(RangeError);
    expect(() =>
      createSimulatedNetwork({ fastAttestationDelayMs: -1 }),
    ).toThrow(RangeError);

    const sim = createSimulatedNetwork();
    expect(() => sim.clock.advance(-5)).toThrow(RangeError);
    expect(() => sim.clock.set(Number.NaN)).toThrow(RangeError);
    expect(sim.clock.set(1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(() => sim.ledger.fund("arc", ARC_SENDER, -1n)).toThrow(RangeError);

    sim.ledger.fund("arc", ARC_SENDER, 1_000_000n);
    expect(sim.ledger.balance("arc", ARC_SENDER)).toBe(1_000_000n);

    sim.ledger.setRecipientReady(
      "stellar",
      STELLAR_RECIPIENT_KEYPAIR.publicKey(),
      false,
    );
    await expect(
      sim.chains.stellar.assertCanReceive?.({
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        network: "testnet",
      }),
    ).rejects.toThrow(/not ready to receive/);

    sim.ledger.setRecipientReady(
      "stellar",
      STELLAR_RECIPIENT_KEYPAIR.publicKey(),
      true,
    );
    await expect(
      sim.chains.stellar.assertCanReceive?.({
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        network: "testnet",
      }),
    ).resolves.toBeUndefined();

    await expect(
      sim.attestations.read({
        source: "arc",
        transactionHash: "0xmissing",
        network: "testnet",
      }),
    ).rejects.toBeInstanceOf(AttestationNotReadyError);

    await expect(
      sim.chains.arc.burn({
        from: "arc",
        to: "stellar",
        network: "testnet",
        amountRaw: 5_000_000n,
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        maxFeeRaw: 0n,
        minFinalityThreshold: 1000,
        signer: arcSigner,
      }),
    ).rejects.toThrow(/Insufficient arc USDC balance/);

    await expect(
      sim.chains.arc.burn({
        from: "arc",
        to: "stellar",
        network: "testnet",
        amountRaw: 0n,
        recipient: STELLAR_RECIPIENT_KEYPAIR.publicKey(),
        maxFeeRaw: 0n,
        minFinalityThreshold: 1000,
        signer: arcSigner,
      }),
    ).rejects.toThrow(RangeError);

    await expect(
      sim.chains.arc.mint({
        from: "stellar",
        to: "arc",
        network: "testnet",
        message: "0x00",
        attestation: "0x00",
        signer: arcDestSigner,
      }),
    ).rejects.toThrow(/Invalid CCTP attestation/);

    sim.faults.failNextRpc("fee");
    sim.faults.clear();
    expect(
      await sim.fees.fastTransferFeeBps({
        from: "arc",
        to: "stellar",
        network: "testnet",
      }),
    ).toBe(10);
    expect(TransferError).toBeDefined();
  });
});
