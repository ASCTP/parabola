import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main as runCli } from "../src/cli.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import {
  ENTER_ALT_SCREEN,
  EXIT_ALT_SCREEN,
  formatAge,
  hashFragment,
  renderPlainTable,
  renderWatchFrame,
  runWatch,
  type WatchSnapshot,
  type WatchTerminalInput,
  type WatchTerminalOutput,
} from "../src/watch.js";

function makeRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  const base = 1_700_000_000_000;
  return {
    idempotencyKey: overrides.idempotencyKey ?? "order-1",
    phase: overrides.phase ?? "attesting",
    from: overrides.from ?? "arc",
    to: overrides.to ?? "stellar",
    network: overrides.network ?? "testnet",
    amount: overrides.amount ?? "42.50",
    recipient:
      overrides.recipient ??
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    burnTxHash:
      overrides.burnTxHash ??
      "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    createdAt: overrides.createdAt ?? base - 120_000,
    updatedAt: overrides.updatedAt ?? base - 30_000,
    ...overrides,
  };
}

function makeFakeTerminal(isTTY = true) {
  const emitter = new EventEmitter();
  const rawModes: boolean[] = [];
  let output = "";

  const stdin: WatchTerminalInput = {
    isTTY,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode);
    },
    resume: vi.fn(),
    pause: vi.fn(),
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
  };
  const stdout: WatchTerminalOutput = {
    isTTY,
    columns: 90,
    rows: 24,
    write: (chunk: string) => {
      output += chunk;
    },
  };

  return {
    stdin,
    stdout,
    rawModes,
    sendKey: (key: string) => emitter.emit("data", key),
    getOutput: () => output,
  };
}

describe("watch pure rendering with fixed widths", () => {
  const now = 1_700_000_000_000;
  const snapshot: WatchSnapshot = {
    now,
    transfers: [
      makeRecord({
        idempotencyKey: "order-old",
        phase: "minted",
        updatedAt: now - 3_660_000,
        mintTxHash: "0xabcdef1234567890abcdef1234567890",
      }),
      makeRecord({
        idempotencyKey: "order-new",
        phase: "attesting",
        updatedAt: now - 45_000,
        error: "waiting on iris",
      }),
    ],
    streams: [
      { stream: "arc-burns", position: "12345", lagMs: 12_000 },
      { stream: "stellar-mints", position: "98765", lagMs: 95_000 },
    ],
  };

  it("renders a fixed-width interactive frame ordered by updatedAt descending", () => {
    const frame = renderWatchFrame(
      snapshot,
      { selectedIndex: 0, detailOpen: false, allowReconcile: true },
      { width: 88 },
    );

    const lines = frame.split("\n");
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(88);
    }
    expect(frame).toMatchInlineSnapshot(`
      "PARABOLA WATCH  total:2  phases:[attesting:1 minted:1]
      streams: arc-burns@12345 (lag 12s) | stellar-mints@98765 (lag 1m35s)
      ========================================================================================
        KEY              PHASE       ROUTE        AMOUNT     AGE     BURN         MINT
      > order-new        attesting   arc->stellar 42.50      45s     0x1234..cdef -
        order-old        minted      arc->stellar 42.50      1h1m    0x1234..cdef 0xabcd..7890
      ----------------------------------------------------------------------------------------
      [j/k or arrows] move  [Enter] details  [r] reconcile  [q] quit"
    `);
  });

  it("renders the transfer detail pane and status message within fixed width", () => {
    const frame = renderWatchFrame(
      snapshot,
      {
        selectedIndex: 0,
        detailOpen: true,
        allowReconcile: false,
        statusMessage: "Reconcile disabled (pass --allow-reconcile)",
      },
      { width: 80 },
    );

    for (const line of frame.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
    expect(frame).toContain("DETAIL: order-new");
    expect(frame).toContain("error: waiting on iris");
    expect(frame).toContain(
      "status: Reconcile disabled (pass --allow-reconcile)",
    );
  });

  it("renders plain non-TTY table without ANSI sequences and formats ages/hashes", () => {
    const plain = renderPlainTable(snapshot, { width: 88 });
    expect(plain).not.toContain("\x1b[");
    expect(plain).toContain("order-new");
    expect(plain).toContain("order-old");

    expect(formatAge(5_000)).toBe("5s");
    expect(formatAge(125_000)).toBe("2m5s");
    expect(formatAge(7_500_000)).toBe("2h5m");
    expect(formatAge(90_000_000)).toBe("1d1h");
    expect(hashFragment(undefined)).toBe("-");
    expect(hashFragment("0x123456")).toBe("0x123456");
    expect(hashFragment("0x1234567890abcdef")).toBe("0x1234..cdef");
  });
});

