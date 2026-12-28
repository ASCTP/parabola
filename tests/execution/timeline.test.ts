import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeToScVal, type rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { createApiServer, type ApiServer } from "../../src/api.js";
import { main, type CliIo } from "../../src/cli.js";
import { ARC_DOMAIN, stellarConfig } from "../../src/constants.js";
import { TransferError } from "../../src/errors.js";
import type {
  TransferRecord,
  TransferStore,
  TransferTimelineEntry,
} from "../../src/execution/contracts.js";
import { TransferLeaseLostError } from "../../src/execution/errors.js";
import { executeTransfer } from "../../src/execution/executor.js";
import { FileTransferStore } from "../../src/execution/file-store.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { reconcileTransfer } from "../../src/execution/reconciler.js";
import {
  appendTimelineEntry,
  compactTimeline,
  migrateTransferRecord,
  migrateTransferStore,
  TRANSFER_RECORD_SCHEMA_VERSION,
} from "../../src/execution/timeline.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import { indexStellarBurns } from "../../src/indexer/stellar-burns.js";
import { indexStellarMints } from "../../src/indexer/stellar-mints.js";
import type { SettlementKernel } from "../../src/kernel/contracts.js";
import { TransferProgressError } from "../../src/kernel/errors.js";
import type { TransferPhase } from "../../src/kernel/state.js";
import type { TransferParams } from "../../src/types.js";
import { toRawAmount } from "../../src/utils/amount.js";
import { evmAddressToBytes32 } from "../../src/utils/encoding.js";
import { transferWebhookEvent } from "../../src/webhooks/transfer-event.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const SOURCE_EVM = "0x1111111111111111111111111111111111111111";
const SOURCE_STELLAR =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const PARAMS = {
  from: "arc",
  to: "stellar",
  amount: "10",
  recipient: RECIPIENT,
  speed: "standard",
  signer: {
    walletClient: {
      account: { address: SOURCE_EVM },
    },
  },
  options: {
    destinationSigner: { publicKey: "GDESTINATION" },
  },
} as unknown as TransferParams;

const servers: ApiServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all([
    ...servers.splice(0).map((server) => server.close()),
    ...tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  ]);
});

function legacyRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "legacy-1",
    phase: "burning",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    sourceAddress: SOURCE_EVM,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function kernelWithProgress(
  phases: Array<{ phase: TransferPhase; attestationHash?: string }>,
  finalStatus: "success" | "pending",
): SettlementKernel {
  return {
    transfer: async (_params, options) => {
      for (const progress of phases) {
        await options?.onProgress?.({
          burnTxHash: "0xburn-ok",
          transferMode: "standard",
          ...progress,
        });
      }
      return {
        status: finalStatus,
        transferMode: "standard",
        burnTxHash: "0xburn-ok",
        attestationHash: "0xatt-ok",
        mintTxHash: finalStatus === "success" ? "0xmint-ok" : "",
        fee: "0",
        durationMs: 5,
      };
    },
    completeMint: async () => {
      throw new Error("unused");
    },
    resolveBurn: async () => {
      throw new Error("unused");
    },
  };
}

function captureCli(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: {
        write(chunk: string) {
          stdout.push(String(chunk));
          return true;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr.push(String(chunk));
          return true;
        },
      },
    },
    stdout,
    stderr,
  };
}

