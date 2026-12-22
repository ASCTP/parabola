import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Address, nativeToScVal, type rpc, xdr } from "@stellar/stellar-sdk";
import { concat, numberToHex, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferRecord } from "../../src/execution/contracts.js";

const getLogs = vi.fn();

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: () => ({ getLogs }),
  };
});

const { createApiServer } = await import("../../src/api.js");
const { createStoreServer } = await import("../../src/store-server.js");
const { main } = await import("../../src/cli.js");
const {
  ARC_DOMAIN,
  ARC_MAINNET,
  STELLAR_DOMAIN,
  STELLAR_MAINNET,
  stellarConfig,
} = await import("../../src/constants.js");
const { TransferNotFoundError } = await import("../../src/execution/errors.js");
const { FileTransferStore } = await import("../../src/execution/file-store.js");
const { MemoryTransferStore } = await import(
  "../../src/execution/memory-store.js"
);
const { indexArcBurns } = await import("../../src/indexer/arc-burns.js");
const { indexArcMints } = await import("../../src/indexer/arc-mints.js");
const { syncArcBurns } = await import("../../src/indexer/arc-sync.js");
const { MemoryIndexerCursorStore } = await import(
  "../../src/indexer/cursor.js"
);
const {
  InboxEventMismatchError,
  InboxEventNotFoundError,
  InvalidInboxEventError,
} = await import("../../src/indexer/errors.js");
const {
  attachInboxEvent,
  deserializeInboxEvent,
  FileEventInboxStore,
  inboxEventId,
  MemoryEventInboxStore,
  serializeInboxEvent,
  verifyInboxEventForRecord,
} = await import("../../src/indexer/inbox.js");
const { RemoteEventInboxStore } = await import(
  "../../src/indexer/remote-inbox-store.js"
);
const { indexStellarBurns } = await import(
  "../../src/indexer/stellar-burns.js"
);
const { indexStellarMints } = await import(
  "../../src/indexer/stellar-mints.js"
);
const { syncStellarBurns } = await import("../../src/indexer/stellar-sync.js");
const {
  encodeStellarForwardHook,
  evmAddressToBytes32,
  stellarAddressToBytes32,
} = await import("../../src/utils/encoding.js");
const { inboxWebhookEvent } = await import("../../src/webhooks/inbox-event.js");
const { WebhookDispatcher } = await import("../../src/webhooks/dispatcher.js");
const { MemoryWebhookDeliveryStore } = await import(
  "../../src/webhooks/memory-store.js"
);

import type { CliIo } from "../../src/cli.js";
import type { StellarEventReader } from "../../src/indexer/contracts.js";
import type { EventInboxStore, InboxEvent } from "../../src/indexer/inbox.js";
import type { InboxWebhookEvent } from "../../src/webhooks/contracts.js";

const ARC_DEPOSITOR = "0x1111111111111111111111111111111111111111" as const;
const ARC_RECIPIENT = "0x2222222222222222222222222222222222222222" as const;
const STELLAR_ADDR = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const OTHER_STELLAR_ADDR =
  "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
const ZERO_BYTES32 = `0x${"00".repeat(32)}` as const;
const ARC_BURN_TX = `0x${"a".repeat(64)}` as const;
const ARC_BURN_TX_2 = `0x${"b".repeat(64)}` as const;
const ARC_MINT_TX = `0x${"c".repeat(64)}` as const;
const STELLAR_BURN_TX = "stellar-burn-1";
const STELLAR_BURN_TX_2 = "stellar-burn-2";
const STELLAR_MINT_TX = "stellar-mint-1";
const STELLAR_MINT_TX_2 = "stellar-mint-2";
const TOKEN = "inbox-test-bearer-token-with-32-chars";

function arcBurnArgs(overrides: Record<string, unknown> = {}) {
  return {
    burnToken: ARC_MAINNET.usdc as Hex,
    amount: 10_000_000n,
    depositor: ARC_DEPOSITOR,
    mintRecipient: stellarAddressToBytes32(STELLAR_MAINNET.cctpForwarder),
    destinationDomain: STELLAR_DOMAIN,
    destinationTokenMessenger: ZERO_BYTES32,
    destinationCaller: ZERO_BYTES32,
    maxFee: 0n,
    minFinalityThreshold: 1000,
    hookData: encodeStellarForwardHook(STELLAR_ADDR),
    ...overrides,
  };
}

