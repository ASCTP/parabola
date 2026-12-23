import {
  concat,
  encodeAbiParameters,
  encodeEventTopics,
  numberToHex,
  type Hex,
} from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  ARC_MAINNET,
  ARC_TESTNET,
  STELLAR_DOMAIN,
  stellarConfig,
} from "../../src/constants.js";
import type { TransferRecord } from "../../src/execution/contracts.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { depositForBurnEvent } from "../../src/indexer/arc-burns.js";
import { messageReceivedEvent } from "../../src/indexer/arc-mints.js";
import {
  watchArcBurns,
  watchArcMints,
  type ArcLogSubscription,
  type ArcLogSubscriptionParams,
  type ArcLogSubscriptionTransport,
  type ArcStreamState,
  type ArcWatchEvent,
} from "../../src/indexer/arc-watch.js";
import type { ArcRawLog } from "../../src/indexer/contracts.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import { MemoryLogger, MemoryMetrics } from "../../src/observability.js";
import type { Network } from "../../src/types.js";
import {
  encodeStellarForwardHook,
  evmAddressToBytes32,
  stellarAddressToBytes32,
} from "../../src/utils/encoding.js";

const STELLAR_RECIPIENT =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const STELLAR_RECIPIENT_2 =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const EVM_DEPOSITOR = "0x1111111111111111111111111111111111111111" as const;
const EVM_RECIPIENT = "0x2222222222222222222222222222222222222222" as const;
const ZERO_BYTES32 = `0x${"00".repeat(32)}` as const;

function txHash(char: string): Hex {
  return `0x${char.repeat(64)}` as Hex;
}

function blockHash(blockNumber: bigint, salt = 0): Hex {
  const value = blockNumber + BigInt(salt) * 1_000_000n;
  return `0x${value.toString(16).padStart(64, "0")}` as Hex;
}

function burnRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "burn-1",
    phase: "burning",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10",
    recipient: STELLAR_RECIPIENT,
    sourceAddress: EVM_DEPOSITOR,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function mintRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "mint-1",
    phase: "burned",
    from: "stellar",
    to: "arc",
    network: "testnet",
    amount: "10",
    recipient: EVM_RECIPIENT,
    sourceAddress: STELLAR_RECIPIENT,
    burnTxHash: "stellar-burn-1",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function encodeBurnRawLog(params: {
  network?: Network;
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash?: Hex | null;
  logIndex?: number | null;
  removed?: boolean;
  depositor?: Hex;
  amount?: bigint;
  recipient?: string;
}): ArcRawLog {
  const network = params.network ?? "testnet";
  const arc = network === "mainnet" ? ARC_MAINNET : ARC_TESTNET;
  const depositor = params.depositor ?? EVM_DEPOSITOR;
  const amount = params.amount ?? 10_000_000n;
  const recipient = params.recipient ?? STELLAR_RECIPIENT;

  const topics = encodeEventTopics({
    abi: [depositForBurnEvent],
    eventName: "DepositForBurn",
    args: {
      burnToken: arc.usdc,
      depositor,
      minFinalityThreshold: 2000,
    },
  }) as Hex[];

  const data = encodeAbiParameters(
    [
      { name: "amount", type: "uint256" },
      { name: "mintRecipient", type: "bytes32" },
      { name: "destinationDomain", type: "uint32" },
      { name: "destinationTokenMessenger", type: "bytes32" },
      { name: "destinationCaller", type: "bytes32" },
      { name: "maxFee", type: "uint256" },
      { name: "hookData", type: "bytes" },
    ],
    [
      amount,
      stellarAddressToBytes32(stellarConfig(network).cctpForwarder),
      STELLAR_DOMAIN,
      ZERO_BYTES32,
      ZERO_BYTES32,
      100n,
      encodeStellarForwardHook(recipient),
    ],
  );

  return {
    address: arc.tokenMessengerV2,
    blockNumber: params.blockNumber,
    blockHash:
      params.blockHash === undefined
        ? blockHash(params.blockNumber)
        : params.blockHash,
    transactionHash: params.transactionHash,
    logIndex: params.logIndex === undefined ? 0 : params.logIndex,
    removed: params.removed ?? false,
    topics,
    data,
  };
}

