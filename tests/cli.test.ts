import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliDependencies, CliIo } from "../src/cli.js";
import {
  CLI_EXIT_CODES,
  main,
  parseHealthStreamsFlag,
  watchWorkerUntilSignal,
} from "../src/cli.js";
import { classifyCliError } from "../src/cli-format.js";
import {
  AttestationNotReadyError,
  IrisRequestError,
  SubmissionTimeoutError,
  TransferError,
} from "../src/errors.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferLeaseLostError,
  TransferPersistenceError,
} from "../src/execution/errors.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { FileIndexerCursorStore } from "../src/indexer/cursor.js";
import {
  IndexerCursorError,
  InvalidIndexerCursorError,
  InvalidIndexerRangeError,
  InvalidLedgerRangeError,
} from "../src/indexer/errors.js";
import {
  InvalidStateTransitionError,
  KernelError,
} from "../src/kernel/errors.js";
import type { SettlementRuntime } from "../src/runtime.js";
import { createStoreServer } from "../src/store-server.js";
import type { WorkerCycleResult } from "../src/worker.js";

const STRUCTURED = "--structured-exit-codes";
function runMain(
  argv: string[],
  io: CliIo,
  deps?: CliDependencies,
): Promise<number> {
  return main(argv.length > 0 ? [...argv, STRUCTURED] : argv, io, deps);
}

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

let directory: string;
let cursorDirectory: string;

function capture(): {
  io: CliIo;
  stdout: string[];
  stderr: string[];
} {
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

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "parabola-cli-"));
  cursorDirectory = await mkdtemp(join(tmpdir(), "parabola-cursors-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  await rm(cursorDirectory, { recursive: true, force: true });
});

