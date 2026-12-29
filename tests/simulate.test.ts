import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import type {
  AttestationAdapter,
  ChainAdapter,
  FeeAdapter,
  SettlementDependencies,
} from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import type {
  ArcSigner,
  ChainId,
  SimulateTransferParams,
  SimulationCheckName,
  StellarSigner,
  TransferParams,
} from "../src/types.js";

const ARC_SOURCE = "0x1111111111111111111111111111111111111111";
const ARC_RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const STELLAR_SOURCE =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const STELLAR_RECIPIENT =
  "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";

function makeSpiedArcSigner(address = ARC_SOURCE) {
  const writeContract = vi.fn(() => {
    throw new Error("writeContract must never be called during simulation");
  });
  const sendTransaction = vi.fn(() => {
    throw new Error("sendTransaction must never be called during simulation");
  });
  const signTransaction = vi.fn(() => {
    throw new Error("signTransaction must never be called during simulation");
  });
  const signMessage = vi.fn(() => {
    throw new Error("signMessage must never be called during simulation");
  });
  const signTypedData = vi.fn(() => {
    throw new Error("signTypedData must never be called during simulation");
  });
  const request = vi.fn(() => {
    throw new Error("request must never be called during simulation");
  });
  const accountSignTransaction = vi.fn(() => {
    throw new Error(
      "account.signTransaction must never be called during simulation",
    );
  });
  const accountSignMessage = vi.fn(() => {
    throw new Error(
      "account.signMessage must never be called during simulation",
    );
  });
  const accountSignTypedData = vi.fn(() => {
    throw new Error(
      "account.signTypedData must never be called during simulation",
    );
  });

  const signer: ArcSigner = {
    walletClient: {
      account: {
        address,
        signTransaction: accountSignTransaction,
        signMessage: accountSignMessage,
        signTypedData: accountSignTypedData,
      },
      writeContract,
      sendTransaction,
      signTransaction,
      signMessage,
      signTypedData,
      request,
    } as unknown as ArcSigner["walletClient"],
  };

  return {
    signer,
    spies: [
      writeContract,
      sendTransaction,
      signTransaction,
      signMessage,
      signTypedData,
      request,
      accountSignTransaction,
      accountSignMessage,
      accountSignTypedData,
    ],
  };
}

function makeSpiedStellarSigner() {
  const keypair = Keypair.random();
  const signSpy = vi.spyOn(keypair, "sign");
  const signDecoratedSpy = vi.spyOn(keypair, "signDecorated");
  const signTransaction = vi.fn(async () => {
    throw new Error("signTransaction must never be called during simulation");
  });
  const signer: StellarSigner = {
    publicKey: keypair.publicKey(),
    keypair,
    signTransaction,
  };
  return {
    signer,
    spies: [signSpy, signDecoratedSpy, signTransaction],
  };
}

interface HarnessOverrides {
  arcBalance?: bigint;
  arcAllowance?: bigint;
  stellarBalance?: bigint;
  stellarAllowance?: bigint;
  feeBps?: number;
  stellarCanReceive?: () => Promise<void>;
  arcCanReceive?: () => Promise<void>;
  checkReachable?: AttestationAdapter["checkReachable"];
  omitBalanceAdapter?: ChainId;
  omitAllowanceAdapter?: ChainId;
  omitStellarRecipientCheck?: boolean;
}