describe("watch interactive lifecycle, keyboard navigation, and terminal restoration", () => {
  it("handles keyboard navigation, detail toggle, opt-in reconcile, and restores terminal on quit", async () => {
    const term = makeFakeTerminal(true);
    const now = 1_700_000_000_000;
    const onReconcile = vi.fn(async (record: TransferRecord) => {
      return `${record.idempotencyKey}: reconciled`;
    });

    const runPromise = runWatch({
      loadSnapshot: async () => ({
        now,
        transfers: [
          makeRecord({ idempotencyKey: "t1", updatedAt: now - 10_000 }),
          makeRecord({ idempotencyKey: "t2", updatedAt: now - 20_000 }),
        ],
        streams: [],
      }),
      onReconcile,
      allowReconcile: true,
      intervalMs: 60_000,
      stdin: term.stdin,
      stdout: term.stdout,
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    term.sendKey("j");
    term.sendKey("\r");
    term.sendKey("r");
    await new Promise((resolve) => setTimeout(resolve, 20));
    term.sendKey("q");

    expect(await runPromise).toBe(0);
    expect(onReconcile).toHaveBeenCalledTimes(1);
    expect(onReconcile.mock.calls[0]?.[0]?.idempotencyKey).toBe("t2");
    expect(term.getOutput()).toContain(ENTER_ALT_SCREEN);
    expect(term.getOutput()).toContain(EXIT_ALT_SCREEN);
    expect(term.getOutput()).toContain("DETAIL: t2");
    expect(term.rawModes).toEqual([true, false]);
  });

  it("restores terminal state on AbortSignal / SIGINT and on refresh exceptions", async () => {
    // 1. Signal exit
    const term1 = makeFakeTerminal(true);
    const controller = new AbortController();
    const p1 = runWatch({
      loadSnapshot: async () => ({
        now: Date.now(),
        transfers: [],
        streams: [],
      }),
      intervalMs: 60_000,
      stdin: term1.stdin,
      stdout: term1.stdout,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect(await p1).toBe(0);
    expect(term1.getOutput()).toContain(EXIT_ALT_SCREEN);
    expect(term1.rawModes).toEqual([true, false]);

    // 2. Exception during loadSnapshot still restores terminal
    const term2 = makeFakeTerminal(true);
    await expect(
      runWatch({
        loadSnapshot: async () => {
          throw new Error("store read failed");
        },
        intervalMs: 60_000,
        stdin: term2.stdin,
        stdout: term2.stdout,
      }),
    ).rejects.toThrow("store read failed");
    expect(term2.getOutput()).toContain(EXIT_ALT_SCREEN);
    expect(term2.rawModes).toEqual([true, false]);
  });

  it("falls back to single plain table print when stdout is not a TTY via CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-watch-cli-"));
    try {
      const store = new FileTransferStore(dir);
      await store.put(makeRecord({ idempotencyKey: "cli-w-1" }));

      let stdout = "";
      let stderr = "";
      const io = {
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
      };

      const code = await runCli(["watch", "--store-dir", dir], io);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("PARABOLA WATCH");
      expect(stdout).toContain("cli-w-1");
      expect(stdout).not.toContain(ENTER_ALT_SCREEN);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