describe("parabola CLI", () => {
  it("prints usage with no command", async () => {
    const output = capture();

    await expect(runMain([], output.io)).resolves.toBe(CLI_EXIT_CODES.OK);
    expect(output.stdout.join("")).toContain("Usage: parabola");
    expect(output.stdout.join("")).toContain("--output <table|json|ndjson>");
    expect(output.stderr.join("")).toBe("");
  });

  it("prints usage for the help command", async () => {
    const output = capture();

    await expect(runMain(["help"], output.io)).resolves.toBe(CLI_EXIT_CODES.OK);
    expect(output.stdout.join("")).toContain("Commands:");
    expect(output.stdout.join("")).toContain("Exit codes:");
  });

  it("rejects an unknown command with usage exit code and structured error", async () => {
    const tableOut = capture();
    await expect(runMain(["nope"], tableOut.io)).resolves.toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect(tableOut.stdout.join("")).toBe("");
    expect(tableOut.stderr.join("")).toContain(
      "error [CLI_USAGE_ERROR]: Unknown command: nope",
    );

    const jsonOut = capture();
    await expect(
      runMain(["nope", "--output", "json"], jsonOut.io),
    ).resolves.toBe(CLI_EXIT_CODES.USAGE);
    expect(jsonOut.stdout.join("")).toBe("");
    expect(JSON.parse(jsonOut.stderr.join(""))).toEqual({
      error: {
        code: "CLI_USAGE_ERROR",
        message: "Unknown command: nope",
        context: { command: "nope" },
      },
    });

    const ndjsonOut = capture();
    await expect(
      runMain(["nope", "--output=ndjson"], ndjsonOut.io),
    ).resolves.toBe(CLI_EXIT_CODES.USAGE);
    expect(ndjsonOut.stdout.join("")).toBe("");
    const lines = ndjsonOut.stderr.join("").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      error: {
        code: "CLI_USAGE_ERROR",
        message: "Unknown command: nope",
        context: { command: "nope" },
      },
    });
  });

  it("rejects invalid --output values and conflicting --json / --output", async () => {
    const invalid = capture();
    await expect(
      runMain(["list", "--output", "yaml"], invalid.io),
    ).resolves.toBe(CLI_EXIT_CODES.USAGE);
    expect(invalid.stderr.join("")).toContain(
      "--output must be table, json, or ndjson",
    );

    const conflict = capture();
    await expect(
      runMain(["list", "--json", "--output", "table"], conflict.io),
    ).resolves.toBe(CLI_EXIT_CODES.USAGE);
    expect(conflict.stdout.join("")).toBe("");
    expect(JSON.parse(conflict.stderr.join(""))).toMatchObject({
      error: {
        code: "CLI_USAGE_ERROR",
        message: "Cannot combine --json with --output table",
      },
    });
  });

  describe("list command", () => {
    it("renders table, json, --json alias, and ndjson formats", async () => {
      const empty = capture();
      await expect(
        runMain(["list", "--store-dir", directory], empty.io),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(empty.stdout.join("")).toContain("No transfers.");

      const emptyNdjson = capture();
      await expect(
        runMain(
          ["list", "--store-dir", directory, "--output", "ndjson"],
          emptyNdjson.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(emptyNdjson.stdout.join("")).toBe("");

      const store = new FileTransferStore(directory);
      await store.create(record({ idempotencyKey: "order-1" }));
      await store.create(record({ idempotencyKey: "order-2", amount: "25" }));

      const tableOut = capture();
      await expect(
        runMain(
          ["list", "--store-dir", directory, "--output", "table"],
          tableOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(tableOut.stdout.join("")).toContain("KEY\tPHASE\tROUTE");
      expect(tableOut.stdout.join("")).toContain("order-1");
      expect(tableOut.stdout.join("")).toContain("order-2");
      expect(tableOut.stderr.join("")).toBe("");

      const jsonOut = capture();
      await expect(
        runMain(
          ["list", "--store-dir", directory, "--output", "json"],
          jsonOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      const parsedJson = JSON.parse(
        jsonOut.stdout.join(""),
      ) as TransferRecord[];
      expect(parsedJson).toHaveLength(2);
      expect(jsonOut.stderr.join("")).toBe("");

      const aliasOut = capture();
      await expect(
        runMain(["list", "--store-dir", directory, "--json"], aliasOut.io),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(aliasOut.stdout.join(""))).toEqual(parsedJson);

      const ndjsonOut = capture();
      await expect(
        runMain(
          ["list", "--store-dir", directory, "--output", "ndjson"],
          ndjsonOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      const lines = ndjsonOut.stdout.join("").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(
        lines
          .map((line) => (JSON.parse(line) as TransferRecord).idempotencyKey)
          .sort(),
      ).toEqual(["order-1", "order-2"]);
      expect(ndjsonOut.stderr.join("")).toBe("");
    });

    it("returns usage exit code for unknown options and unexpected positionals", async () => {
      const bogus = capture();
      await expect(
        runMain(["list", "--store-dir", directory, "--bogus"], bogus.io),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(bogus.stderr.join("")).toContain("Unknown option: --bogus");

      const positional = capture();
      await expect(runMain(["list", "extra"], positional.io)).resolves.toBe(
        CLI_EXIT_CODES.USAGE,
      );
      expect(positional.stderr.join("")).toContain(
        "Unexpected argument: extra",
      );
    });

    it("uses a remote store for list and serve when configured", async () => {
      const store = new FileTransferStore(directory);
      await store.create(record());
      const storeServer = createStoreServer({
        transferStore: store,
        cursorStore: new FileIndexerCursorStore(cursorDirectory),
        port: 0,
        token: "cli-test-bearer-token-at-least-32-chars",
      });
      const storeAddress = await storeServer.listen();
      try {
        const listed = capture();
        await expect(
          main(
            [
              "list",
              "--store-url",
              storeAddress.url,
              "--store-token",
              "cli-test-bearer-token-at-least-32-chars",
              "--json",
            ],
            listed.io,
          ),
        ).resolves.toBe(CLI_EXIT_CODES.OK);
        const records = JSON.parse(listed.stdout.join("")) as TransferRecord[];
        expect(records[0]?.idempotencyKey).toBe("order-1");

        const served = capture();
        const running = main(
          [
            "serve",
            "--store-url",
            storeAddress.url,
            "--store-token",
            "cli-test-bearer-token-at-least-32-chars",
            "--port",
            "0",
          ],
          served.io,
        );
        for (
          let attempt = 0;
          attempt < 100 && served.stdout.length === 0;
          attempt += 1
        ) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const match = /Listening on (\S+)/.exec(served.stdout.join(""));
        expect(match).not.toBeNull();
        const response = await fetch(`${match?.[1]}/transfers`);
        expect(response.status).toBe(200);
        const body = (await response.json()) as { transfers: TransferRecord[] };
        expect(body.transfers).toHaveLength(1);

        process.emit("SIGINT");
        await expect(running).resolves.toBe(CLI_EXIT_CODES.OK);
      } finally {
        await storeServer.close();
      }
    });
  });

  describe("reconcile command", () => {
    it("renders table, json, and ndjson formats on success", async () => {
      const store = new FileTransferStore(directory);
      await store.create(record({ idempotencyKey: "order-1" }));
      await store.create(record({ idempotencyKey: "order-2" }));
      await store.create(record({ idempotencyKey: "order-3" }));

      const tableOut = capture();
      await expect(
        runMain(
          [
            "reconcile",
            "--store-dir",
            directory,
            "--key",
            "order-1",
            "--burn-tx",
            "burn-1",
            "--output",
            "table",
          ],
          tableOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(tableOut.stdout.join("")).toContain("order-1: burned (changed)");
      expect(await store.get("order-1")).toMatchObject({
        phase: "burned",
        burnTxHash: "burn-1",
      });

      const jsonOut = capture();
      await expect(
        runMain(
          [
            "reconcile",
            "--store-dir",
            directory,
            "--key",
            "order-2",
            "--burn-tx",
            "burn-2",
            "--output",
            "json",
          ],
          jsonOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(jsonOut.stdout.join(""))).toMatchObject({
        changed: true,
        record: {
          idempotencyKey: "order-2",
          phase: "burned",
          burnTxHash: "burn-2",
        },
      });

      const ndjsonOut = capture();
      await expect(
        runMain(
          [
            "reconcile",
            "--store-dir",
            directory,
            "--key",
            "order-3",
            "--burn-tx",
            "burn-3",
            "--output",
            "ndjson",
          ],
          ndjsonOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      const lines = ndjsonOut.stdout.join("").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        changed: true,
        record: {
          idempotencyKey: "order-3",
          phase: "burned",
          burnTxHash: "burn-3",
        },
      });
    });

    it("returns usage, not-found, and conflict exit codes", async () => {
      const usageOut = capture();
      await expect(
        runMain(
          ["reconcile", "--store-dir", directory, "--key", "order-1"],
          usageOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(usageOut.stderr.join("")).toContain("At least one of --burn-tx");

      const notFoundOut = capture();
      await expect(
        runMain(
          [
            "reconcile",
            "--store-dir",
            directory,
            "--key",
            "missing-key",
            "--burn-tx",
            "burn-1",
            "--output",
            "json",
          ],
          notFoundOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.NOT_FOUND);
      expect(notFoundOut.stdout.join("")).toBe("");
      expect(JSON.parse(notFoundOut.stderr.join(""))).toEqual({
        error: {
          code: "TRANSFER_NOT_FOUND",
          message: "Transfer missing-key was not found",
          context: { idempotencyKey: "missing-key" },
        },
      });

      const store = new FileTransferStore(directory);
      await store.create(
        record({
          idempotencyKey: "order-conflict",
          phase: "burned",
          burnTxHash: "burn-1",
        }),
      );
      const conflictOut = capture();
      await expect(
        runMain(
          [
            "reconcile",
            "--store-dir",
            directory,
            "--key",
            "order-conflict",
            "--burn-tx",
            "burn-different",
            "--output",
            "json",
          ],
          conflictOut.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.CONFLICT);
      expect(conflictOut.stdout.join("")).toBe("");
      expect(JSON.parse(conflictOut.stderr.join(""))).toMatchObject({
        error: {
          code: "TRANSFER_EVIDENCE_ERROR",
          context: { idempotencyKey: "order-conflict" },
        },
      });
    });
  });

  describe("resolve command", () => {
    const resolvedPayload = {
      sourceDomain: 26,
      destinationDomain: 27,
      amountRaw: 10_000_000n,
      forwardRecipient: RECIPIENT,
      attestation: {
        message: "0x1234",
        attestation: "0x5678",
        status: "complete",
      },
    };

    const mockDeps: CliDependencies = {
      createRuntime: () =>
        ({
          resolveBurn: async () => resolvedPayload,
        }) as unknown as SettlementRuntime,
    };

    it("renders table, json, and ndjson formats on success", async () => {
      const tableOut = capture();
      await expect(
        runMain(
          [
            "resolve",
            "--from",
            "arc",
            "--burn-tx",
            "0xabc",
            "--output",
            "table",
          ],
          tableOut.io,
          mockDeps,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(tableOut.stdout.join("")).toContain("source domain: 26");
      expect(tableOut.stdout.join("")).toContain("amount raw: 10000000");
      expect(tableOut.stdout.join("")).toContain(
        `forward recipient: ${RECIPIENT}`,
      );
      expect(tableOut.stdout.join("")).toContain("attestation: ready");

      const jsonOut = capture();
      await expect(
        runMain(
          [
            "resolve",
            "--from",
            "arc",
            "--burn-tx",
            "0xabc",
            "--output",
            "json",
          ],
          jsonOut.io,
          mockDeps,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(jsonOut.stdout.join(""))).toMatchObject({
        sourceDomain: 26,
        destinationDomain: 27,
        amountRaw: "10000000",
        forwardRecipient: RECIPIENT,
      });

      const ndjsonOut = capture();
      await expect(
        runMain(
          [
            "resolve",
            "--from",
            "arc",
            "--burn-tx",
            "0xabc",
            "--output",
            "ndjson",
          ],
          ndjsonOut.io,
          mockDeps,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      const lines = ndjsonOut.stdout.join("").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        sourceDomain: 26,
        amountRaw: "10000000",
      });
    });

    it("returns usage and upstream exit codes", async () => {
      const missingBurn = capture();
      await expect(
        runMain(["resolve", "--from", "arc"], missingBurn.io),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(missingBurn.stderr.join("")).toContain(
        "Missing required option --burn-tx",
      );

      const badFrom = capture();
      await expect(
        runMain(
          ["resolve", "--from", "solana", "--burn-tx", "burn-1"],
          badFrom.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(badFrom.stderr.join("")).toContain(
        "--from must be arc or stellar",
      );

      const upstreamOut = capture();
      await expect(
        runMain(
          [
            "resolve",
            "--from",
            "arc",
            "--burn-tx",
            "0xabc",
            "--output",
            "json",
          ],
          upstreamOut.io,
          {
            createRuntime: () =>
              ({
                resolveBurn: async () => {
                  throw new IrisRequestError("Iris returned 503", 503);
                },
              }) as unknown as SettlementRuntime,
          },
        ),
      ).resolves.toBe(CLI_EXIT_CODES.UPSTREAM);
      expect(upstreamOut.stdout.join("")).toBe("");
      expect(JSON.parse(upstreamOut.stderr.join(""))).toEqual({
        error: {
          code: "IRIS_REQUEST_ERROR",
          message: "Iris returned 503",
          context: { status: 503 },
        },
      });
    });
  });

  describe("sync command", () => {
    function workerDeps(cycle: WorkerCycleResult): CliDependencies {
      return {
        createWorker: (options) => ({
          async runOnce() {
            options.onCycle?.(cycle);
            return cycle;
          },
          async start() {
            options.onCycle?.(cycle);
          },
          async drain() {
            return {
              drained: true,
              completedInFlight: [],
              abandoned: [],
              elapsedMs: 0,
            };
          },
          getStatus() {
            return {
              running: false,
              draining: false,
              stopped: false,
              streams: [],
            };
          },
          stop() {},
        }),
      };
    }

    it("renders table, json, and ndjson formats and returns OK when all tasks succeed", async () => {
      const okCycle: WorkerCycleResult = {
        startedAt: 100,
        finishedAt: 200,
        tasks: [
          { task: "arc-burns", ok: true },
          { task: "arc-mints", ok: true },
        ],
      };

      const tableOut = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--output",
            "table",
          ],
          tableOut.io,
          workerDeps(okCycle),
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(tableOut.stdout.join("")).toContain("arc-burns: ok");
      expect(tableOut.stdout.join("")).toContain("arc-mints: ok");

      const jsonOut = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--output",
            "json",
          ],
          jsonOut.io,
          workerDeps(okCycle),
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(jsonOut.stdout.join(""))).toEqual(okCycle);

      const ndjsonOut = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--output",
            "ndjson",
          ],
          ndjsonOut.io,
          workerDeps(okCycle),
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      const lines = ndjsonOut.stdout.join("").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toEqual(okCycle);
    });

    it("returns PARTIAL when some tasks succeed and others fail, and ERROR when all fail", async () => {
      const partialCycle: WorkerCycleResult = {
        startedAt: 100,
        finishedAt: 200,
        tasks: [
          { task: "arc-burns", ok: true },
          {
            task: "arc-mints",
            ok: false,
            error: new IrisRequestError("upstream 502", 502),
          },
        ],
      };

      const partialOut = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--output",
            "json",
          ],
          partialOut.io,
          workerDeps(partialCycle),
        ),
      ).resolves.toBe(CLI_EXIT_CODES.PARTIAL);
      expect(JSON.parse(partialOut.stdout.join(""))).toMatchObject({
        tasks: [
          { task: "arc-burns", ok: true },
          {
            task: "arc-mints",
            ok: false,
            error: {
              code: "IRIS_REQUEST_ERROR",
              message: "upstream 502",
              context: { status: 502 },
            },
          },
        ],
      });

      const failedCycle: WorkerCycleResult = {
        startedAt: 100,
        finishedAt: 200,
        tasks: [{ task: "arc-burns", ok: false, error: new Error("rpc down") }],
      };
      const failedOut = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--output",
            "table",
          ],
          failedOut.io,
          workerDeps(failedCycle),
        ),
      ).resolves.toBe(CLI_EXIT_CODES.ERROR);
      expect(failedOut.stdout.join("")).toContain(
        "arc-burns: failed (rpc down)",
      );
    });

    it("writes watch diagnostics to stderr so stdout stays pure JSON/NDJSON", async () => {
      const okCycle: WorkerCycleResult = {
        startedAt: 100,
        finishedAt: 200,
        tasks: [{ task: "arc-burns", ok: true }],
      };

      const watchOut = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--watch",
            "--output",
            "ndjson",
          ],
          watchOut.io,
          workerDeps(okCycle),
        ),
      ).resolves.toBe(CLI_EXIT_CODES.OK);
      expect(watchOut.stderr.join("")).toContain("Watching arc on mainnet");
      const lines = watchOut.stdout.join("").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toEqual(okCycle);
    });

    it("returns usage exit code for missing start position, bad network, or disabled streams", async () => {
      const missingStart = capture();
      await expect(
        runMain(
          ["sync", "--store-dir", directory, "--cursor-dir", cursorDirectory],
          missingStart.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(missingStart.stderr.join("")).toContain(
        "At least one of --arc-start-block or --stellar-start-ledger",
      );

      const badNetwork = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--network",
            "devnet",
          ],
          badNetwork.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(badNetwork.stderr.join("")).toContain(
        "--network must be mainnet or testnet",
      );

      const allDisabled = capture();
      await expect(
        runMain(
          [
            "sync",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--arc-start-block",
            "1",
            "--no-arc-burns",
            "--no-arc-mints",
          ],
          allDisabled.io,
        ),
      ).resolves.toBe(CLI_EXIT_CODES.USAGE);
      expect(allDisabled.stderr.join("")).toContain(
        "At least one indexer stream must be configured",
      );
    });
  });

  describe("store command", () => {
    it("runs the store server in table, json, and ndjson modes until a signal arrives", async () => {
      for (const format of ["table", "json", "ndjson"] as const) {
        const { io, stdout, stderr } = capture();
        const running = runMain(
          [
            "store",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--port",
            "0",
            "--output",
            format,
          ],
          io,
        );

        for (
          let attempt = 0;
          attempt < 100 && stdout.length === 0;
          attempt += 1
        ) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        let url: string | undefined;
        if (format === "table") {
          const match = /Listening on (\S+)/.exec(stdout.join(""));
          expect(match).not.toBeNull();
          url = match?.[1];
        } else {
          const parsed = JSON.parse(stdout.join("")) as {
            status: string;
            url: string;
          };
          expect(parsed.status).toBe("listening");
          url = parsed.url;
          if (format === "ndjson") {
            expect(stdout.join("").trim().split("\n")).toHaveLength(1);
          }
        }
        expect(stderr.join("")).toBe("");
        const response = await fetch(`${url}/health`);
        expect(response.status).toBe(200);

        process.emit("SIGINT");
        await expect(running).resolves.toBe(CLI_EXIT_CODES.OK);
      }
    });

    it("rejects unknown store options with usage exit code", async () => {
      const { io, stderr } = capture();
      await expect(runMain(["store", "--bogus", "1"], io)).resolves.toBe(
        CLI_EXIT_CODES.USAGE,
      );
      expect(stderr.join("")).toContain("Unknown option: --bogus");
    });
  });

  describe("serve command", () => {
    it("runs the HTTP API in table, json, and ndjson modes until a signal arrives", async () => {
      for (const format of ["table", "json", "ndjson"] as const) {
        const { io, stdout, stderr } = capture();
        const running = runMain(
          [
            "serve",
            "--store-dir",
            directory,
            "--cursor-dir",
            cursorDirectory,
            "--port",
            "0",
            "--token",
            "cli-test-bearer-token-at-least-32-chars",
            "--output",
            format,
          ],
          io,
        );

        for (
          let attempt = 0;
          attempt < 100 && stdout.length === 0;
          attempt += 1
        ) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        let url: string | undefined;
        if (format === "table") {
          const match = /Listening on (\S+)/.exec(stdout.join(""));
          expect(match).not.toBeNull();
          url = match?.[1];
        } else {
          const parsed = JSON.parse(stdout.join("")) as {
            status: string;
            url: string;
          };
          expect(parsed.status).toBe("listening");
          url = parsed.url;
          if (format === "ndjson") {
            expect(stdout.join("").trim().split("\n")).toHaveLength(1);
          }
        }
        expect(stderr.join("")).toBe("");

        const health = await fetch(`${url}/health`);
        expect(health.status).toBe(200);
        const denied = await fetch(`${url}/transfers/order-1`);
        expect(denied.status).toBe(401);
        const missing = await fetch(`${url}/transfers/order-1`, {
          headers: {
            authorization: "Bearer cli-test-bearer-token-at-least-32-chars",
          },
        });
        expect(missing.status).toBe(404);

        process.emit("SIGINT");
        await expect(running).resolves.toBe(CLI_EXIT_CODES.OK);
      }
    });

    it("rejects unknown serve options with usage exit code", async () => {
      const { io, stderr } = capture();
      await expect(runMain(["serve", "--bogus", "1"], io)).resolves.toBe(
        CLI_EXIT_CODES.USAGE,
      );
      expect(stderr.join("")).toContain("Unknown option: --bogus");
    });
  });

  describe("error taxonomy classification", () => {
    it("maps shared domain errors to stable codes, exit codes, and context", () => {
      expect(classifyCliError(new InvalidIdempotencyKeyError())).toMatchObject({
        exitCode: CLI_EXIT_CODES.USAGE,
        payload: { code: "INVALID_IDEMPOTENCY_KEY" },
      });
      expect(
        classifyCliError(new TransferConflictError("in_progress", record())),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.CONFLICT,
        payload: {
          code: "TRANSFER_CONFLICT",
          context: { idempotencyKey: "order-1", reason: "in_progress" },
        },
      });
      expect(
        classifyCliError(new TransferLeaseLostError("order-1")),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.CONFLICT,
        payload: {
          code: "TRANSFER_LEASE_LOST",
          context: { idempotencyKey: "order-1" },
        },
      });
      expect(
        classifyCliError(new TransferPersistenceError("disk full", record())),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.ERROR,
        payload: {
          code: "TRANSFER_PERSISTENCE_ERROR",
          context: { idempotencyKey: "order-1", phase: "planned" },
        },
      });
      expect(
        classifyCliError(
          new InvalidStateTransitionError("planned", "MINT_STARTED"),
        ),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.CONFLICT,
        payload: {
          code: "INVALID_STATE_TRANSITION",
          context: { from: "planned", event: "MINT_STARTED" },
        },
      });
      expect(
        classifyCliError(
          new KernelError("bad transition", "INVALID_STATE_TRANSITION"),
        ),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.CONFLICT,
        payload: { code: "INVALID_STATE_TRANSITION" },
      });
      expect(
        classifyCliError(new AttestationNotReadyError("pending", "0xburn")),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.UPSTREAM,
        payload: {
          code: "ATTESTATION_NOT_READY",
          context: { burnTxHash: "0xburn" },
        },
      });
      expect(
        classifyCliError(new SubmissionTimeoutError("timed out", "0xtx")),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.UPSTREAM,
        payload: { code: "SUBMISSION_TIMEOUT", context: { hash: "0xtx" } },
      });
      expect(
        classifyCliError(
          new TransferError(
            "mint failed",
            "0xburn",
            "0xatt",
            "ATTESTATION_NOT_READY",
          ),
        ),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.UPSTREAM,
        payload: {
          code: "ATTESTATION_NOT_READY",
          context: { burnTxHash: "0xburn", attestationHash: "0xatt" },
        },
      });
      expect(
        classifyCliError(new InvalidIndexerRangeError(10n, 5n)),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.USAGE,
        payload: { code: "INVALID_INDEXER_RANGE" },
      });
      expect(
        classifyCliError(new InvalidLedgerRangeError(10, 5)),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.USAGE,
        payload: { code: "INVALID_LEDGER_RANGE" },
      });
      expect(
        classifyCliError(new InvalidIndexerCursorError("corrupt")),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.CONFLICT,
        payload: { code: "INVALID_INDEXER_CURSOR" },
      });
      expect(
        classifyCliError(new IndexerCursorError("mismatch")),
      ).toMatchObject({
        exitCode: CLI_EXIT_CODES.CONFLICT,
        payload: { code: "INDEXER_CURSOR_ERROR" },
      });
      expect(classifyCliError("unexpected string")).toMatchObject({
        exitCode: CLI_EXIT_CODES.ERROR,
        payload: { code: "INTERNAL_ERROR", message: "unexpected string" },
      });
    });
  });
});

