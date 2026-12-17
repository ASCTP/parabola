import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main as runCli } from "../../src/cli.js";
import {
  FileTransferStore,
  MemoryTransferStore,
  createDirectoryArchiveSink,
  createFunctionArchiveSink,
  importArchivedTransfers,
  pruneTransfers,
  type TransferRecord,
} from "../../src/execution/index.js";
import { MemoryLogger, MemoryMetrics } from "../../src/observability.js";

const DAY_MS = 86_400_000;

function makeRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  const base = Date.UTC(2026, 0, 1);
  return {
    idempotencyKey: overrides.idempotencyKey ?? "order-1",
    phase: overrides.phase ?? "minted",
    from: overrides.from ?? "arc",
    to: overrides.to ?? "stellar",
    network: overrides.network ?? "testnet",
    amount: overrides.amount ?? "25.00",
    recipient:
      overrides.recipient ??
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    createdAt: overrides.createdAt ?? base,
    updatedAt: overrides.updatedAt ?? base,
    ...overrides,
  };
}

describe("pruneTransfers retention, archival, and safety guarantees", () => {
  const now = Date.UTC(2026, 1, 15); // 45 days after Jan 1, 2026

  it("never selects non-terminal or actively leased records, and emits metrics & logs", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();
    const logger = new MemoryLogger();
    const archivedRecords: TransferRecord[] = [];

    await store.put(
      makeRecord({
        idempotencyKey: "old-minted",
        phase: "minted",
        updatedAt: now - 40 * DAY_MS,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "old-failed",
        phase: "failed",
        updatedAt: now - 35 * DAY_MS,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "old-non-terminal",
        phase: "attesting",
        updatedAt: now - 40 * DAY_MS,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "old-leased",
        phase: "minted",
        updatedAt: now - 40 * DAY_MS,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "recent-minted",
        phase: "minted",
        updatedAt: now - 5 * DAY_MS,
      }),
    );

    await store.claim("old-leased", "worker-1", 60_000);

    const summary = await pruneTransfers(store, {
      olderThanDays: 30,
      now,
      archive: createFunctionArchiveSink((records) => {
        archivedRecords.push(...records);
      }),
      metrics,
      logger,
    });

    expect(summary).toMatchObject({
      scanned: 5,
      eligible: 2,
      archived: 2,
      deleted: 2,
      skippedNonTerminal: 1,
      skippedTooNew: 1,
      skippedLeased: 1,
      dryRun: false,
    });
    expect(archivedRecords.map((r) => r.idempotencyKey).sort()).toEqual([
      "old-failed",
      "old-minted",
    ]);

    // Remaining records are intact
    expect((await store.list()).map((r) => r.idempotencyKey).sort()).toEqual([
      "old-leased",
      "old-non-terminal",
      "recent-minted",
    ]);

    expect(
      metrics
        .snapshot()
        .find((s) => s.name === "parabola_transfers_archived_total")?.value,
    ).toBe(2);
    expect(
      metrics
        .snapshot()
        .find((s) => s.name === "parabola_transfers_pruned_total")?.value,
    ).toBe(2);
    expect(logger.snapshot()[0]?.event).toBe("transfers.pruned");
  });

  it("leaves every record in place when the archive sink fails", async () => {
    const store = new MemoryTransferStore();
    await store.put(
      makeRecord({
        idempotencyKey: "old-1",
        phase: "minted",
        updatedAt: now - 40 * DAY_MS,
      }),
    );

    await expect(
      pruneTransfers(store, {
        olderThanDays: 30,
        now,
        archive: createFunctionArchiveSink(() => {
          throw new Error("disk full");
        }),
      }),
    ).rejects.toThrow("disk full");

    expect(await store.get("old-1")).toBeDefined();
  });

  it("writes daily NDJSON archive files and re-imports them via importArchivedTransfers and CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "parabola-prune-"));
    const storeDir = join(root, "store");
    const archiveDir = join(root, "archive");

    try {
      const store = new FileTransferStore(storeDir);
      await store.put(
        makeRecord({
          idempotencyKey: "day1-rec",
          phase: "minted",
          updatedAt: Date.UTC(2025, 0, 10),
        }),
      );
      await store.put(
        makeRecord({
          idempotencyKey: "day2-rec",
          phase: "failed",
          updatedAt: Date.UTC(2025, 0, 11),
        }),
      );

      const makeIo = () => {
        let stdout = "";
        let stderr = "";
        return {
          io: {
            stdout: {
              write(chunk: string) {
                stdout += chunk;
              },
            },
            stderr: {
              write(chunk: string) {
                stderr += chunk;
              },
            },
          },
          getStdout: () => stdout,
          getStderr: () => stderr,
        };
      };

      // Dry-run (no --yes) prints counts and changes nothing
      const dry = makeIo();
      expect(
        await runCli(
          [
            "store",
            "prune",
            "--store-dir",
            storeDir,
            "--older-than",
            "30",
            "--archive-dir",
            archiveDir,
          ],
          dry.io,
        ),
      ).toBe(0);
      expect(dry.getStdout()).toContain("[dry-run]");
      expect(dry.getStdout()).toContain("eligible: 2");
      expect(await store.list()).toHaveLength(2);

      // Actual run with --yes archives to daily NDJSON files and deletes
      const live = makeIo();
      expect(
        await runCli(
          [
            "store",
            "prune",
            "--store-dir",
            storeDir,
            "--older-than",
            "30",
            "--archive-dir",
            archiveDir,
            "--yes",
            "--json",
          ],
          live.io,
        ),
      ).toBe(0);
      expect(JSON.parse(live.getStdout())).toMatchObject({
        archived: 2,
        deleted: 2,
        dryRun: false,
      });
      expect(await store.list()).toHaveLength(0);

      const files = (await readdir(archiveDir)).sort();
      expect(files).toEqual([
        "transfers-2025-01-10.ndjson",
        "transfers-2025-01-11.ndjson",
      ]);

      // Re-import via CLI
      const imp = makeIo();
      expect(
        await runCli(
          [
            "store",
            "import",
            "--store-dir",
            storeDir,
            "--from",
            archiveDir,
            "--json",
          ],
          imp.io,
        ),
      ).toBe(0);
      expect(JSON.parse(imp.getStdout())).toEqual({ imported: 2, skipped: 0 });
      expect(await store.list()).toHaveLength(2);

      // Re-importing again skips duplicates
      const again = await importArchivedTransfers(store, archiveDir);
      expect(again).toEqual({ imported: 0, skipped: 2 });

      // Invalid options
      expect(() => createDirectoryArchiveSink("")).toThrow(RangeError);
      await expect(
        pruneTransfers(store, { olderThanDays: -1 }),
      ).rejects.toThrow(RangeError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