function encodeMintRawLog(params: {
  network?: Network;
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash?: Hex | null;
  logIndex?: number | null;
  removed?: boolean;
  recipient?: Hex;
  amount?: bigint;
  hookData?: Hex;
}): ArcRawLog {
  const network = params.network ?? "testnet";
  const arc = network === "mainnet" ? ARC_MAINNET : ARC_TESTNET;
  const stellar = stellarConfig(network);
  const recipient = params.recipient ?? EVM_RECIPIENT;
  const amount = params.amount ?? 10_000_000n;

  const messageBody = concat([
    numberToHex(1, { size: 4 }),
    stellarAddressToBytes32(stellar.usdc),
    evmAddressToBytes32(recipient),
    numberToHex(amount, { size: 32 }),
    ZERO_BYTES32,
    ZERO_BYTES32,
    ZERO_BYTES32,
    ZERO_BYTES32,
    params.hookData ?? "0x",
  ]);

  const topics = encodeEventTopics({
    abi: [messageReceivedEvent],
    eventName: "MessageReceived",
    args: {
      caller: arc.messageTransmitterV2,
      nonce: `0x${"11".repeat(32)}`,
      finalityThresholdExecuted: 2000,
    },
  }) as Hex[];

  const data = encodeAbiParameters(
    [
      { name: "sourceDomain", type: "uint32" },
      { name: "sender", type: "bytes32" },
      { name: "messageBody", type: "bytes" },
    ],
    [
      STELLAR_DOMAIN,
      stellarAddressToBytes32(stellar.tokenMessengerMinter),
      messageBody,
    ],
  );

  return {
    address: arc.messageTransmitterV2,
    blockNumber: params.blockNumber,
    blockHash:
      params.blockHash === undefined
        ? blockHash(params.blockNumber)
        : params.blockHash,
    transactionHash: params.transactionHash,
    logIndex: params.logIndex === undefined ? 0 : params.logIndex,
    removed: params.removed ?? false,
    topics,
    data,
  };
}

class FakeArcTransport implements ArcLogSubscriptionTransport {
  latestBlock: bigint;
  readonly blockHashes = new Map<bigint, Hex>();
  readonly historicalLogs: ArcRawLog[] = [];
  readonly subscribeCalls: ArcLogSubscriptionParams[] = [];
  readonly getLogsCalls: Array<{
    address: Hex;
    fromBlock: bigint;
    toBlock: bigint;
  }> = [];
  subscribeFailuresRemaining = 0;
  unsubscribedCount = 0;
  closedCount = 0;
  onBeforeGetLogs?: () => Promise<void> | void;

  private active: ArcLogSubscriptionParams | undefined;

  constructor(initialBlock = 100n) {
    this.latestBlock = initialBlock;
    for (let block = 0n; block <= initialBlock + 50n; block += 1n) {
      this.blockHashes.set(block, blockHash(block));
    }
  }

  setBlock(blockNumber: bigint, hash = blockHash(blockNumber)): void {
    this.blockHashes.set(blockNumber, hash);
    if (blockNumber > this.latestBlock) {
      this.latestBlock = blockNumber;
    }
  }

  async subscribe(
    params: ArcLogSubscriptionParams,
  ): Promise<ArcLogSubscription> {
    this.subscribeCalls.push(params);
    if (this.subscribeFailuresRemaining > 0) {
      this.subscribeFailuresRemaining -= 1;
      throw new Error("websocket handshake failed");
    }
    this.active = params;
    let unsubscribed = false;
    return {
      unsubscribe: () => {
        if (!unsubscribed) {
          unsubscribed = true;
          this.unsubscribedCount += 1;
          if (this.active === params) {
            this.active = undefined;
          }
        }
      },
    };
  }