function arcMintBody(
  overrides: {
    burnToken?: Hex;
    mintRecipient?: Hex;
    amount?: bigint;
    hookData?: Hex;
  } = {},
): Hex {
  return concat([
    numberToHex(1, { size: 4 }),
    overrides.burnToken ??
      stellarAddressToBytes32(stellarConfig("mainnet").usdc),
    overrides.mintRecipient ?? evmAddressToBytes32(ARC_RECIPIENT),
    numberToHex(overrides.amount ?? 10_000_000n, { size: 32 }),
    ZERO_BYTES32,
    ZERO_BYTES32,
    ZERO_BYTES32,
    ZERO_BYTES32,
    overrides.hookData ?? "0x",
  ]);
}

function arcMintArgs(overrides: Record<string, unknown> = {}) {
  return {
    caller: ARC_MAINNET.messageTransmitterV2 as Hex,
    sourceDomain: STELLAR_DOMAIN,
    nonce: `0x${"11".repeat(32)}` as Hex,
    sender: stellarAddressToBytes32(STELLAR_MAINNET.tokenMessengerMinter),
    finalityThresholdExecuted: 2000,
    messageBody: arcMintBody(),
    ...overrides,
  };
}

function makeArcBurnEntry(overrides: Partial<InboxEvent> = {}): InboxEvent {
  const txHash = overrides.transactionHash ?? ARC_BURN_TX;
  return {
    id: overrides.id ?? inboxEventId("arc", txHash),
    chain: "arc",
    kind: "burn",
    network: "mainnet",
    position: 100n,
    transactionHash: txHash,
    reason: "unmatched",
    event: {
      chain: "arc",
      kind: "burn",
      ...arcBurnArgs(),
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeArcMintEntry(overrides: Partial<InboxEvent> = {}): InboxEvent {
  const txHash = overrides.transactionHash ?? ARC_MINT_TX;
  return {
    id: overrides.id ?? inboxEventId("arc", txHash),
    chain: "arc",
    kind: "mint",
    network: "mainnet",
    position: 200n,
    transactionHash: txHash,
    reason: "unmatched",
    event: {
      chain: "arc",
      kind: "mint",
      ...arcMintArgs(),
    },
    createdAt: 2_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeStellarBurnEntry(overrides: Partial<InboxEvent> = {}): InboxEvent {
  const txHash = overrides.transactionHash ?? STELLAR_BURN_TX;
  return {
    id: overrides.id ?? inboxEventId("stellar", txHash),
    chain: "stellar",
    kind: "burn",
    network: "mainnet",
    position: 50n,
    transactionHash: txHash,
    reason: "unmatched",
    event: {
      chain: "stellar",
      kind: "burn",
      burnToken: STELLAR_MAINNET.usdc,
      amount: 10_000_000n,
      depositor: STELLAR_ADDR,
      mintRecipient: evmAddressToBytes32(ARC_RECIPIENT),
      destinationDomain: ARC_DOMAIN,
      hookData: "0x",
    },
    createdAt: 3_000,
    updatedAt: 3_000,
    ...overrides,
  };
}

function makeStellarMintEntry(overrides: Partial<InboxEvent> = {}): InboxEvent {
  const txHash = overrides.transactionHash ?? STELLAR_MINT_TX;
  return {
    id: overrides.id ?? inboxEventId("stellar", txHash),
    chain: "stellar",
    kind: "mint",
    network: "mainnet",
    position: 60n,
    transactionHash: txHash,
    reason: "unmatched",
    event: {
      chain: "stellar",
      kind: "mint",
      forwardRecipient: STELLAR_ADDR,
      token: STELLAR_MAINNET.usdc,
      amount: 100_000_000n,
    },
    createdAt: 4_000,
    updatedAt: 4_000,
    ...overrides,
  };
}

function makeRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "burning",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: STELLAR_ADDR,
    sourceAddress: ARC_DEPOSITOR,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function stellarBurnRpcEvent(
  txHash = STELLAR_BURN_TX,
  ledger = 11,
): rpc.Api.EventResponse {
  return {
    id: `ev-${txHash}`,
    type: "contract",
    ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash,
    topic: [
      nativeToScVal("deposit_for_burn", { type: "symbol" }),
      Address.fromString(STELLAR_MAINNET.usdc).toScVal(),
      Address.fromString(STELLAR_ADDR).toScVal(),
      nativeToScVal(2000, { type: "u32" }),
    ],
    value: xdr.ScVal.scvVec([
      nativeToScVal(10_000_000n, { type: "i128" }),
      nativeToScVal(
        Buffer.from(evmAddressToBytes32(ARC_RECIPIENT).slice(2), "hex"),
        { type: "bytes" },
      ),
      nativeToScVal(ARC_DOMAIN, { type: "u32" }),
      nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
      nativeToScVal(Buffer.alloc(32), { type: "bytes" }),
      nativeToScVal(0n, { type: "i128" }),
      nativeToScVal(Buffer.alloc(0), { type: "bytes" }),
    ]),
  } as unknown as rpc.Api.EventResponse;
}

function stellarMintRpcEvent(
  txHash = STELLAR_MINT_TX,
  ledger = 12,
): rpc.Api.EventResponse {
  return {
    id: `ev-${txHash}`,
    type: "contract",
    ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash,
    topic: [nativeToScVal("mint_and_forward", { type: "symbol" })],
    value: xdr.ScVal.scvVec([
      Address.fromString(STELLAR_ADDR).toScVal(),
      Address.fromString(STELLAR_MAINNET.usdc).toScVal(),
      nativeToScVal(100_000_000n, { type: "i128" }),
    ]),
  } as unknown as rpc.Api.EventResponse;
}

function stellarReader(events: rpc.Api.EventResponse[]): StellarEventReader {
  return {
    getEvents: vi.fn().mockResolvedValue({
      events,
      cursor: "",
      latestLedger: 100,
      oldestLedger: 1,
      latestLedgerCloseTime: "",
      oldestLedgerCloseTime: "",
    }),
  } as unknown as StellarEventReader;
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

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function runInboxStoreSuite(
  name: string,
  createStore: () => Promise<EventInboxStore>,
): void {
  describe(`${name} (EventInboxStore suite)`, () => {
    it("stores, lists, deduplicates, and deletes all 4 decoded event variants", async () => {
      const inbox = await createStore();
      expect(await inbox.list()).toEqual([]);
      expect(await inbox.get("arc:0xmissing")).toBeUndefined();

      const entries = [
        makeArcBurnEntry(),
        makeArcMintEntry(),
        makeStellarBurnEntry(),
        makeStellarMintEntry(),
      ];

      for (const entry of entries) {
        await expect(inbox.put(entry)).resolves.toBe(true);
      }

      // Deduplication preserves createdAt and updates reason/updatedAt
      const updated = makeArcBurnEntry({
        reason: "ambiguous",
        createdAt: 9_999,
        updatedAt: 5_000,
      });
      await expect(inbox.put(updated)).resolves.toBe(false);

      const stored = await inbox.get(updated.id);
      expect(stored).toEqual({
        ...updated,
        createdAt: 1_000,
      });

      const listed = await inbox.list();
      expect(listed).toHaveLength(4);
      expect(listed.map((e) => e.id)).toEqual(entries.map((e) => e.id));

      // deleteByTx normalizes hash case
      await inbox.deleteByTx("arc", ARC_BURN_TX.toUpperCase());
      expect(await inbox.get(updated.id)).toBeUndefined();

      await inbox.delete(entries[1]?.id ?? "");
      expect(await inbox.list()).toHaveLength(2);
    });
  });
}

runInboxStoreSuite("MemoryEventInboxStore", async () => {
  return new MemoryEventInboxStore();
});

runInboxStoreSuite("FileEventInboxStore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parabola-inbox-file-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return new FileEventInboxStore(dir);
});

runInboxStoreSuite("RemoteEventInboxStore", async () => {
  const server = createStoreServer({
    transferStore: new MemoryTransferStore(),
    inboxStore: new MemoryEventInboxStore(),
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
  });
  const address = await server.listen();
  cleanups.push(() => server.close());
  return new RemoteEventInboxStore({ url: address.url, token: TOKEN });
});

describe("inbox serialization and validation", () => {
  it("round-trips and rejects malformed entries", () => {
    const entry = makeArcBurnEntry();
    const serialized = serializeInboxEvent(entry);
    expect(typeof serialized.position).toBe("string");
    expect(deserializeInboxEvent(serialized)).toEqual(entry);

    expect(() => inboxEventId("arc", "   ")).toThrow(InvalidInboxEventError);
    expect(() => deserializeInboxEvent(null)).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({ ...serialized, chain: "eth" }),
    ).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({ ...serialized, kind: "other" }),
    ).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({ ...serialized, network: "devnet" }),
    ).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({ ...serialized, reason: "other" }),
    ).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({ ...serialized, id: "arc:0xwrong" }),
    ).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({ ...serialized, position: "-1" }),
    ).toThrow(InvalidInboxEventError);
    expect(() =>
      deserializeInboxEvent({
        ...serialized,
        event: { chain: "arc", kind: "mint", caller: "bad" },
      }),
    ).toThrow(InvalidInboxEventError);
  });

  it("exposes store server inbox error codes and guards", async () => {
    const unconfigured = createStoreServer({
      transferStore: new MemoryTransferStore(),
      host: "127.0.0.1",
      port: 0,
    });
    const addr1 = await unconfigured.listen();
    cleanups.push(() => unconfigured.close());

    const r501a = await fetch(`${addr1.url}/inbox`);
    expect(r501a.status).toBe(501);
    const r501b = await fetch(`${addr1.url}/inbox/arc:0x1`);
    expect(r501b.status).toBe(501);

    const configured = createStoreServer({
      transferStore: new MemoryTransferStore(),
      inboxStore: new MemoryEventInboxStore(),
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
    });
    const addr2 = await configured.listen();
    cleanups.push(() => configured.close());

    const r405 = await fetch(`${addr2.url}/inbox`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(r405.status).toBe(405);

    const entry = serializeInboxEvent(makeArcBurnEntry());
    const r400 = await fetch(`${addr2.url}/inbox/arc:0xother`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(entry),
    });
    expect(r400.status).toBe(400);

    const r405Item = await fetch(
      `${addr2.url}/inbox/${encodeURIComponent(entry.id)}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(r405Item.status).toBe(405);
  });
});

describe("indexer inbox persistence, deduplication, webhooks, and removal", () => {
  it("writes unmatched Arc burns, deduplicates across cycles, emits webhook once, and removes on later match", async () => {
    const store = new MemoryTransferStore();
    const inbox = new MemoryEventInboxStore();
    const webhooks: InboxWebhookEvent[] = [];

    getLogs.mockResolvedValue([
      { transactionHash: ARC_BURN_TX, blockNumber: 42n, args: arcBurnArgs() },
    ]);

    // Cycle 1: no transfer record exists yet -> unmatched inbox entry + webhook
    await indexArcBurns(store, {
      network: "mainnet",
      fromBlock: 40n,
      toBlock: 50n,
      inboxStore: inbox,
      onInboxEvent: (ev) => {
        webhooks.push(ev);
      },
    });

    const entries1 = await inbox.list();
    expect(entries1).toHaveLength(1);
    expect(entries1[0]?.reason).toBe("unmatched");
    expect(entries1[0]?.position).toBe(42n);
    expect(webhooks).toHaveLength(1);
    expect(webhooks[0]?.type).toBe("inbox.event.recorded");
    expect(() => JSON.stringify(webhooks[0])).not.toThrow();

    // Cycle 2: same range scanned again -> deduplicated, no second webhook
    await indexArcBurns(store, {
      network: "mainnet",
      fromBlock: 40n,
      toBlock: 50n,
      inboxStore: inbox,
      onInboxEvent: (ev) => {
        webhooks.push(ev);
      },
    });
    expect(await inbox.list()).toHaveLength(1);
    expect(webhooks).toHaveLength(1);

    // Cycle 3: transfer record is now present -> matches, reconciles, and removes inbox entry
    await store.create(makeRecord());
    const summary3 = await indexArcBurns(store, {
      network: "mainnet",
      fromBlock: 40n,
      toBlock: 50n,
      inboxStore: inbox,
      onInboxEvent: (ev) => {
        webhooks.push(ev);
      },
    });
    expect(summary3.reconciled).toHaveLength(1);
    expect(await inbox.list()).toHaveLength(0);

    // Cycle 4: re-scanning after reconciliation does not re-add the known burn
    await indexArcBurns(store, {
      network: "mainnet",
      fromBlock: 40n,
      toBlock: 50n,
      inboxStore: inbox,
      onInboxEvent: (ev) => {
        webhooks.push(ev);
      },
    });
    expect(await inbox.list()).toHaveLength(0);
    expect(webhooks).toHaveLength(1);
  });

  it("persists ambiguous Arc burns and Arc mints with reason=ambiguous", async () => {
    const store = new MemoryTransferStore();
    const inbox = new MemoryEventInboxStore();
    await store.create(makeRecord());

    getLogs.mockResolvedValue([
      { transactionHash: ARC_BURN_TX, blockNumber: 42n, args: arcBurnArgs() },
      { transactionHash: ARC_BURN_TX_2, blockNumber: 43n, args: arcBurnArgs() },
    ]);

    const summary = await indexArcBurns(store, {
      network: "mainnet",
      fromBlock: 40n,
      toBlock: 50n,
      inboxStore: inbox,
    });
    expect(summary.ambiguous).toEqual(["order-1"]);
    const entries = await inbox.list();
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.reason === "ambiguous")).toBe(true);

    // Arc mint unmatched -> later matched
    const mintInbox = new MemoryEventInboxStore();
    getLogs.mockResolvedValue([
      { transactionHash: ARC_MINT_TX, blockNumber: 88n, args: arcMintArgs() },
    ]);
    await indexArcMints(store, {
      network: "mainnet",
      fromBlock: 80n,
      toBlock: 90n,
      inboxStore: mintInbox,
    });
    expect(await mintInbox.list()).toHaveLength(1);

    await store.create(
      makeRecord({
        idempotencyKey: "mint-order",
        phase: "burned",
        from: "stellar",
        to: "arc",
        recipient: ARC_RECIPIENT,
        sourceAddress: STELLAR_ADDR,
        burnTxHash: STELLAR_BURN_TX,
      }),
    );
    await indexArcMints(store, {
      network: "mainnet",
      fromBlock: 80n,
      toBlock: 90n,
      inboxStore: mintInbox,
    });
    expect(await mintInbox.list()).toHaveLength(0);
  });

  it("writes, deduplicates, and removes Stellar burn and mint inbox entries", async () => {
    const store = new MemoryTransferStore();
    const inbox = new MemoryEventInboxStore();
    const webhooks: InboxWebhookEvent[] = [];

    // Stellar burn: unmatched -> ambiguous -> matched
    await indexStellarBurns(store, {
      network: "mainnet",
      startLedger: 10,
      endLedger: 20,
      reader: stellarReader([stellarBurnRpcEvent(STELLAR_BURN_TX, 11)]),
      inboxStore: inbox,
      onInboxEvent: (ev) => {
        webhooks.push(ev);
      },
    });
    expect(await inbox.list()).toHaveLength(1);
    expect(webhooks).toHaveLength(1);

    await store.create(
      makeRecord({
        idempotencyKey: "s-burn",
        from: "stellar",
        to: "arc",
        recipient: ARC_RECIPIENT,
        sourceAddress: STELLAR_ADDR,
      }),
    );

    // Ambiguous when 2 identical burns appear
    await indexStellarBurns(store, {
      network: "mainnet",
      startLedger: 10,
      endLedger: 20,
      reader: stellarReader([
        stellarBurnRpcEvent(STELLAR_BURN_TX, 11),
        stellarBurnRpcEvent(STELLAR_BURN_TX_2, 12),
      ]),
      inboxStore: inbox,
      onInboxEvent: (ev) => {
        webhooks.push(ev);
      },
    });
    const afterAmbiguous = await inbox.list();
    expect(afterAmbiguous).toHaveLength(2);
    expect(afterAmbiguous.every((e) => e.reason === "ambiguous")).toBe(true);
    expect(webhooks).toHaveLength(2);

    // Single burn matches and deletes entry from inbox
    await indexStellarBurns(store, {
      network: "mainnet",
      startLedger: 10,
      endLedger: 20,
      reader: stellarReader([stellarBurnRpcEvent(STELLAR_BURN_TX, 11)]),
      inboxStore: inbox,
    });
    expect(
      await inbox.get(inboxEventId("stellar", STELLAR_BURN_TX)),
    ).toBeUndefined();

    // Stellar mint: unmatched -> matched & removed
    const mintInbox = new MemoryEventInboxStore();
    await indexStellarMints(store, {
      network: "mainnet",
      startLedger: 10,
      endLedger: 20,
      reader: stellarReader([
        stellarMintRpcEvent(STELLAR_MINT_TX, 12),
        stellarMintRpcEvent(STELLAR_MINT_TX_2, 13),
      ]),
      inboxStore: mintInbox,
    });
    expect(await mintInbox.list()).toHaveLength(2);

    await store.create(
      makeRecord({
        idempotencyKey: "s-mint",
        phase: "burned",
        from: "arc",
        to: "stellar",
        burnTxHash: ARC_BURN_TX,
      }),
    );
    await indexStellarMints(store, {
      network: "mainnet",
      startLedger: 10,
      endLedger: 20,
      reader: stellarReader([stellarMintRpcEvent(STELLAR_MINT_TX, 12)]),
      inboxStore: mintInbox,
    });
    expect(
      await mintInbox.get(inboxEventId("stellar", STELLAR_MINT_TX)),
    ).toBeUndefined();
  });

  it("forwards inboxStore through syncArcBurns and syncStellarBurns", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const inbox = new MemoryEventInboxStore();

    getLogs.mockResolvedValue([
      { transactionHash: ARC_BURN_TX, blockNumber: 12n, args: arcBurnArgs() },
    ]);

    await syncArcBurns(store, {
      network: "mainnet",
      startBlock: 10n,
      confirmations: 0,
      cursorStore,
      inboxStore: inbox,
      reader: {
        getBlockNumber: async () => 15n,
        getBlock: async () => ({ hash: `0x${"1".repeat(64)}` as Hex }),
      },
    });
    expect(await inbox.get(inboxEventId("arc", ARC_BURN_TX))).toBeDefined();

    await syncStellarBurns(store, {
      network: "mainnet",
      startLedger: 10,
      cursorStore,
      inboxStore: inbox,
      ledgerReader: {
        getLatestLedger: async () => ({ sequence: 15, hash: "2".repeat(64) }),
        getLedger: async (sequence) => ({ sequence, hash: "2".repeat(64) }),
      },
      eventReader: stellarReader([stellarBurnRpcEvent(STELLAR_BURN_TX, 11)]),
    });
    expect(
      await inbox.get(inboxEventId("stellar", STELLAR_BURN_TX)),
    ).toBeDefined();
  });
});

describe("attachInboxEvent verification and exact-once reconciliation", () => {
  it("rejects mismatching events with differences and applies matching Arc burn once", async () => {
    const store = new MemoryTransferStore();
    const inbox = new MemoryEventInboxStore();
    const entry = makeArcBurnEntry();
    await inbox.put(entry);

    // Missing transfer
    await expect(
      attachInboxEvent({
        store,
        inboxStore: inbox,
        eventId: entry.id,
        idempotencyKey: "missing",
      }),
    ).rejects.toBeInstanceOf(TransferNotFoundError);

    // Mismatched transfer (wrong network, amount, recipient, depositor)
    await store.create(
      makeRecord({
        idempotencyKey: "wrong-order",
        network: "testnet",
        amount: "99",
        recipient: OTHER_STELLAR_ADDR,
        sourceAddress: ARC_RECIPIENT,
      }),
    );

    let caught: unknown;
    try {
      await attachInboxEvent({
        store,
        inboxStore: inbox,
        eventId: entry.id,
        idempotencyKey: "wrong-order",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InboxEventMismatchError);
    const mismatch = caught as InstanceType<typeof InboxEventMismatchError>;
    expect(mismatch.differences.length).toBeGreaterThanOrEqual(4);
    // Entry remains in inbox after failed attach
    expect(await inbox.get(entry.id)).toBeDefined();

    // Matching transfer succeeds and removes entry from inbox
    await store.create(makeRecord({ idempotencyKey: "good-order" }));
    const attached = await attachInboxEvent({
      store,
      inboxStore: inbox,
      eventId: entry.id,
      idempotencyKey: "good-order",
    });
    expect(attached.outcome.changed).toBe(true);
    expect(attached.outcome.record.phase).toBe("burned");
    expect(attached.outcome.record.burnTxHash).toBe(ARC_BURN_TX);
    expect(await inbox.get(entry.id)).toBeUndefined();

    // Second attach fails with not found (applied exactly once)
    await expect(
      attachInboxEvent({
        store,
        inboxStore: inbox,
        eventId: entry.id,
        idempotencyKey: "good-order",
      }),
    ).rejects.toBeInstanceOf(InboxEventNotFoundError);
  });

  it("verifies and attaches Arc mint, Stellar burn, and Stellar mint events", async () => {
    const store = new MemoryTransferStore();
    const inbox = new MemoryEventInboxStore();

    // Arc mint
    const arcMint = makeArcMintEntry();
    await inbox.put(arcMint);
    await store.create(
      makeRecord({
        idempotencyKey: "arc-mint-order",
        phase: "burned",
        from: "stellar",
        to: "arc",
        recipient: ARC_RECIPIENT,
        sourceAddress: STELLAR_ADDR,
        burnTxHash: STELLAR_BURN_TX,
      }),
    );
    expect(
      verifyInboxEventForRecord(
        makeArcMintEntry({
          event: {
            chain: "arc",
            kind: "mint",
            ...arcMintArgs({ sourceDomain: 99, messageBody: "0x1234" }),
          },
        }),
        makeRecord({
          from: "stellar",
          to: "arc",
          recipient: ARC_RECIPIENT,
        }),
      ).length,
    ).toBeGreaterThan(0);

    const attachedArcMint = await attachInboxEvent({
      store,
      inboxStore: inbox,
      eventId: arcMint.id,
      idempotencyKey: "arc-mint-order",
    });
    expect(attachedArcMint.outcome.record.phase).toBe("minted");
    expect(attachedArcMint.outcome.record.mintTxHash).toBe(ARC_MINT_TX);

    // Stellar burn
    const stellarBurn = makeStellarBurnEntry();
    await inbox.put(stellarBurn);
    await store.create(
      makeRecord({
        idempotencyKey: "stellar-burn-order",
        phase: "burning",
        from: "stellar",
        to: "arc",
        recipient: ARC_RECIPIENT,
        sourceAddress: STELLAR_ADDR,
      }),
    );
    expect(
      verifyInboxEventForRecord(
        stellarBurn,
        makeRecord({
          phase: "failed",
          from: "arc",
          to: "stellar",
          burnTxHash: "other-hash",
        }),
      ).length,
    ).toBeGreaterThan(0);

    const attachedStellarBurn = await attachInboxEvent({
      store,
      inboxStore: inbox,
      eventId: stellarBurn.id,
      idempotencyKey: "stellar-burn-order",
    });
    expect(attachedStellarBurn.outcome.record.phase).toBe("burned");
    expect(attachedStellarBurn.outcome.record.burnTxHash).toBe(STELLAR_BURN_TX);

    // Stellar mint
    const stellarMint = makeStellarMintEntry();
    await inbox.put(stellarMint);
    await store.create(
      makeRecord({
        idempotencyKey: "stellar-mint-order",
        phase: "burned",
        from: "arc",
        to: "stellar",
        recipient: STELLAR_ADDR,
        burnTxHash: ARC_BURN_TX,
      }),
    );
    expect(
      verifyInboxEventForRecord(
        stellarMint,
        makeRecord({
          from: "arc",
          to: "stellar",
          recipient: OTHER_STELLAR_ADDR,
          amount: "25",
          burnTxHash: ARC_BURN_TX,
          mintTxHash: "other-mint",
        }),
      ).length,
    ).toBeGreaterThanOrEqual(3);

    const attachedStellarMint = await attachInboxEvent({
      store,
      inboxStore: inbox,
      eventId: stellarMint.id,
      idempotencyKey: "stellar-mint-order",
    });
    expect(attachedStellarMint.outcome.record.phase).toBe("minted");
    expect(attachedStellarMint.outcome.record.mintTxHash).toBe(STELLAR_MINT_TX);
  });
});

describe("inbox webhook event and HTTP API + CLI", () => {
  it("dispatches inbox.event.recorded through WebhookDispatcher", async () => {
    const entry = makeArcBurnEntry();
    const event = inboxWebhookEvent(entry, { id: "evt-1", createdAt: 1234 });
    expect(event.type).toBe("inbox.event.recorded");
    expect(event.data.id).toBe(entry.id);
    expect(() => inboxWebhookEvent(entry, { id: "" })).toThrow(RangeError);
    expect(() => inboxWebhookEvent(entry, { createdAt: Number.NaN })).toThrow(
      RangeError,
    );

    const deliveries = new MemoryWebhookDeliveryStore();
    const sent: string[] = [];
    const dispatcher = new WebhookDispatcher({
      store: deliveries,
      endpoints: [
        {
          id: "ops",
          url: "https://example.com/webhooks",
          secret: "super-secret-key-1234",
          events: ["inbox.event.recorded"],
        },
      ],
      http: async (_url, req) => {
        sent.push(req.body);
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
        };
      },
    });

    await dispatcher.enqueue(event);
    const result = await dispatcher.dispatchDue();
    expect(result.deliveries).toHaveLength(1);
    expect(result.deliveries[0]?.status).toBe("delivered");
    expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({
      type: "inbox.event.recorded",
      data: { id: entry.id, position: "100" },
    });
  });

  it("serves inbox read routes and guarded attach route over the HTTP API", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const inbox = new MemoryEventInboxStore();
    const entry = makeArcBurnEntry();
    await inbox.put(entry);
    await store.create(makeRecord({ idempotencyKey: "api-order" }));
    await store.create(
      makeRecord({ idempotencyKey: "wrong-api-order", amount: "99" }),
    );

    // Server without token allows reads but blocks attach with 403
    const openApi = createApiServer({
      store,
      cursorStore,
      inboxStore: inbox,
      host: "127.0.0.1",
      port: 0,
    });
    const openAddr = await openApi.listen();
    cleanups.push(() => openApi.close());

    const listOpen = await fetch(`${openAddr.url}/inbox`);
    expect(listOpen.status).toBe(200);
    const attachBlocked = await fetch(
      `${openAddr.url}/inbox/${encodeURIComponent(entry.id)}/attach`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "api-order" }),
      },
    );
    expect(attachBlocked.status).toBe(403);

    // Server with token guards both reads and attach
    const api = createApiServer({
      store,
      cursorStore,
      inboxStore: inbox,
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
    });
    const addr = await api.listen();
    cleanups.push(() => api.close());

    const unauth = await fetch(
      `${addr.url}/inbox/${encodeURIComponent(entry.id)}/attach`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "api-order" }),
      },
    );
    expect(unauth.status).toBe(401);

    const authHeaders = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };

    const getRes = await fetch(
      `${addr.url}/inbox/${encodeURIComponent(entry.id)}`,
      { headers: authHeaders },
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({
      event: { id: entry.id, reason: "unmatched" },
    });

    const missingRes = await fetch(`${addr.url}/inbox/arc:0xmissing`, {
      headers: authHeaders,
    });
    expect(missingRes.status).toBe(404);

    // Mismatch returns 400 with differences
    const mismatchRes = await fetch(
      `${addr.url}/inbox/${encodeURIComponent(entry.id)}/attach`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ idempotencyKey: "wrong-api-order" }),
      },
    );
    expect(mismatchRes.status).toBe(400);
    const mismatchBody = (await mismatchRes.json()) as {
      error: string;
      differences: string[];
    };
    expect(mismatchBody.differences.length).toBeGreaterThan(0);

    // Match returns 200 and removes entry
    const okRes = await fetch(
      `${addr.url}/inbox/${encodeURIComponent(entry.id)}/attach`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ idempotencyKey: "api-order" }),
      },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      event: { id: entry.id },
      outcome: { changed: true, record: { phase: "burned" } },
    });

    // Second attach returns 404
    const secondRes = await fetch(
      `${addr.url}/inbox/${encodeURIComponent(entry.id)}/attach`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ idempotencyKey: "api-order" }),
      },
    );
    expect(secondRes.status).toBe(404);
  });

  it("supports parabola inbox list, show, and attach CLI commands", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "parabola-cli-store-"));
    const inboxDir = await mkdtemp(join(tmpdir(), "parabola-cli-inbox-"));
    cleanups.push(() => rm(storeDir, { recursive: true, force: true }));
    cleanups.push(() => rm(inboxDir, { recursive: true, force: true }));

    // Empty list
    const emptyOut = captureCli();
    await expect(
      main(["inbox", "list", "--inbox-dir", inboxDir], emptyOut.io),
    ).resolves.toBe(0);
    expect(emptyOut.stdout.join("")).toContain("No inbox events.");

    const store = new FileTransferStore(storeDir);
    const inbox = new FileEventInboxStore(inboxDir);
    const entry = makeArcBurnEntry();
    await inbox.put(entry);
    await store.create(makeRecord({ idempotencyKey: "cli-order" }));
    await store.create(
      makeRecord({ idempotencyKey: "cli-wrong", amount: "77" }),
    );

    // Tabular + JSON list
    const listOut = captureCli();
    await expect(
      main(["inbox", "list", "--inbox-dir", inboxDir], listOut.io),
    ).resolves.toBe(0);
    expect(listOut.stdout.join("")).toContain(entry.id);

    const listJson = captureCli();
    await expect(
      main(["inbox", "list", "--inbox-dir", inboxDir, "--json"], listJson.io),
    ).resolves.toBe(0);
    expect(JSON.parse(listJson.stdout.join(""))).toHaveLength(1);

    // Show human + JSON + missing
    const showOut = captureCli();
    await expect(
      main(["inbox", "show", entry.id, "--inbox-dir", inboxDir], showOut.io),
    ).resolves.toBe(0);
    expect(showOut.stdout.join("")).toContain(`tx: ${ARC_BURN_TX}`);

    const showJson = captureCli();
    await expect(
      main(
        ["inbox", "show", entry.id, "--inbox-dir", inboxDir, "--json"],
        showJson.io,
      ),
    ).resolves.toBe(0);
    expect(JSON.parse(showJson.stdout.join(""))).toMatchObject({
      id: entry.id,
      position: "100",
    });

    const missingShow = captureCli();
    await expect(
      main(
        ["inbox", "show", "arc:0xmissing", "--inbox-dir", inboxDir],
        missingShow.io,
      ),
    ).resolves.toBe(1);

    // Attach mismatch -> exit 1 with differences
    const badAttach = captureCli();
    await expect(
      main(
        [
          "inbox",
          "attach",
          entry.id,
          "cli-wrong",
          "--store-dir",
          storeDir,
          "--inbox-dir",
          inboxDir,
        ],
        badAttach.io,
      ),
    ).resolves.toBe(1);
    expect(badAttach.stderr.join("")).toContain("amount mismatch");

    // Attach match -> exit 0, removes from inbox
    const goodAttach = captureCli();
    await expect(
      main(
        [
          "inbox",
          "attach",
          entry.id,
          "cli-order",
          "--store-dir",
          storeDir,
          "--inbox-dir",
          inboxDir,
        ],
        goodAttach.io,
      ),
    ).resolves.toBe(0);
    expect(goodAttach.stdout.join("")).toContain(`attached ${entry.id}`);
    expect(await inbox.get(entry.id)).toBeUndefined();
    expect((await store.get("cli-order"))?.phase).toBe("burned");

    // Invalid subcommands / missing args
    const badSub = captureCli();
    await expect(main(["inbox", "nope"], badSub.io)).resolves.toBe(1);
    const noSub = captureCli();
    await expect(main(["inbox"], noSub.io)).resolves.toBe(1);
  });
});