function createHarness(overrides: HarnessOverrides = {}) {
  const arcBurn = vi.fn();
  const arcMint = vi.fn();
  const stellarBurn = vi.fn();
  const stellarMint = vi.fn();
  const arcGetBalance = vi.fn(async () => overrides.arcBalance ?? 100_000_000n);
  const arcGetAllowance = vi.fn(
    async () => overrides.arcAllowance ?? 50_000_000n,
  );
  const stellarGetBalance = vi.fn(
    async () => overrides.stellarBalance ?? 1_000_000_000n,
  );
  const stellarGetAllowance = vi.fn(
    async () => overrides.stellarAllowance ?? 500_000_000n,
  );
  const stellarAssertCanReceive = vi.fn(
    overrides.stellarCanReceive ?? (async () => undefined),
  );
  const fastTransferFeeBps = vi.fn(async () => overrides.feeBps ?? 1);

  const arc: ChainAdapter = {
    chain: "arc",
    burn: arcBurn,
    mint: arcMint,
    ...(overrides.arcCanReceive
      ? { assertCanReceive: vi.fn(overrides.arcCanReceive) }
      : {}),
    ...(overrides.omitBalanceAdapter === "arc"
      ? {}
      : { getUsdcBalance: arcGetBalance }),
    ...(overrides.omitAllowanceAdapter === "arc"
      ? {}
      : { getUsdcAllowance: arcGetAllowance }),
  };

  const stellar: ChainAdapter = {
    chain: "stellar",
    burn: stellarBurn,
    mint: stellarMint,
    ...(overrides.omitStellarRecipientCheck
      ? {}
      : { assertCanReceive: stellarAssertCanReceive }),
    ...(overrides.omitBalanceAdapter === "stellar"
      ? {}
      : { getUsdcBalance: stellarGetBalance }),
    ...(overrides.omitAllowanceAdapter === "stellar"
      ? {}
      : { getUsdcAllowance: stellarGetAllowance }),
  };

  const attestations: AttestationAdapter = {
    read: vi.fn(),
    poll: vi.fn(),
    ...(overrides.checkReachable
      ? { checkReachable: overrides.checkReachable }
      : {}),
  };

  const fees: FeeAdapter = {
    fastTransferFeeBps,
  };

  const deps: SettlementDependencies = {
    chains: { arc, stellar },
    attestations,
    fees,
  };

  return {
    deps,
    kernel: createSettlementKernel(deps),
    mocks: {
      arcBurn,
      arcMint,
      stellarBurn,
      stellarMint,
      arcGetBalance,
      arcGetAllowance,
      stellarGetBalance,
      stellarGetAllowance,
      stellarAssertCanReceive,
      fastTransferFeeBps,
    },
  };
}

function checkByName(
  report: Awaited<
    ReturnType<ReturnType<typeof createSettlementKernel>["simulateTransfer"]>
  >,
  name: SimulationCheckName,
) {
  const check = report.checks.find((entry) => entry.name === name);
  if (!check) {
    throw new Error(`Missing check ${name}`);
  }
  return check;
}