  async getLogs(params: {
    address: Hex;
    topics?: readonly (Hex | readonly Hex[] | null)[];
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<readonly ArcRawLog[]> {
    this.getLogsCalls.push({
      address: params.address,
      fromBlock: params.fromBlock,
      toBlock: params.toBlock,
    });
    if (this.onBeforeGetLogs) {
      await this.onBeforeGetLogs();
    }
    return this.historicalLogs.filter((log) => {
      if (log.blockNumber == null) {
        return false;
      }
      if (
        log.address &&
        log.address.toLowerCase() !== params.address.toLowerCase()
      ) {
        return false;
      }
      return (
        log.blockNumber >= params.fromBlock && log.blockNumber <= params.toBlock
      );
    });
  }

  async getBlockNumber(): Promise<bigint> {
    return this.latestBlock;
  }

  async getBlock(blockNumber: bigint): Promise<{ hash: Hex } | undefined> {
    const hash = this.blockHashes.get(blockNumber);
    return hash ? { hash } : undefined;
  }

  emitLog(log: ArcRawLog): void {
    if (!this.active) {
      throw new Error("No active subscription");
    }
    if (log.blockNumber != null && log.blockNumber > this.latestBlock) {
      this.setBlock(
        log.blockNumber,
        log.blockHash ?? blockHash(log.blockNumber),
      );
    }
    this.active.onLog(log);
  }

  disconnect(error = new Error("socket closed")): void {
    const current = this.active;
    this.active = undefined;
    current?.onError(error);
  }

  closeStream(): void {
    const current = this.active;
    this.active = undefined;
    current?.onClose?.();
  }

  close(): void {
    this.closedCount += 1;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Arc log subscription watcher", () => {
  it("delivers live burn logs, reconciles matching transfers, advances the cursor, and records metrics", async () => {
    const store = new MemoryTransferStore();
    await store.create(burnRecord());
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(100n);
    const metrics = new MemoryMetrics();
    const logger = new MemoryLogger();
    const events: ArcWatchEvent[] = [];
    const states: ArcStreamState[] = [];

    const watcher = watchArcBurns(store, {
      network: "testnet",
      startBlock: 100n,
      cursorStore,
      transport,
      metrics,
      logger,
      onEvent: (event) => events.push(event),
      onStateChange: (state) => states.push(state),
    });

    await watcher.ready;
    expect(watcher.mode).toBe("stream");
    expect(watcher.state).toBe("connected");
    expect(transport.subscribeCalls[0]?.address).toBe(
      ARC_TESTNET.tokenMessengerV2,
    );

    const log = encodeBurnRawLog({
      transactionHash: txHash("a"),
      blockNumber: 101n,
      logIndex: 0,
    });
    transport.emitLog(log);

    await waitFor(() => events.length === 1);
    await watcher.stop();

    expect(await store.get("burn-1")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("a"),
    });
    expect(await cursorStore.get("arc:testnet:burns")).toMatchObject({
      stream: "arc:testnet:burns",
      blockNumber: 101n,
      blockHash: blockHash(101n),
    });
    expect(states).toEqual(["backfilling", "connected", "stopped"]);
    expect(watcher.state).toBe("stopped");
    expect(transport.unsubscribedCount).toBe(1);
    expect(transport.closedCount).toBe(1);

    const samples = metrics.snapshot();
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_stream_state",
        kind: "gauge",
        value: 1,
        labels: { stream: "arc:testnet:burns", state: "backfilling" },
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_stream_state",
        kind: "gauge",
        value: 1,
        labels: { stream: "arc:testnet:burns", state: "connected" },
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_stream_events_total",
        kind: "counter",
        value: 1,
        labels: { stream: "arc:testnet:burns", outcome: "reconciled" },
      }),
    );
    expect(logger.snapshot().length).toBeGreaterThanOrEqual(2);
  });

  it("delivers live mint logs and reconciles matching Stellar-to-Arc records", async () => {
    const store = new MemoryTransferStore();
    await store.create(mintRecord());
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(200n);
    const events: ArcWatchEvent[] = [];

    const watcher = watchArcMints(store, {
      network: "testnet",
      cursorStore,
      transport,
      onEvent: (event) => events.push(event),
    });

    await watcher.ready;
    expect(transport.subscribeCalls[0]?.address).toBe(
      ARC_TESTNET.messageTransmitterV2,
    );

    // Emit a removed log and a malformed log first; both must be ignored.
    transport.emitLog(
      encodeMintRawLog({
        transactionHash: txHash("9"),
        blockNumber: 201n,
        removed: true,
      }),
    );
    transport.emitLog({
      address: ARC_TESTNET.messageTransmitterV2,
      blockNumber: 201n,
      blockHash: blockHash(201n),
      transactionHash: txHash("8"),
      logIndex: 0,
      topics: ["0xdeadbeef"],
      data: "0x1234",
    });

    // Emit the real mint log without blockHash to verify reader.getBlock fallback.
    transport.emitLog(
      encodeMintRawLog({
        transactionHash: txHash("b"),
        blockNumber: 201n,
        blockHash: null,
      }),
    );

    await waitFor(() => events.length === 1);
    await watcher.stop();

    expect(await store.get("mint-1")).toMatchObject({
      phase: "minted",
      mintTxHash: txHash("b"),
    });
    expect(await cursorStore.get("arc:testnet:mints")).toMatchObject({
      blockNumber: 201n,
      blockHash: blockHash(201n),
    });
  });

  it("reconnects with backoff on disconnect, backfills the missed range, and drains buffered live events without gaps or duplicates", async () => {
    const store = new MemoryTransferStore();
    await store.create(burnRecord({ idempotencyKey: "burn-1" }));
    await store.create(
      burnRecord({
        idempotencyKey: "burn-2",
        amount: "20",
      }),
    );
    await store.create(
      burnRecord({
        idempotencyKey: "burn-3",
        amount: "30",
      }),
    );

    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(100n);
    const metrics = new MemoryMetrics();
    const states: ArcStreamState[] = [];
    const errors: unknown[] = [];
    const events: ArcWatchEvent[] = [];

    const watcher = watchArcBurns(store, {
      network: "testnet",
      startBlock: 100n,
      cursorStore,
      transport,
      metrics,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 25,
      onStateChange: (state) => states.push(state),
      onError: (err) => errors.push(err),
      onEvent: (event) => events.push(event),
    });

    await watcher.ready;

    // 1. Deliver live burn-1 at block 101.
    transport.emitLog(
      encodeBurnRawLog({
        transactionHash: txHash("1"),
        blockNumber: 101n,
        amount: 10_000_000n,
      }),
    );
    await waitFor(async () => (await store.get("burn-1"))?.phase === "burned");

    // 2. While disconnected, burn-2 occurs in block 103, and subscribe fails once to exercise backoff.
    const missedBurn2 = encodeBurnRawLog({
      transactionHash: txHash("2"),
      blockNumber: 103n,
      amount: 20_000_000n,
    });
    transport.historicalLogs.push(missedBurn2);
    transport.setBlock(103n);
    transport.subscribeFailuresRemaining = 1;

    // While the reconnect backfill is scanning 102..103, push:
    //  - a duplicate of block 103 (overlap with backfill)
    //  - a brand-new live burn-3 at block 104 (after backfill tip)
    let injectedDuringBackfill = false;
    transport.onBeforeGetLogs = () => {
      if (injectedDuringBackfill) {
        return;
      }
      injectedDuringBackfill = true;
      transport.emitLog(missedBurn2);
      transport.emitLog(
        encodeBurnRawLog({
          transactionHash: txHash("3"),
          blockNumber: 104n,
          amount: 30_000_000n,
        }),
      );
    };

    transport.disconnect(new Error("connection reset"));

    await waitFor(
      async () =>
        (await store.get("burn-2"))?.phase === "burned" &&
        (await store.get("burn-3"))?.phase === "burned" &&
        (await cursorStore.get("arc:testnet:burns"))?.blockNumber === 104n,
    );
    await watcher.stop();

    expect(await store.get("burn-1")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("1"),
    });
    expect(await store.get("burn-2")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("2"),
    });
    expect(await store.get("burn-3")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("3"),
    });
    // Reconnect re-read the cursor block 101 and scanned through the missed block 103.
    expect(transport.getLogsCalls).toContainEqual(
      expect.objectContaining({ fromBlock: 101n, toBlock: 103n }),
    );
    // Initial subscribe + 1 failed reconnect + 1 successful reconnect = 3 attempts.
    expect(transport.subscribeCalls.length).toBe(3);
    expect(states).toContain("reconnecting");
    expect(states).toContain("backfilling");
    expect(errors.length).toBeGreaterThanOrEqual(2);

    const samples = metrics.snapshot();
    expect(
      samples.filter(
        (s) =>
          s.name === "parabola_indexer_stream_reconnects_total" &&
          s.labels?.stream === "arc:testnet:burns",
      ),
    ).toHaveLength(2);
    // The overlapping buffered burn-2 log was suppressed as duplicate.
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_stream_events_total",
        labels: { stream: "arc:testnet:burns", outcome: "duplicate" },
      }),
    );
    // Only burn-1 and burn-3 fired live onEvent (burn-2 came from backfill, its duplicate was suppressed).
    expect(events.map((e) => e.transactionHash)).toEqual([
      txHash("1"),
      txHash("3"),
    ]);
  });

  it("suppresses duplicate live log deliveries without re-reading the store", async () => {
    const store = new MemoryTransferStore();
    await store.create(burnRecord());
    const listSpy = vi.spyOn(store, "list");
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(100n);
    const metrics = new MemoryMetrics();
    const events: ArcWatchEvent[] = [];

    const watcher = watchArcBurns(store, {
      network: "testnet",
      cursorStore,
      transport,
      metrics,
      maxSeenLogs: 2,
      onEvent: (event) => events.push(event),
    });

    await watcher.ready;

    const duplicateLog = encodeBurnRawLog({
      transactionHash: txHash("d"),
      blockNumber: 101n,
      logIndex: 4,
    });
    transport.emitLog(duplicateLog);
    transport.emitLog(duplicateLog);
    transport.emitLog(duplicateLog);

    await waitFor(
      () =>
        metrics
          .snapshot()
          .filter(
            (s) =>
              s.name === "parabola_indexer_stream_events_total" &&
              s.labels?.outcome === "duplicate",
          ).length === 2,
    );

    // Emit two more distinct logs to verify bounded LRU eviction (maxSeenLogs = 2).
    transport.emitLog(
      encodeBurnRawLog({
        transactionHash: txHash("e"),
        blockNumber: 102n,
        logIndex: 0,
        amount: 99_000_000n,
      }),
    );
    transport.emitLog(
      encodeBurnRawLog({
        transactionHash: txHash("f"),
        blockNumber: 103n,
        logIndex: 0,
        amount: 98_000_000n,
      }),
    );

    await waitFor(() => events.length === 3);
    await watcher.stop();

    expect(events).toHaveLength(3);
    // Only 3 non-duplicate logs queried store.list(); the 2 duplicates were short-circuited.
    expect(listSpy).toHaveBeenCalledTimes(3);
  });

  it("never moves the cursor past a busy or failing event until it is reconciled", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      burnRecord({ idempotencyKey: "burn-busy", amount: "10" }),
    );
    await store.create(
      burnRecord({ idempotencyKey: "burn-next", amount: "20" }),
    );
    // Hold the lease on burn-busy so live reconciliation hits "busy".
    await store.claim("burn-busy", "other-worker", 60_000);

    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(100n);
    const metrics = new MemoryMetrics();
    const events: ArcWatchEvent[] = [];

    const watcher = watchArcBurns(store, {
      network: "testnet",
      startBlock: 100n,
      cursorStore,
      transport,
      metrics,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
      onEvent: (event) => events.push(event),
    });

    await watcher.ready;
    expect((await cursorStore.get("arc:testnet:burns"))?.blockNumber).toBe(
      100n,
    );

    const busyLog = encodeBurnRawLog({
      transactionHash: txHash("1"),
      blockNumber: 101n,
      amount: 10_000_000n,
    });
    const nextLog = encodeBurnRawLog({
      transactionHash: txHash("2"),
      blockNumber: 102n,
      amount: 20_000_000n,
    });
    transport.historicalLogs.push(busyLog, nextLog);

    // Emit busy log at 101, then reconcilable log at 102.
    transport.emitLog(busyLog);
    transport.emitLog(nextLog);

    await waitFor(() => events.length === 2);

    // burn-next reconciled, burn-busy is still burning, and cursor MUST stay at 100 (never past 101)!
    expect(await store.get("burn-busy")).toMatchObject({ phase: "burning" });
    expect(await store.get("burn-next")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("2"),
    });
    expect((await cursorStore.get("arc:testnet:burns"))?.blockNumber).toBe(
      100n,
    );

    // Disconnect while still busy: backfill runs, sees busy, cursor STILL stays at 100!
    transport.closeStream();
    await waitFor(() => transport.subscribeCalls.length >= 2);
    await waitFor(() => watcher.state === "connected");
    expect((await cursorStore.get("arc:testnet:burns"))?.blockNumber).toBe(
      100n,
    );

    // Now release the lease and trigger reconnect: backfill rescans [101, 102], reconciles burn-busy, advances cursor to 102!
    await store.release("burn-busy", "other-worker");
    transport.closeStream();

    await waitFor(
      async () =>
        (await store.get("burn-busy"))?.phase === "burned" &&
        (await cursorStore.get("arc:testnet:burns"))?.blockNumber === 102n,
    );
    await watcher.stop();

    expect(metrics.snapshot()).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_stream_events_total",
        labels: { stream: "arc:testnet:burns", outcome: "busy" },
      }),
    );
  });

  it("does not advance the cursor when reconciliation throws an error or finds ambiguous records", async () => {
    const store = new MemoryTransferStore();
    await store.create(burnRecord({ idempotencyKey: "dup-1", amount: "10" }));
    await store.create(burnRecord({ idempotencyKey: "dup-2", amount: "10" }));
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(100n);
    const errors: unknown[] = [];
    const events: ArcWatchEvent[] = [];

    const watcher = watchArcBurns(store, {
      network: "testnet",
      startBlock: 100n,
      cursorStore,
      transport,
      onError: (err) => errors.push(err),
      onEvent: (event) => events.push(event),
    });

    await watcher.ready;

    // 1. Ambiguous event at block 101: two pending records match the single log.
    transport.emitLog(
      encodeBurnRawLog({
        transactionHash: txHash("a"),
        blockNumber: 101n,
        amount: 10_000_000n,
      }),
    );
    await waitFor(() => events.length === 1);
    expect(events[0]?.summary.ambiguous).toEqual(["dup-1", "dup-2"]);
    expect((await cursorStore.get("arc:testnet:burns"))?.blockNumber).toBe(
      100n,
    );

    // 2. Store failure during reconciliation of block 102: cursor still does not move.
    vi.spyOn(store, "list").mockRejectedValueOnce(new Error("store offline"));
    transport.emitLog(
      encodeBurnRawLog({
        transactionHash: txHash("b"),
        blockNumber: 102n,
        amount: 50_000_000n,
      }),
    );
    await waitFor(() => errors.length === 1);
    expect((await cursorStore.get("arc:testnet:burns"))?.blockNumber).toBe(
      100n,
    );

    await watcher.stop();
  });

  it("reconciles the second log of a block after a reconnect when the disconnect lands between them", async () => {
    const store = new MemoryTransferStore();
    await store.create(burnRecord({ idempotencyKey: "burn-1", amount: "10" }));
    await store.create(burnRecord({ idempotencyKey: "burn-2", amount: "20" }));
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(100n);

    const watcher = watchArcBurns(store, {
      network: "testnet",
      startBlock: 100n,
      cursorStore,
      transport,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 25,
    });
    await watcher.ready;

    const firstBurn = encodeBurnRawLog({
      transactionHash: txHash("1"),
      blockNumber: 101n,
      logIndex: 0,
      amount: 10_000_000n,
    });
    const secondBurn = encodeBurnRawLog({
      transactionHash: txHash("2"),
      blockNumber: 101n,
      logIndex: 1,
      amount: 20_000_000n,
    });
    transport.historicalLogs.push(firstBurn, secondBurn);

    transport.emitLog(firstBurn);
    await waitFor(async () => (await store.get("burn-1"))?.phase === "burned");
    expect(await cursorStore.get("arc:testnet:burns")).toMatchObject({
      blockNumber: 101n,
    });

    // The connection drops after the first log of block 101 was recorded and
    // before the second log of the same block was delivered.
    transport.disconnect(new Error("connection reset"));

    await waitFor(async () => (await store.get("burn-2"))?.phase === "burned");
    await watcher.stop();

    expect(await store.get("burn-2")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("2"),
    });
    // The reconnect re-reads the cursor block instead of starting after it.
    expect(transport.getLogsCalls).toContainEqual(
      expect.objectContaining({ fromBlock: 101n, toBlock: 101n }),
    );
  });

  it("rewinds and rescans on reorg detected during reconnect backfill", async () => {
    const store = new MemoryTransferStore();
    await store.create(burnRecord({ idempotencyKey: "reorg-burn" }));
    const cursorStore = new MemoryIndexerCursorStore();
    await cursorStore.put({
      stream: "arc:testnet:burns",
      blockNumber: 105n,
      blockHash: blockHash(105n, 99), // stale non-canonical hash
      updatedAt: 1,
    });

    const transport = new FakeArcTransport(108n);
    transport.historicalLogs.push(
      encodeBurnRawLog({
        transactionHash: txHash("7"),
        blockNumber: 103n,
      }),
    );
    const backfills: Array<{
      fromBlock: bigint;
      toBlock: bigint;
      rewound: boolean;
    }> = [];

    const watcher = watchArcBurns(store, {
      network: "testnet",
      startBlock: 100n,
      reorgWindow: 3n,
      cursorStore,
      transport,
      onBackfill: (result) =>
        backfills.push({
          fromBlock: result.fromBlock,
          toBlock: result.toBlock,
          rewound: result.rewound,
        }),
    });

    await watcher.ready;
    await watcher.stop();

    expect(backfills[0]).toEqual({
      fromBlock: 102n,
      toBlock: 108n,
      rewound: true,
    });
    expect(await store.get("reorg-burn")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("7"),
    });
    expect((await cursorStore.get("arc:testnet:burns"))?.blockNumber).toBe(
      108n,
    );
  });

  it("falls back to range polling on mainnet when no wsUrl is supplied", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      burnRecord({
        idempotencyKey: "mainnet-burn",
        network: "mainnet",
      }),
    );
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(50n);
    transport.historicalLogs.push(
      encodeBurnRawLog({
        network: "mainnet",
        transactionHash: txHash("m"),
        blockNumber: 48n,
      }),
    );
    const metrics = new MemoryMetrics();

    const watcher = watchArcBurns(store, {
      network: "mainnet",
      startBlock: 45n,
      confirmations: 2,
      pollIntervalMs: 10,
      cursorStore,
      metrics,
      reader: {
        getBlockNumber: () => transport.getBlockNumber(),
        getBlock: (n) => transport.getBlock(n),
      },
      logReader: {
        getLogs: (params) => transport.getLogs(params),
      },
    });

    expect(watcher.mode).toBe("poll");
    await watcher.ready;
    await watcher.stop();

    expect(await store.get("mainnet-burn")).toMatchObject({
      phase: "burned",
      burnTxHash: txHash("m"),
    });
    // tip = 50 - 2 = 48
    expect((await cursorStore.get("arc:mainnet:burns"))?.blockNumber).toBe(48n);
    expect(metrics.snapshot()).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_stream_state",
        kind: "gauge",
        value: 1,
        labels: { stream: "arc:mainnet:burns", state: "polling" },
      }),
    );
  });

  it("streams on mainnet when a wsUrl override is supplied", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const controller = new AbortController();
    controller.abort();

    const watcher = watchArcBurns(store, {
      network: "mainnet",
      wsUrl: "wss://mainnet.example.test",
      cursorStore,
      signal: controller.signal,
    });

    expect(watcher.mode).toBe("stream");
    await watcher.closed;
    expect(watcher.state).toBe("stopped");
  });

  it("validates watch options and rejects invalid values", () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        startBlock: -1n,
      }),
    ).toThrow(RangeError);
    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        confirmations: -1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        reorgWindow: -1n,
      }),
    ).toThrow(RangeError);
    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        reconnectBaseDelayMs: 0,
      }),
    ).toThrow(RangeError);
    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        reconnectBaseDelayMs: 500,
        reconnectMaxDelayMs: 100,
      }),
    ).toThrow(RangeError);
    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        pollIntervalMs: 0,
      }),
    ).toThrow(RangeError);
    expect(() =>
      watchArcBurns(store, {
        network: "testnet",
        cursorStore,
        maxSeenLogs: 0,
      }),
    ).toThrow(RangeError);
  });

  it("skips records without a sourceAddress and backfills missed blocks even when startBlock was omitted", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      burnRecord({
        idempotencyKey: "no-source",
        sourceAddress: undefined,
      }),
    );
    await store.create(
      burnRecord({
        idempotencyKey: "during-disconnect",
        recipient: STELLAR_RECIPIENT_2,
      }),
    );
    const cursorStore = new MemoryIndexerCursorStore();
    const transport = new FakeArcTransport(300n);

    const watcher = watchArcBurns(store, {
      network: "testnet",
      cursorStore,
      transport,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
    });

    await watcher.ready;

    // Disconnect before any live event arrived; transfer lands at block 302.
    transport.historicalLogs.push(
      encodeBurnRawLog({
        transactionHash: txHash("c"),
        blockNumber: 302n,
        recipient: STELLAR_RECIPIENT_2,
      }),
    );
    transport.setBlock(302n);
    transport.disconnect();

    await waitFor(
      async () =>
        (await store.get("during-disconnect"))?.phase === "burned" &&
        (await cursorStore.get("arc:testnet:burns"))?.blockNumber === 302n,
    );
    await watcher.stop();
    await watcher.stop(); // idempotent

    expect(await store.get("no-source")).toMatchObject({ phase: "burning" });
  });
});
