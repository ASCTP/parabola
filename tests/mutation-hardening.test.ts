import { describe, expect, it, vi } from "vitest";
import {
  MemoryTransferStore,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  executeTransfer,
  reconcileTransfer,
} from "../src/execution/index.js";
import type { SettlementKernel } from "../src/kernel/contracts.js";
import { InvalidStateTransitionError } from "../src/kernel/errors.js";
import {
  transition,
  type TransferEventType,
  type TransferPhase,
} from "../src/kernel/state.js";
import type { TransferParams, TransferResult } from "../src/types.js";
import {
  WebhookReplayGuard,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/webhooks/signature.js";

describe("mutation-hardening: kernel state machine", () => {
  const validTransitions: Array<
    [TransferPhase, TransferEventType, TransferPhase]
  > = [
    ["planned", "BURN_STARTED", "burning"],
    ["planned", "BURN_FAILED", "failed"],
    ["burning", "BURN_CONFIRMED", "burned"],
    ["burning", "BURN_FAILED", "failed"],
    ["burned", "ATTESTATION_STARTED", "attesting"],
    ["burned", "RECOVERY_REQUIRED", "recoverable"],
    ["attesting", "ATTESTATION_READY", "attested"],
    ["attesting", "RECOVERY_REQUIRED", "recoverable"],
    ["attested", "MINT_STARTED", "minting"],
    ["attested", "DEFERRED", "pending"],
    ["attested", "RECOVERY_REQUIRED", "recoverable"],
    ["minting", "MINT_CONFIRMED", "minted"],
    ["minting", "RECOVERY_REQUIRED", "recoverable"],
  ];

  it("verifies every valid transition in the state table", () => {
    for (const [from, type, expected] of validTransitions) {
      expect(transition(from, { type })).toBe(expected);
    }
  });

  it("rejects invalid and terminal transitions with InvalidStateTransitionError", () => {
    const terminalPhases: TransferPhase[] = [
      "minted",
      "pending",
      "recoverable",
      "failed",
    ];
    for (const phase of terminalPhases) {
      expect(() => transition(phase, { type: "BURN_STARTED" })).toThrow(
        InvalidStateTransitionError,
      );
    }
    expect(() => transition("planned", { type: "MINT_CONFIRMED" })).toThrow(
      InvalidStateTransitionError,
    );
  });
});

describe("mutation-hardening: executor safety invariants", () => {
  const baseParams = {
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    speed: "fast",
    signer: {
      walletClient: { account: "0xAbCd000000000000000000000000000000000001" },
    },
    options: {
      destinationSigner: { publicKey: "GABC", sign: vi.fn() },
    },
  } as unknown as TransferParams;

  it("rejects mismatched sourceAddress and accepts case-insensitive hex match", async () => {
    const store = new MemoryTransferStore();
    await store.put({
      idempotencyKey: "case-1",
      phase: "minted",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10.00",
      recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      sourceAddress: "0xabcd000000000000000000000000000000000001",
      burnTxHash: "0xb1",
      mintTxHash: "0xm1",
      result: {
        status: "success",
        transferMode: "fast",
        burnTxHash: "0xb1",
        attestationHash: "0xa1",
        mintTxHash: "0xm1",
        fee: "0",
        durationMs: 100,
      },
      createdAt: 1,
      updatedAt: 1,
    });

    const kernel: SettlementKernel = {
      transfer: vi.fn(),
      completeMint: vi.fn(),
      resolveBurn: vi.fn(),
    };

    const replayed = await executeTransfer(kernel, store, baseParams, {
      idempotencyKey: "case-1",
    });
    expect(replayed.result.mintTxHash).toBe("0xm1");

    const otherParams = {
      ...baseParams,
      signer: {
        walletClient: { account: "0x9999000000000000000000000000000000000009" },
      },
    } as unknown as TransferParams;
    await expect(
      executeTransfer(kernel, store, otherParams, { idempotencyKey: "case-1" }),
    ).rejects.toThrow(TransferConflictError);
  });

  it("throws TransferLeaseLostError when lease renewal fails during progress write", async () => {
    const store = new MemoryTransferStore();
    vi.spyOn(store, "renew").mockResolvedValue(false);

    const kernel: SettlementKernel = {
      transfer: vi.fn(async (_params, opts) => {
        await opts?.onProgress?.({ phase: "burned", burnTxHash: "0xburn" });
        return {
          status: "success",
          transferMode: "fast",
          burnTxHash: "0xburn",
          attestationHash: "0xatt",
          mintTxHash: "0xmint",
          fee: "0",
          durationMs: 10,
        } satisfies TransferResult;
      }),
      completeMint: vi.fn(),
      resolveBurn: vi.fn(),
    };

    await expect(
      executeTransfer(kernel, store, baseParams, {
        idempotencyKey: "lease-lost-1",
      }),
    ).rejects.toThrow(TransferLeaseLostError);
  });
});

describe("mutation-hardening: reconciler evidence guards", () => {
  it("rejects conflicting burn/mint hashes and failed terminal records", async () => {
    const store = new MemoryTransferStore();
    await store.put({
      idempotencyKey: "rec-1",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient: "G1",
      burnTxHash: "0xburn-a",
      createdAt: 1,
      updatedAt: 1,
    });

    await expect(
      reconcileTransfer(store, {
        idempotencyKey: "rec-1",
        evidence: { burnTxHash: "0xburn-b" },
      }),
    ).rejects.toThrow(TransferEvidenceError);

    const same = await reconcileTransfer(store, {
      idempotencyKey: "rec-1",
      evidence: { burnTxHash: "0xburn-a" },
    });
    expect(same.changed).toBe(false);

    await store.put({
      idempotencyKey: "rec-failed",
      phase: "failed",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient: "G1",
      createdAt: 1,
      updatedAt: 1,
    });

    await expect(
      reconcileTransfer(store, {
        idempotencyKey: "rec-failed",
        evidence: { burnTxHash: "0xburn-a" },
      }),
    ).rejects.toThrow(TransferEvidenceError);
  });
});

describe("mutation-hardening: webhook signature and replay boundaries", () => {
  it("rejects tampered signatures and enforces exact tolerance & replay boundaries", () => {
    const body = JSON.stringify({ id: "evt-1" });
    const secret = "whsec_test_secret";
    const nowSec = 1_700_000_000;
    const header = signWebhookPayload(secret, nowSec, body);

    expect(
      verifyWebhookSignature({
        secret,
        header,
        body,
        now: nowSec + 300,
        toleranceSeconds: 300,
      }),
    ).toBe(true);

    // Outside tolerance window by 1 second -> false
    expect(
      verifyWebhookSignature({
        secret,
        header,
        body,
        now: nowSec + 301,
        toleranceSeconds: 300,
      }),
    ).toBe(false);

    // Tampered payload -> false
    expect(
      verifyWebhookSignature({
        secret,
        header,
        body: `${body} `,
        now: nowSec,
      }),
    ).toBe(false);

    const guard = new WebhookReplayGuard({ ttlMs: 60_000 });
    expect(guard.accept("evt-1", 1_000)).toBe(true);
    expect(guard.accept("evt-1", 1_000)).toBe(false);
    expect(guard.accept("evt-1", 61_001)).toBe(true);
  });
});