describe("legacy exit codes", () => {
  it("returns 1 for errors unless the structured flag is set", async () => {
    const out = capture();
    await expect(main(["nope"], out.io)).resolves.toBe(CLI_EXIT_CODES.ERROR);
    const structured = capture();
    await expect(main(["nope", STRUCTURED], structured.io)).resolves.toBe(
      CLI_EXIT_CODES.USAGE,
    );
  });

  it("documents simulate in usage and rejects unknown simulate options", async () => {
    const help = capture();
    await expect(main(["help"], help.io)).resolves.toBe(0);
    expect(help.stdout.join("")).toContain("simulate");

    const bogus = capture();
    await expect(main(["simulate", "--bogus", "1"], bogus.io)).resolves.toBe(1);
    expect(bogus.stderr.join("")).toContain("Unknown option: --bogus");
  });

  it("exits non-zero and reports abandoned streams when shutdown drain exceeds deadline", async () => {
    const { io, stderr } = capture();
    const listeners = new Map<string, () => void>();
    const signalTarget = {
      once(event: "SIGINT" | "SIGTERM", listener: () => void) {
        listeners.set(event, listener);
      },
      off(event: "SIGINT" | "SIGTERM") {
        listeners.delete(event);
      },
    };

    const fakeWorker = {
      start: () => new Promise<void>(() => {}),
      drain: async () => ({
        drained: false,
        completedInFlight: ["arc-mints" as const],
        abandoned: ["arc-burns" as const],
        elapsedMs: 100,
      }),
    };

    const exitPromise = watchWorkerUntilSignal(
      fakeWorker,
      100,
      io,
      signalTarget,
    );
    listeners.get("SIGTERM")?.();
    await expect(exitPromise).resolves.toBe(1);
    expect(stderr.join("")).toContain("abandoned streams: arc-burns");
  });

  it("parses and validates --health-streams for serve", async () => {
    expect(
      parseHealthStreamsFlag("arc:burns,stellar:mints", "testnet"),
    ).toEqual([
      { chain: "arc", kind: "burns", network: "testnet" },
      { chain: "stellar", kind: "mints", network: "testnet" },
    ]);
    const { io, stderr } = capture();
    await expect(
      main(["serve", "--health-streams", "bad:stream"], io),
    ).resolves.toBe(1);
    expect(stderr.join("")).toContain("Invalid --health-streams entry");
  });

  it("filters listed records by metadata, tags, and search", async () => {
    const store = new FileTransferStore(directory);
    await store.create(
      record({
        idempotencyKey: "order-1",
        metadata: { order_id: "order-123", customer: "acme" },
        tags: ["payroll", "eu-west"],
      }),
    );
    await store.create(
      record({
        idempotencyKey: "order-2",
        metadata: { order_id: "order-456" },
        tags: ["payroll"],
      }),
    );
    await store.create(record({ idempotencyKey: "order-3" }));

    const byTag = capture();
    await expect(
      main(
        ["list", "--store-dir", directory, "--tag", "payroll", "--json"],
        byTag.io,
      ),
    ).resolves.toBe(0);
    expect(
      (JSON.parse(byTag.stdout.join("")) as TransferRecord[]).map(
        (item) => item.idempotencyKey,
      ),
    ).toEqual(["order-1", "order-2"]);

    const byMetadata = capture();
    await expect(
      main(
        [
          "list",
          "--store-dir",
          directory,
          "--metadata",
          "customer=acme",
          "--metadata",
          "order_id=order-123",
          "--json",
        ],
        byMetadata.io,
      ),
    ).resolves.toBe(0);
    expect(
      (JSON.parse(byMetadata.stdout.join("")) as TransferRecord[]).map(
        (item) => item.idempotencyKey,
      ),
    ).toEqual(["order-1"]);

    const bySearch = capture();
    await expect(
      main(
        ["list", "--store-dir", directory, "--search", "ORDER-456", "--json"],
        bySearch.io,
      ),
    ).resolves.toBe(0);
    expect(
      (JSON.parse(bySearch.stdout.join("")) as TransferRecord[]).map(
        (item) => item.idempotencyKey,
      ),
    ).toEqual(["order-2"]);

    const text = capture();
    await expect(
      main(["list", "--store-dir", directory, "--tag", "eu-west"], text.io),
    ).resolves.toBe(0);
    expect(text.stdout.join("")).toContain("order-1");
    expect(text.stdout.join("")).toContain("payroll,eu-west");
  });

  it("rejects malformed metadata filters", async () => {
    const { io, stderr } = capture();
    await expect(
      main(["list", "--store-dir", directory, "--metadata", "missing"], io),
    ).resolves.toBe(1);
    expect(stderr.join("")).toContain("--metadata must be key=value");
  });

  it("filters and paginates parabola list and rejects invalid filter combinations", async () => {
    const store = new FileTransferStore(directory);
    await store.put(
      record({
        idempotencyKey: "a1",
        phase: "planned",
        network: "testnet",
        createdAt: 1_000,
      }),
    );
    await store.put(
      record({
        idempotencyKey: "a2",
        phase: "minted",
        network: "mainnet",
        createdAt: 2_000,
      }),
    );
    await store.put(
      record({
        idempotencyKey: "a3",
        phase: "minted",
        network: "mainnet",
        createdAt: 3_000,
      }),
    );

    const { io, stdout } = capture();
    await expect(
      main(
        [
          "list",
          "--store-dir",
          directory,
          "--phase",
          "minted",
          "--order",
          "desc",
          "--limit",
          "1",
          "--json",
        ],
        io,
      ),
    ).resolves.toBe(0);
    const parsed = JSON.parse(stdout.join("")) as {
      transfers: Array<{ idempotencyKey: string }>;
      nextCursor?: string;
    };
    expect(parsed.transfers.map((t) => t.idempotencyKey)).toEqual(["a3"]);
    expect(parsed.nextCursor).toBeTypeOf("string");

    const invalid = capture();
    await expect(
      main(
        [
          "list",
          "--store-dir",
          directory,
          "--created-after",
          "5000",
          "--created-before",
          "1000",
        ],
        invalid.io,
      ),
    ).resolves.toBe(1);
    expect(invalid.stderr.join("")).toContain(
      "createdAfter must not be greater than createdBefore",
    );
  });

  it("prints the API and store OpenAPI 3.1 documents", async () => {
    const apiOut = capture();
    await expect(main(["openapi"], apiOut.io)).resolves.toBe(0);
    const apiDoc = JSON.parse(apiOut.stdout.join("")) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(apiDoc.openapi).toBe("3.1.0");
    expect(apiDoc.paths["/openapi.json"]).toBeDefined();
    expect(apiDoc.paths["/index/arc/{kind}"]).toBeDefined();

    const storeOut = capture();
    await expect(
      main(["openapi", "--server", "store"], storeOut.io),
    ).resolves.toBe(0);
    const storeDoc = JSON.parse(storeOut.stdout.join("")) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(storeDoc.openapi).toBe("3.1.0");
    expect(storeDoc.paths["/cursors/{stream}"]).toBeDefined();
  });

  it("rejects an invalid openapi --server value", async () => {
    const { io, stderr } = capture();
    await expect(main(["openapi", "--server", "other"], io)).resolves.toBe(1);
    expect(stderr.join("")).toContain("--server must be api or store");
  });
});