describe("simulateTransfer", () => {
  it("passes every check for a ready Arc -> Stellar fast transfer without invoking any signer method", async () => {
    const { kernel, mocks } = createHarness({
      arcBalance: 25_000_000n, // 25 USDC
      arcAllowance: 25_000_000n,
      feeBps: 10, // 0.1% -> 0.01 USDC on 10 USDC
    });
    const arcSource = makeSpiedArcSigner();
    const stellarDest = makeSpiedStellarSigner();

    const params: TransferParams = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_RECIPIENT,
      speed: "fast",
      network: "testnet",
      signer: arcSource.signer,
      options: {
        maxFee: "0.05",
        destinationSigner: stellarDest.signer,
        arcRpcUrl: "https://arc.example/rpc",
        stellarRpcUrl: "https://stellar.example/rpc",
      },
    };

    const report = await kernel.simulateTransfer(params);

    expect(report.ok).toBe(true);
    expect(report.from).toBe("arc");
    expect(report.to).toBe("stellar");
    expect(report.network).toBe("testnet");
    expect(report.transferMode).toBe("fast");
    expect(report.fee).toBe("0.01");
    expect(report.minFinalityThreshold).toBe(1000);
    expect(report.approvalNeeded).toBe(false);
    expect(report.singleCallCompletion).toBe(true);
    expect(report.checks.map((c) => c.status)).toEqual([
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
    ]);

    expect(mocks.arcGetBalance).toHaveBeenCalledWith({
      address: ARC_SOURCE,
      network: "testnet",
      rpcUrl: "https://arc.example/rpc",
    });
    expect(mocks.arcGetAllowance).toHaveBeenCalledWith({
      owner: ARC_SOURCE,
      network: "testnet",
      rpcUrl: "https://arc.example/rpc",
    });
    expect(mocks.stellarAssertCanReceive).toHaveBeenCalledWith({
      recipient: STELLAR_RECIPIENT,
      network: "testnet",
      rpcUrl: "https://stellar.example/rpc",
    });

    // Neither burn/mint nor any signing method is ever invoked.
    expect(mocks.arcBurn).not.toHaveBeenCalled();
    expect(mocks.arcMint).not.toHaveBeenCalled();
    expect(mocks.stellarBurn).not.toHaveBeenCalled();
    expect(mocks.stellarMint).not.toHaveBeenCalled();
    for (const spy of [...arcSource.spies, ...stellarDest.spies]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("passes every check for a ready Stellar -> Arc standard transfer without invoking any signer method", async () => {
    const { kernel, mocks } = createHarness({
      stellarBalance: 250_000_000n, // 25 USDC (7 decimals)
      stellarAllowance: 0n,
    });
    const stellarSource = makeSpiedStellarSigner();
    const arcDest = makeSpiedArcSigner();

    const params: TransferParams = {
      from: "stellar",
      to: "arc",
      amount: "20",
      recipient: ARC_RECIPIENT,
      speed: "standard",
      signer: stellarSource.signer,
      options: {
        destinationSigner: arcDest.signer,
      },
    };

    const report = await kernel.simulateTransfer(params);

    expect(report.ok).toBe(true);
    expect(report.network).toBe("mainnet");
    expect(report.transferMode).toBe("standard");
    expect(report.fee).toBe("0");
    expect(report.minFinalityThreshold).toBe(2000);
    expect(report.approvalNeeded).toBe(true);
    expect(report.singleCallCompletion).toBe(true);
    expect(checkByName(report, "allowance")).toMatchObject({
      status: "pass",
      reason: expect.stringContaining("approval transaction will be needed"),
    });
    expect(checkByName(report, "destination_recipient")).toMatchObject({
      status: "pass",
      reason: expect.stringContaining("valid EVM address"),
    });

    expect(mocks.stellarBurn).not.toHaveBeenCalled();
    expect(mocks.arcMint).not.toHaveBeenCalled();
    for (const spy of [...stellarSource.spies, ...arcDest.spies]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  describe("route check", () => {
    it("fails when source and destination chains are identical and marks dependent checks unknown", async () => {
      const { kernel } = createHarness();
      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "arc",
        amount: "10",
        recipient: ARC_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "route")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("must differ"),
      });
      expect(checkByName(report, "iris").status).toBe("unknown");
      expect(checkByName(report, "fee").status).toBe("unknown");
      expect(checkByName(report, "source_balance").status).toBe("unknown");
      expect(checkByName(report, "allowance").status).toBe("unknown");
      expect(checkByName(report, "destination_recipient").status).toBe(
        "unknown",
      );
      expect(checkByName(report, "destination_signer").status).toBe("unknown");
    });

    it("fails when an unsupported chain name is supplied", async () => {
      const { kernel } = createHarness();
      const report = await kernel.simulateTransfer({
        from: "solana" as ChainId,
        to: "arc",
        amount: "10",
        recipient: ARC_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "route")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Unsupported chain"),
      });
    });

    it("fails when a required chain adapter is missing from dependencies", async () => {
      const { deps } = createHarness();
      const incomplete = {
        ...deps,
        chains: { arc: deps.chains.arc } as SettlementDependencies["chains"],
      };
      const kernel = createSettlementKernel(incomplete);

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "route")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("missing registered chain adapter"),
      });
    });
  });

  describe("iris check", () => {
    it("fails when Iris is unreachable via fee endpoint", async () => {
      const { kernel, mocks } = createHarness();
      mocks.fastTransferFeeBps.mockRejectedValue(
        new Error("Iris fees request failed: 503 Service Unavailable"),
      );

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "iris")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("503 Service Unavailable"),
      });
      // Standard mode fee is still known to be 0 even when Iris is down.
      expect(checkByName(report, "fee").status).toBe("pass");
    });

    it("uses attestation checkReachable when supplied by the adapter", async () => {
      const checkReachable = vi.fn().mockResolvedValue(undefined);
      const { kernel, mocks } = createHarness({ checkReachable });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(checkReachable).toHaveBeenCalledWith({
        from: "arc",
        to: "stellar",
        network: "mainnet",
      });
      expect(mocks.fastTransferFeeBps).not.toHaveBeenCalled();
      expect(checkByName(report, "iris").status).toBe("pass");
    });

    it("fails iris when attestation checkReachable rejects", async () => {
      const checkReachable = vi
        .fn()
        .mockRejectedValue(new Error("ECONNREFUSED"));
      const { kernel } = createHarness({ checkReachable });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "iris")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("ECONNREFUSED"),
      });
    });
  });

  describe("fee and finality check", () => {
    it("falls back to standard finality when quoted fast fee exceeds maxFee", async () => {
      const { kernel } = createHarness({ feeBps: 100 }); // 1% = 0.1 USDC on 10 USDC

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "fast",
        sourceAddress: ARC_SOURCE,
        options: { maxFee: "0.01" },
      });

      expect(report.ok).toBe(true);
      expect(report.transferMode).toBe("standard");
      expect(report.fee).toBe("0");
      expect(report.minFinalityThreshold).toBe(2000);
      expect(checkByName(report, "fee")).toMatchObject({
        status: "pass",
        reason: expect.stringContaining("exceeds maxFee"),
      });
    });

    it("falls back to standard finality when maxWait is shorter than fast duration", async () => {
      const { kernel } = createHarness({ feeBps: 1 });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "fast",
        options: { maxWait: 5 },
      });

      expect(report.ok).toBe(true);
      expect(report.transferMode).toBe("standard");
      expect(report.fee).toBe("0");
      expect(report.minFinalityThreshold).toBe(2000);
      expect(checkByName(report, "fee")).toMatchObject({
        status: "pass",
        reason: expect.stringContaining("exceeds maxWait"),
      });
    });

    it("fails fee, balance, and allowance on an invalid or zero amount", async () => {
      const { kernel } = createHarness();

      const zeroReport = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "0",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(zeroReport.ok).toBe(false);
      expect(checkByName(zeroReport, "fee")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("greater than zero"),
      });
      expect(checkByName(zeroReport, "source_balance").status).toBe("fail");
      expect(checkByName(zeroReport, "allowance").status).toBe("fail");

      const badDecimals = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "1.1234567",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });
      expect(badDecimals.ok).toBe(false);
      expect(checkByName(badDecimals, "fee")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("more precision"),
      });
    });

    it("fails when maxFee or speed is invalid", async () => {
      const { kernel } = createHarness();

      const badMaxFee = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "fast",
        options: { maxFee: "nope" },
      });
      expect(badMaxFee.ok).toBe(false);
      expect(checkByName(badMaxFee, "fee")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Invalid maxFee"),
      });

      const badSpeed = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "instant" as unknown as "fast",
      });
      expect(badSpeed.ok).toBe(false);
      expect(checkByName(badSpeed, "fee")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Invalid transfer speed"),
      });
    });

    it("fails fee when fast fee quote fails even if checkReachable succeeded", async () => {
      const { kernel, mocks } = createHarness({
        checkReachable: vi.fn().mockResolvedValue(undefined),
        arcBalance: 100_000_000n,
      });
      mocks.fastTransferFeeBps.mockRejectedValue(new Error("fee quote 500"));

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "fast",
        sourceAddress: ARC_SOURCE,
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "iris").status).toBe("pass");
      expect(checkByName(report, "fee")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("fee quote 500"),
      });
      expect(report.transferMode).toBeNull();
      expect(report.fee).toBeNull();
      expect(report.minFinalityThreshold).toBeNull();
      expect(checkByName(report, "source_balance").status).toBe("unknown");
    });
  });

  describe("source_balance check", () => {
    it("fails when source balance covers amount but not amount plus fast fee", async () => {
      const { kernel } = createHarness({
        arcBalance: 10_000_000n, // exactly 10 USDC
        feeBps: 10, // 0.01 USDC fee -> 10.01 USDC required
      });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "fast",
        sourceAddress: ARC_SOURCE,
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "source_balance")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("need 10.01 USDC"),
      });
    });

    it("fails when balance is below amount even if fast fee quote failed", async () => {
      const { kernel, mocks } = createHarness({
        arcBalance: 5_000_000n,
      });
      mocks.fastTransferFeeBps.mockRejectedValue(new Error("Iris down"));

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "fast",
        sourceAddress: ARC_SOURCE,
      });

      expect(checkByName(report, "source_balance")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("fee unknown"),
      });
    });

    it("yields unknown when neither signer nor sourceAddress is supplied", async () => {
      const { kernel } = createHarness();

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(true);
      expect(checkByName(report, "source_balance")).toMatchObject({
        status: "unknown",
        reason: expect.stringContaining("No source address"),
      });
      expect(checkByName(report, "allowance")).toMatchObject({
        status: "unknown",
        reason: expect.stringContaining("No source address"),
      });
      expect(report.approvalNeeded).toBeNull();
    });

    it("yields unknown when the source adapter does not implement getUsdcBalance", async () => {
      const { kernel } = createHarness({ omitBalanceAdapter: "arc" });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(report.ok).toBe(true);
      expect(checkByName(report, "source_balance")).toMatchObject({
        status: "unknown",
        reason: expect.stringContaining("does not support balance checks"),
      });
    });

    it("fails on invalid source address or RPC failure", async () => {
      const { kernel, mocks } = createHarness();

      const invalidAddr = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: "not-an-evm-address",
      });
      expect(invalidAddr.ok).toBe(false);
      expect(checkByName(invalidAddr, "source_balance")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Invalid arc source address"),
      });
      expect(checkByName(invalidAddr, "allowance")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Invalid arc source address"),
      });

      mocks.arcGetBalance.mockRejectedValueOnce(new Error("RPC timeout"));
      const rpcFail = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });
      expect(rpcFail.ok).toBe(false);
      expect(checkByName(rpcFail, "source_balance")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("RPC timeout"),
      });
    });

    it("extracts address from an ArcSigner whose account is a string address", async () => {
      const { kernel, mocks } = createHarness({ arcBalance: 20_000_000n });
      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        signer: {
          walletClient: { account: ARC_SOURCE },
        } as unknown as ArcSigner,
      });

      expect(report.ok).toBe(true);
      expect(mocks.arcGetBalance).toHaveBeenCalledWith({
        address: ARC_SOURCE,
        network: "mainnet",
        rpcUrl: undefined,
      });
    });
  });

  describe("allowance check", () => {
    it("reports approvalNeeded=true when Arc allowance is below amount and approvalNeeded=false when sufficient", async () => {
      const { kernel } = createHarness({
        arcBalance: 50_000_000n,
        arcAllowance: 5_000_000n,
      });

      const needsApprove = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(needsApprove.ok).toBe(true);
      expect(needsApprove.approvalNeeded).toBe(true);
      expect(checkByName(needsApprove, "allowance")).toMatchObject({
        status: "pass",
        reason: expect.stringContaining("approval transaction will be needed"),
      });

      const { kernel: sufficientKernel } = createHarness({
        arcBalance: 50_000_000n,
        arcAllowance: 10_000_000n,
      });
      const noApprove = await sufficientKernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(noApprove.ok).toBe(true);
      expect(noApprove.approvalNeeded).toBe(false);
      expect(checkByName(noApprove, "allowance")).toMatchObject({
        status: "pass",
        reason: expect.stringContaining("no approval transaction needed"),
      });
    });

    it("yields unknown when the source adapter lacks getUsdcAllowance and fails on RPC error", async () => {
      const { kernel } = createHarness({ omitAllowanceAdapter: "arc" });
      const unknownReport = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(unknownReport.ok).toBe(true);
      expect(unknownReport.approvalNeeded).toBeNull();
      expect(checkByName(unknownReport, "allowance").status).toBe("unknown");

      const { kernel: errKernel, mocks } = createHarness();
      mocks.arcGetAllowance.mockRejectedValueOnce(new Error("allowance error"));
      const failReport = await errKernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        sourceAddress: ARC_SOURCE,
      });

      expect(failReport.ok).toBe(false);
      expect(checkByName(failReport, "allowance")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("allowance error"),
      });
    });
  });

  describe("destination_recipient check", () => {
    it("fails when Stellar recipient is missing a trustline or does not exist", async () => {
      const { kernel } = createHarness({
        stellarCanReceive: async () => {
          throw new Error(
            `Stellar recipient ${STELLAR_RECIPIENT} exists but has no USDC trustline.`,
          );
        },
      });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(false);
      expect(checkByName(report, "destination_recipient")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("no USDC trustline"),
      });
    });

    it("fails on malformed recipient address for either chain", async () => {
      const { kernel } = createHarness();

      const badStellar = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: "G_NOT_VALID",
        speed: "standard",
      });
      expect(badStellar.ok).toBe(false);
      expect(checkByName(badStellar, "destination_recipient")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Invalid stellar recipient address"),
      });

      const badArc = await kernel.simulateTransfer({
        from: "stellar",
        to: "arc",
        amount: "10",
        recipient: "0x1234",
        speed: "standard",
        sourceAddress: STELLAR_SOURCE,
      });
      expect(badArc.ok).toBe(false);
      expect(checkByName(badArc, "destination_recipient")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("Invalid arc recipient address"),
      });
    });

    it("yields unknown when a Stellar adapter does not implement assertCanReceive", async () => {
      const { kernel } = createHarness({ omitStellarRecipientCheck: true });

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(true);
      expect(checkByName(report, "destination_recipient")).toMatchObject({
        status: "unknown",
        reason: expect.stringContaining(
          "does not support recipient readiness checks",
        ),
      });
    });

    it("runs assertCanReceive on Arc when the Arc adapter provides one", async () => {
      const arcCanReceive = vi.fn().mockResolvedValue(undefined);
      const { kernel } = createHarness({ arcCanReceive });

      const report = await kernel.simulateTransfer({
        from: "stellar",
        to: "arc",
        amount: "10",
        recipient: ARC_RECIPIENT,
        speed: "standard",
        sourceAddress: STELLAR_SOURCE,
      });

      expect(arcCanReceive).toHaveBeenCalledOnce();
      expect(checkByName(report, "destination_recipient").status).toBe("pass");
    });
  });

  describe("destination_signer check", () => {
    it("yields unknown with singleCallCompletion=false when omitted", async () => {
      const { kernel } = createHarness();

      const report = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
      });

      expect(report.ok).toBe(true);
      expect(report.singleCallCompletion).toBe(false);
      expect(checkByName(report, "destination_signer")).toMatchObject({
        status: "unknown",
        reason: expect.stringContaining("completeMint()"),
      });
    });

    it("fails when destination ArcSigner is missing walletClient or account", async () => {
      const { kernel } = createHarness();

      const wrongShape = await kernel.simulateTransfer({
        from: "stellar",
        to: "arc",
        amount: "10",
        recipient: ARC_RECIPIENT,
        speed: "standard",
        options: {
          destinationSigner: {} as ArcSigner,
        },
      });
      expect(wrongShape.ok).toBe(false);
      expect(wrongShape.singleCallCompletion).toBe(false);
      expect(checkByName(wrongShape, "destination_signer")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("ArcSigner with a walletClient"),
      });

      const noAccount = await kernel.simulateTransfer({
        from: "stellar",
        to: "arc",
        amount: "10",
        recipient: ARC_RECIPIENT,
        speed: "standard",
        options: {
          destinationSigner: {
            walletClient: {},
          } as unknown as ArcSigner,
        },
      });
      expect(noAccount.ok).toBe(false);
      expect(checkByName(noAccount, "destination_signer")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("account attached"),
      });
    });

    it("fails when destination StellarSigner is missing publicKey or signing route", async () => {
      const { kernel } = createHarness();

      const noPublicKey = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        options: {
          destinationSigner: {
            publicKey: "",
            signTransaction: async (xdr: string) => xdr,
          },
        },
      });
      expect(noPublicKey.ok).toBe(false);
      expect(checkByName(noPublicKey, "destination_signer")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("publicKey"),
      });

      const noSigningRoute = await kernel.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: STELLAR_RECIPIENT,
        speed: "standard",
        options: {
          destinationSigner: {
            publicKey: STELLAR_SOURCE,
          } as unknown as StellarSigner,
        },
      });
      expect(noSigningRoute.ok).toBe(false);
      expect(checkByName(noSigningRoute, "destination_signer")).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("keypair or a signTransaction"),
      });
    });
  });

  it("checks TransferParams directly without requiring sourceAddress", async () => {
    const { kernel } = createHarness({
      arcBalance: 100_000_000n,
      arcAllowance: 100_000_000n,
    });
    const arcSource = makeSpiedArcSigner();
    const params: SimulateTransferParams = {
      from: "arc",
      to: "stellar",
      amount: "5",
      recipient: STELLAR_RECIPIENT,
      speed: "standard",
      signer: arcSource.signer,
    };

    const report = await kernel.simulateTransfer(params);
    expect(report.ok).toBe(true);
    expect(checkByName(report, "source_balance").status).toBe("pass");
    expect(checkByName(report, "allowance").status).toBe("pass");
    expect(checkByName(report, "destination_signer").status).toBe("unknown");
  });
});