describe("transfer phase-transition timeline", () => {
  it("records executor transitions with evidence and failure recovery", async () => {
    const store = new MemoryTransferStore();
    const failKernel: SettlementKernel = {
      transfer: async (_params, options) => {
        await options?.onProgress?.({
          phase: "burned",
          burnTxHash: "0xburn-1",
          transferMode: "standard",
        });
        throw new TransferError("attestation timed out", "0xburn-1", "0xatt-1");
      },
      completeMint: async (_params, options) => {
        await options?.onProgress?.({
          phase: "attesting",
          burnTxHash: "0xburn-1",
        });
        await options?.onProgress?.({
          phase: "attested",
          burnTxHash: "0xburn-1",
          attestationHash: "0xatt-1",
        });
        await options?.onProgress?.({
          phase: "minting",
          burnTxHash: "0xburn-1",
          attestationHash: "0xatt-1",
        });
        return { attestationHash: "0xatt-1", mintTxHash: "0xmint-1" };
      },
      resolveBurn: async () => {
        throw new Error("unused");
      },
    };

    await expect(
      executeTransfer(failKernel, store, PARAMS, { idempotencyKey: "exec-1" }),
    ).rejects.toThrow("attestation timed out");

    const afterFail = await store.get("exec-1");
    expect(afterFail?.schemaVersion).toBe(TRANSFER_RECORD_SCHEMA_VERSION);
    expect(afterFail?.timeline?.map((entry) => entry.to)).toEqual([
      "planned",
      "burning",
      "burned",
      "recoverable",
    ]);
    expect(afterFail?.timeline?.[2]).toMatchObject({
      from: "burning",
      to: "burned",
      source: "executor",
      evidence: { burnTxHash: "0xburn-1" },
    });
    expect(afterFail?.timeline?.[3]).toMatchObject({
      from: "burned",
      to: "recoverable",
      source: "executor",
      evidence: { burnTxHash: "0xburn-1", attestationHash: "0xatt-1" },
      note: "attestation timed out",
    });

    const resumed = await executeTransfer(failKernel, store, PARAMS, {
      idempotencyKey: "exec-1",
    });
    expect(resumed.record.phase).toBe("minted");
    // The resume path re-attests from "recoverable", so each resumed progress
    // event is appended as its own edge.
    expect(resumed.record.timeline?.map((entry) => entry.to)).toEqual([
      "planned",
      "burning",
      "burned",
      "recoverable",
      "attesting",
      "attested",
      "minting",
      "minted",
    ]);
    expect(resumed.record.timeline?.at(-1)).toMatchObject({
      from: "minting",
      to: "minted",
      source: "executor",
      evidence: { mintTxHash: "0xmint-1" },
    });
  });

  it("records reconciler and indexer sources with evidence", async () => {
    const store = new MemoryTransferStore();
    await store.create(legacyRecord({ idempotencyKey: "rec-1" }));

    const burnOutcome = await reconcileTransfer(store, {
      idempotencyKey: "rec-1",
      evidence: { burnTxHash: "0xburn-rec", attestationHash: "0xatt-rec" },
    });
    expect(burnOutcome.record.timeline).toHaveLength(1);
    expect(burnOutcome.record.timeline?.[0]).toMatchObject({
      from: "burning",
      to: "burned",
      source: "reconciler",
      evidence: { burnTxHash: "0xburn-rec", attestationHash: "0xatt-rec" },
    });

    const mintEvent: rpc.Api.EventResponse = {
      type: "contract",
      id: "ev-mint",
      ledger: 10,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      contractId: stellarConfig("mainnet").cctpForwarder,
      pagingToken: "1",
      inSuccessfulContractCall: true,
      txHash: "stellar-mint-tx",
      topic: [nativeToScVal("mint_and_forward", { type: "symbol" })],
      value: nativeToScVal([
        nativeToScVal(RECIPIENT, { type: "address" }),
        nativeToScVal(stellarConfig("mainnet").usdc, { type: "address" }),
        nativeToScVal(toRawAmount("10", "stellar"), { type: "i128" }),
      ]),
    } as unknown as rpc.Api.EventResponse;

    const mintSummary = await indexStellarMints(store, {
      network: "mainnet",
      startLedger: 10,
      endLedger: 10,
      reader: {
        getEvents: async () =>
          ({
            events: [mintEvent],
            latestLedger: 10,
          }) as unknown as rpc.Api.GetEventsResponse,
      },
    });
    expect(mintSummary.reconciled).toHaveLength(1);
    expect(mintSummary.reconciled[0]?.record.phase).toBe("minted");
    expect(mintSummary.reconciled[0]?.record.mintTxHash).toBe(
      "stellar-mint-tx",
    );
    expect(
      mintSummary.reconciled[0]?.record.timeline?.map((e) => e.to),
    ).toEqual(["burned", "minted"]);
    expect(mintSummary.reconciled[0]?.record.timeline?.at(-1)).toMatchObject({
      from: "burned",
      to: "minted",
      source: "indexer:stellar-mints",
      evidence: { mintTxHash: "stellar-mint-tx" },
    });

    await store.create(
      legacyRecord({
        idempotencyKey: "stellar-burn-1",
        from: "stellar",
        to: "arc",
        recipient: SOURCE_EVM,
        sourceAddress: SOURCE_STELLAR,
      }),
    );
    const burnEvent: rpc.Api.EventResponse = {
      type: "contract",
      id: "ev-burn",
      ledger: 12,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      contractId: stellarConfig("mainnet").tokenMessengerMinter,
      pagingToken: "2",
      inSuccessfulContractCall: true,
      txHash: "stellar-burn-tx",
      topic: [
        nativeToScVal("deposit_for_burn", { type: "symbol" }),
        nativeToScVal(stellarConfig("mainnet").usdc, { type: "address" }),
        nativeToScVal(SOURCE_STELLAR, { type: "address" }),
      ],
      value: nativeToScVal([
        nativeToScVal(toRawAmount("10", "stellar") / 10n, { type: "u64" }),
        nativeToScVal(
          Buffer.from(evmAddressToBytes32(SOURCE_EVM).slice(2), "hex"),
          { type: "bytes" },
        ),
        nativeToScVal(ARC_DOMAIN, { type: "u32" }),
        nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
        nativeToScVal(0n, { type: "u64" }),
        nativeToScVal(0, { type: "u32" }),
        nativeToScVal(Buffer.alloc(0), { type: "bytes" }),
      ]),
    } as unknown as rpc.Api.EventResponse;

    const burnSummary = await indexStellarBurns(store, {
      network: "mainnet",
      startLedger: 12,
      endLedger: 12,
      reader: {
        getEvents: async () =>
          ({
            events: [burnEvent],
            latestLedger: 12,
          }) as unknown as rpc.Api.GetEventsResponse,
      },
    });
    expect(burnSummary.reconciled).toHaveLength(1);
    expect(burnSummary.reconciled[0]?.record.timeline?.[0]).toMatchObject({
      from: "burning",
      to: "burned",
      source: "indexer:stellar-burns",
      evidence: { burnTxHash: "stellar-burn-tx" },
    });
  });

  it("bounds timeline length with a truncation note and validates maxEntries", () => {
    const record = legacyRecord();
    expect(() =>
      appendTimelineEntry(record, {
        to: "burned",
        source: "executor",
        maxEntries: 0,
      }),
    ).toThrow(RangeError);

    for (let index = 1; index <= 5; index += 1) {
      appendTimelineEntry(record, {
        from: "burning",
        to: "recoverable",
        source: "executor",
        timestamp: index * 1_000,
        note: `attempt-${index}`,
        maxEntries: 3,
      });
    }

    expect(record.timeline).toHaveLength(3);
    expect(record.timeline?.map((entry) => entry.note)).toEqual([
      "attempt-3",
      "attempt-4",
      "attempt-5",
    ]);
    expect(record.timelineTruncated).toBe(true);
    expect(record.timelineOmittedCount).toBe(2);
    expect(record.timelineTruncationNote).toBe(
      "Timeline truncated to the latest 3 entries (2 earlier transition(s) omitted)",
    );

    // Rewording the human note must not break numeric omitted-count tracking.
    record.timelineTruncationNote = "custom note";
    appendTimelineEntry(record, {
      from: "recoverable",
      to: "burned",
      source: "reconciler",
      timestamp: 6_000,
      note: "attempt-6",
      maxEntries: 3,
    });
    expect(record.timelineOmittedCount).toBe(3);
    expect(record.timelineTruncationNote).toBe(
      "Timeline truncated to the latest 3 entries (3 earlier transition(s) omitted)",
    );
  });

  it("loads legacy v1 records without timelines and migrates schema version", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-timeline-"));
    tempDirs.push(dir);
    const oldRecord = legacyRecord({ idempotencyKey: "old-v1" });
    await writeFile(
      join(dir, "old-v1.json"),
      JSON.stringify(oldRecord, null, 2),
      "utf8",
    );

    const store = new FileTransferStore(dir);
    const loaded = await store.get("old-v1");
    expect(loaded).toBeDefined();
    expect(loaded?.schemaVersion).toBe(TRANSFER_RECORD_SCHEMA_VERSION);
    expect(loaded?.timeline).toBeUndefined();

    const upgraded = migrateTransferRecord(oldRecord);
    expect(upgraded.schemaVersion).toBe(TRANSFER_RECORD_SCHEMA_VERSION);
    expect(upgraded.timeline).toBeUndefined();

    const secondMigration = await migrateTransferStore(store);
    expect(secondMigration).toEqual({ total: 1, migrated: 0, skipped: 0 });

    const outcome = await reconcileTransfer(store, {
      idempotencyKey: "old-v1",
      evidence: { burnTxHash: "0xnew-burn" },
    });
    expect(outcome.record.timeline).toHaveLength(1);
    expect(outcome.record.timeline?.[0]).toMatchObject({
      from: "burning",
      to: "burned",
      source: "reconciler",
      evidence: { burnTxHash: "0xnew-burn" },
    });

    const cloned = migrateTransferRecord({
      ...outcome.record,
      result: {
        status: "pending",
        transferMode: "standard",
        burnTxHash: "0xnew-burn",
        attestationHash: "",
        mintTxHash: "",
        fee: "0",
        durationMs: 10,
      },
    });
    expect(cloned.timeline).toEqual(outcome.record.timeline);
    expect(cloned.timeline).not.toBe(outcome.record.timeline);
    expect(cloned.result?.burnTxHash).toBe("0xnew-burn");
    expect(compactTimeline(outcome.record.timeline)).toHaveLength(1);
  });

  it("claims leases during migration, skips busy records, and preserves concurrent updates", async () => {
    const records = new Map<string, TransferRecord>([
      ["busy-v1", legacyRecord({ idempotencyKey: "busy-v1" })],
      ["raced-v1", legacyRecord({ idempotencyKey: "raced-v1" })],
      [
        "already-upgraded",
        legacyRecord({ idempotencyKey: "already-upgraded" }),
      ],
    ]);
    const leases = new Map<string, string>([["busy-v1", "active-worker"]]);

    let updatedDuringMigration = false;
    const racingStore: TransferStore = {
      async get(key) {
        const record = records.get(key);
        return record ? structuredClone(record) : undefined;
      },
      async list() {
        return [...records.values()].map((record) => structuredClone(record));
      },
      async create(record) {
        if (records.has(record.idempotencyKey)) {
          return false;
        }
        records.set(record.idempotencyKey, structuredClone(record));
        return true;
      },
      async put(record) {
        records.set(record.idempotencyKey, structuredClone(record));
      },
      async delete(key) {
        records.delete(key);
      },
      async renew(key, owner) {
        return leases.get(key) === owner;
      },
      async release(key, owner) {
        if (leases.get(key) === owner) {
          leases.delete(key);
        }
      },
      async claim(key, owner, leaseMs) {
        const existingOwner = leases.get(key);
        if (existingOwner && existingOwner !== owner) {
          return {
            status: "busy",
            record: records.get(key)
              ? structuredClone(records.get(key))
              : undefined,
            lease: {
              idempotencyKey: key,
              owner: existingOwner,
              expiresAt: Date.now() + leaseMs,
            },
          };
        }
        if (key === "raced-v1" && !updatedDuringMigration) {
          updatedDuringMigration = true;
          const live = records.get("raced-v1");
          if (live) {
            live.phase = "burned";
            live.burnTxHash = "0xconcurrent-burn";
            live.updatedAt = 9_999;
          }
        }
        if (key === "already-upgraded") {
          const live = records.get("already-upgraded");
          if (live) {
            live.schemaVersion = TRANSFER_RECORD_SCHEMA_VERSION;
          }
        }
        leases.set(key, owner);
        return {
          status: "claimed",
          record: records.get(key)
            ? structuredClone(records.get(key))
            : undefined,
          lease: {
            idempotencyKey: key,
            owner,
            expiresAt: Date.now() + leaseMs,
          },
        };
      },
    };

    const summary = await migrateTransferStore(racingStore);
    expect(summary).toEqual({ total: 3, migrated: 1, skipped: 1 });

    // Busy record was skipped and untouched.
    const busy = records.get("busy-v1");
    expect(busy?.schemaVersion).toBeUndefined();

    // Concurrent update between list() and claim() was preserved, not overwritten.
    const raced = records.get("raced-v1");
    expect(raced?.schemaVersion).toBe(TRANSFER_RECORD_SCHEMA_VERSION);
    expect(raced?.phase).toBe("burned");
    expect(raced?.burnTxHash).toBe("0xconcurrent-burn");
    expect(raced?.updatedAt).toBe(9_999);
  });

  it("exposes timeline in API transfer detail, CLI list --show, and optional webhooks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-timeline-cli-"));
    tempDirs.push(dir);
    const store = new FileTransferStore(dir);

    const tracked = legacyRecord({ idempotencyKey: "shown-1" });
    appendTimelineEntry(tracked, {
      from: "planned",
      to: "burning",
      source: "executor",
      timestamp: 1_000,
    });
    appendTimelineEntry(tracked, {
      from: "burning",
      to: "burned",
      source: "reconciler",
      timestamp: 2_000,
      evidence: { burnTxHash: "0xburn", attestationHash: "0xatt" },
    });
    appendTimelineEntry(tracked, {
      from: "burned",
      to: "minted",
      source: "indexer:stellar-mints",
      timestamp: 3_000,
      evidence: { mintTxHash: "0xmint" },
      note: "confirmed",
      maxEntries: 2,
    });
    tracked.phase = "minted";
    await store.create(tracked);
    await store.create(legacyRecord({ idempotencyKey: "legacy-plain" }));

    const api = createApiServer({
      store,
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
    });
    servers.push(api);
    const { url } = await api.listen();

    const detailRes = await fetch(`${url}/transfers/shown-1`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      transfer: TransferRecord;
      timeline: unknown[];
      timelineTruncated?: boolean;
      timelineTruncationNote?: string;
    };
    expect(detail.timeline).toHaveLength(2);
    expect(detail.timelineTruncated).toBe(true);
    expect(detail.timelineTruncationNote).toContain("1 earlier");

    const legacyRes = await fetch(`${url}/transfers/legacy-plain`);
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.json()).toMatchObject({ timeline: [] });

    const allCli = captureCli();
    await expect(
      main(["list", "--store-dir", dir, "--show"], allCli.io),
    ).resolves.toBe(0);
    const allOutput = allCli.stdout.join("");
    expect(allOutput).toContain("burning->burned");
    expect(allOutput).toContain("source=indexer:stellar-mints");
    expect(allOutput).toContain("mint=0xmint");
    expect(allOutput).toContain("note: Timeline truncated");
    expect(allOutput).toContain("timeline: (none)");

    const oneCli = captureCli();
    await expect(
      main(["list", "--store-dir", dir, "--show", "shown-1"], oneCli.io),
    ).resolves.toBe(0);
    expect(oneCli.stdout.join("")).toContain("shown-1");
    expect(oneCli.stdout.join("")).not.toContain("legacy-plain");

    const defaultWebhook = transferWebhookEvent(tracked, {
      id: "evt-default",
      createdAt: 4_000,
    });
    expect(defaultWebhook.data.timeline).toBeUndefined();
    expect(defaultWebhook.data.timelineTruncated).toBeUndefined();

    const timelineWebhook = transferWebhookEvent(tracked, {
      id: "evt-timeline",
      createdAt: 4_000,
      includeTimeline: true,
      maxTimelineEntries: 1,
    });
    expect(timelineWebhook.data.timeline).toEqual([
      {
        from: "burned",
        to: "minted",
        timestamp: 3_000,
        source: "indexer:stellar-mints",
        evidenceRef: "0xmint",
        note: "confirmed",
      },
    ]);
    expect(timelineWebhook.data.timelineTruncated).toBe(true);
    expect(compactTimeline(undefined)).toEqual([]);
  });

  it("does not append on idempotent reconcile replay with identical evidence", async () => {
    const store = new MemoryTransferStore();
    await store.create(legacyRecord({ idempotencyKey: "replay-1" }));

    const first = await reconcileTransfer(store, {
      idempotencyKey: "replay-1",
      evidence: { burnTxHash: "0xburn-replay" },
    });
    expect(first.changed).toBe(true);

    const second = await reconcileTransfer(store, {
      idempotencyKey: "replay-1",
      evidence: { burnTxHash: "0xburn-replay" },
    });
    expect(second.changed).toBe(false);
    expect(second.record.timeline).toHaveLength(1);
  });

  it("records the executor success path through attestation and mint", async () => {
    const store = new MemoryTransferStore();
    const outcome = await executeTransfer(
      kernelWithProgress(
        [
          { phase: "burned" },
          { phase: "attesting" },
          { phase: "attested", attestationHash: "0xatt-ok" },
          { phase: "minting", attestationHash: "0xatt-ok" },
        ],
        "success",
      ),
      store,
      PARAMS,
      { idempotencyKey: "success-1" },
    );

    expect(outcome.record.phase).toBe("minted");
    expect(outcome.record.timeline?.map((entry) => entry.to)).toEqual([
      "planned",
      "burning",
      "burned",
      "attesting",
      "attested",
      "minting",
      "minted",
    ]);
    expect(outcome.record.timeline?.at(-1)).toMatchObject({
      from: "minting",
      to: "minted",
      source: "executor",
      evidence: { mintTxHash: "0xmint-ok" },
    });
  });

  it("records the executor pending path after attestation", async () => {
    const store = new MemoryTransferStore();
    const outcome = await executeTransfer(
      kernelWithProgress(
        [
          { phase: "burned" },
          { phase: "attesting" },
          { phase: "attested", attestationHash: "0xatt-ok" },
        ],
        "pending",
      ),
      store,
      PARAMS,
      { idempotencyKey: "pending-1" },
    );

    expect(outcome.record.phase).toBe("pending");
    expect(outcome.record.timeline?.map((entry) => entry.to)).toEqual([
      "planned",
      "burning",
      "burned",
      "attesting",
      "attested",
      "pending",
    ]);
    expect(outcome.record.timeline?.at(-1)).toMatchObject({
      from: "attested",
      to: "pending",
      source: "executor",
    });
  });

  it("does not append on executeTransfer replay of a minted record", async () => {
    const store = new MemoryTransferStore();
    const kernel = kernelWithProgress(
      [
        { phase: "burned" },
        { phase: "attesting" },
        { phase: "attested", attestationHash: "0xatt-ok" },
        { phase: "minting", attestationHash: "0xatt-ok" },
      ],
      "success",
    );
    await executeTransfer(kernel, store, PARAMS, {
      idempotencyKey: "exec-replay",
    });
    const before = (await store.get("exec-replay"))?.timeline;

    const replay = await executeTransfer(kernel, store, PARAMS, {
      idempotencyKey: "exec-replay",
    });
    expect(replay.record.phase).toBe("minted");
    expect(replay.record.timeline).toEqual(before);
    expect(before?.at(-1)?.to).toBe("minted");
  });

  it("leaves the timeline untouched when the lease is lost mid-progress", async () => {
    class LeaseLostStore extends MemoryTransferStore {
      override async renew(): Promise<boolean> {
        return false;
      }
    }
    const store = new LeaseLostStore();
    const kernel: SettlementKernel = {
      transfer: async (_params, options) => {
        try {
          await options?.onProgress?.({
            phase: "burned",
            burnTxHash: "0xburn-lease",
          });
        } catch (err) {
          throw new TransferProgressError(err);
        }
        throw new Error("unreachable");
      },
      completeMint: async () => {
        throw new Error("unused");
      },
      resolveBurn: async () => {
        throw new Error("unused");
      },
    };

    await expect(
      executeTransfer(kernel, store, PARAMS, { idempotencyKey: "lease-1" }),
    ).rejects.toBeInstanceOf(TransferLeaseLostError);

    const stored = await store.get("lease-1");
    expect(stored?.phase).toBe("burning");
    expect(stored?.timeline?.map((entry) => entry.to)).toEqual([
      "planned",
      "burning",
    ]);
  });

  it("does not append a recoverable to recoverable entry on burn reconcile", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      legacyRecord({ idempotencyKey: "recoverable-1", phase: "recoverable" }),
    );

    const outcome = await reconcileTransfer(store, {
      idempotencyKey: "recoverable-1",
      evidence: { burnTxHash: "0xburn-recoverable" },
    });

    expect(outcome.changed).toBe(true);
    expect(outcome.record.phase).toBe("recoverable");
    expect(outcome.record.burnTxHash).toBe("0xburn-recoverable");
    expect(outcome.record.timeline ?? []).toEqual([]);
  });

  it("keys the compact evidence ref to the entry phase", () => {
    const entries: TransferTimelineEntry[] = [
      {
        from: "attesting",
        to: "burned",
        timestamp: 1_000,
        source: "reconciler",
        evidence: { burnTxHash: "0xburn-key", attestationHash: "0xatt-key" },
      },
      {
        from: "minting",
        to: "minted",
        timestamp: 2_000,
        source: "executor",
        evidence: {
          burnTxHash: "0xburn-key",
          attestationHash: "0xatt-key",
          mintTxHash: "0xmint-key",
        },
      },
    ];

    expect(compactTimeline(entries).map((entry) => entry.evidenceRef)).toEqual([
      "0xburn-key",
      "0xmint-key",
    ]);
  });

  it("rejects non-positive compact timeline limits", () => {
    const entries = [
      {
        to: "burned" as const,
        timestamp: 1_000,
        source: "executor" as const,
      },
    ];
    expect(() => compactTimeline(entries, 0)).toThrow(RangeError);
    expect(() => compactTimeline(entries, -1)).toThrow(RangeError);
    expect(() => compactTimeline(entries, 1.5)).toThrow(RangeError);
    expect(() => compactTimeline(undefined, 0)).toThrow(RangeError);
    expect(() =>
      transferWebhookEvent(legacyRecord(), {
        includeTimeline: true,
        maxTimelineEntries: 0,
      }),
    ).toThrow(RangeError);
  });

  it("flags a webhook timeline as truncated when the compact slice drops entries", () => {
    const record = legacyRecord({ idempotencyKey: "slice-1" });
    for (let index = 1; index <= 3; index += 1) {
      appendTimelineEntry(record, {
        from: "burning",
        to: "recoverable",
        source: "executor",
        timestamp: index * 1_000,
        note: `attempt-${index}`,
      });
    }

    const full = transferWebhookEvent(record, {
      id: "evt-full",
      createdAt: 4_000,
      includeTimeline: true,
    });
    expect(full.data.timeline).toHaveLength(3);
    expect(full.data.timelineTruncated).toBeUndefined();

    const sliced = transferWebhookEvent(record, {
      id: "evt-slice",
      createdAt: 4_000,
      includeTimeline: true,
      maxTimelineEntries: 2,
    });
    expect(sliced.data.timeline?.map((entry) => entry.note)).toEqual([
      "attempt-2",
      "attempt-3",
    ]);
    expect(sliced.data.timelineTruncated).toBe(true);
    expect(sliced.data.timelineOmittedCount).toBe(1);
    expect(sliced.data.timelineTruncationNote).toContain("1 earlier");
  });

  it("lists a show key beyond the first page and rejects show with paging", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-timeline-show-"));
    tempDirs.push(dir);
    const store = new FileTransferStore(dir);
    for (const key of ["show-a", "show-b", "show-c"]) {
      const record = legacyRecord({ idempotencyKey: key, createdAt: 1_000 });
      appendTimelineEntry(record, {
        from: "planned",
        to: "burning",
        source: "executor",
        timestamp: 1_000,
      });
      await store.create(record);
    }

    const keyed = captureCli();
    await expect(
      main(
        ["list", "--store-dir", dir, "--show", "show-c", "--limit", "1"],
        keyed.io,
      ),
    ).resolves.not.toBe(0);
    expect(keyed.stderr.join("")).toContain("cannot be combined");

    const direct = captureCli();
    await expect(
      main(["list", "--store-dir", dir, "--show", "show-c"], direct.io),
    ).resolves.toBe(0);
    const directOutput = direct.stdout.join("");
    expect(directOutput).toContain("show-c");
    expect(directOutput).toContain("planned->burning");
    expect(directOutput).not.toContain("No transfers.");

    const paged = captureCli();
    await expect(
      main(["list", "--store-dir", dir, "--limit", "1", "--show"], paged.io),
    ).resolves.toBe(0);
    const pagedOutput = paged.stdout.join("");
    expect(pagedOutput).toContain("nextCursor:");
    expect(pagedOutput).toContain("timeline:");
  });
});