describe("sync stream options", () => {
  it("rejects an invalid --arc-mode value", async () => {
    const output = capture();

    await expect(
      main(
        [
          "sync",
          "--store-dir",
          directory,
          "--cursor-dir",
          cursorDirectory,
          "--arc-start-block",
          "1",
          "--arc-mode",
          "websocket",
        ],
        output.io,
      ),
    ).resolves.toBe(1);
    expect(output.stderr.join("")).toContain(
      "--arc-mode must be poll or stream",
    );
  });

  it("rejects disabling every configured stream", async () => {
    const output = capture();

    await expect(
      main(
        [
          "sync",
          "--store-dir",
          directory,
          "--cursor-dir",
          cursorDirectory,
          "--arc-start-block",
          "1",
          "--no-arc-burns",
          "--no-arc-mints",
        ],
        output.io,
      ),
    ).resolves.toBe(1);
    expect(output.stderr.join("")).toContain(
      "At least one indexer stream must be configured",
    );
  });
});

describe("parabola export", () => {
  async function seed(): Promise<void> {
    const store = new FileTransferStore(directory);
    await store.create(
      record({
        idempotencyKey: "early",
        createdAt: Date.parse("2026-01-01T00:00:00Z"),
        updatedAt: Date.parse("2026-01-01T00:01:00Z"),
      }),
    );
    await store.create(
      record({
        idempotencyKey: "in, range",
        createdAt: Date.parse("2026-02-01T00:00:00Z"),
        updatedAt: Date.parse("2026-02-01T00:02:00Z"),
      }),
    );
    await store.create(
      record({
        idempotencyKey: "late",
        createdAt: Date.parse("2026-03-01T00:00:00Z"),
        updatedAt: Date.parse("2026-03-01T00:01:00Z"),
      }),
    );
  }

  it("writes the range as CSV to --out and reports the count on stderr", async () => {
    await seed();
    const file = join(cursorDirectory, "export.csv");
    const out = capture();
    const code = await runMain(
      [
        "export",
        "--store-dir",
        directory,
        "--from",
        "2026-01-15T00:00:00Z",
        "--to",
        "2026-02-15T00:00:00Z",
        "--format",
        "csv",
        "--out",
        file,
      ],
      out.io,
    );

    expect(code).toBe(CLI_EXIT_CODES.OK);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines[0]).toBe(
      "schemaVersion,idempotencyKey,route,from,to,network,amount,fee,transferMode,recipient,sourceAddress,burnTxHash,attestationHash,mintTxHash,createdAt,updatedAt,durationMs,phase,error",
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"in, range"');
    expect(out.stdout.join("")).toBe("");
    expect(out.stderr.join("")).toContain(
      "Exported 1 transfer (csv, schema 1.0)",
    );
  });

  it("streams NDJSON to stdout by default, with epoch-millisecond bounds", async () => {
    await seed();
    const out = capture();
    const code = await runMain(
      [
        "export",
        "--store-dir",
        directory,
        "--from",
        String(Date.parse("2026-01-15T00:00:00Z")),
      ],
      out.io,
    );

    expect(code).toBe(CLI_EXIT_CODES.OK);
    const rows = out.stdout
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { idempotencyKey: string });
    expect(rows.map((row) => row.idempotencyKey)).toEqual([
      "in, range",
      "late",
    ]);
  });

  it("rejects an unknown format", async () => {
    const out = capture();
    const code = await runMain(
      ["export", "--store-dir", directory, "--format", "xml"],
      out.io,
    );

    expect(code).not.toBe(CLI_EXIT_CODES.OK);
    expect(out.stderr.join("")).toContain("Invalid export format");
  });
});
