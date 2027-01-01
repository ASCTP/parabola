import { beforeEach, describe, expect, it, vi } from "vitest";
import { ARC_TESTNET } from "../../src/constants.js";
import type { ArcRawLog } from "../../src/indexer/contracts.js";

const subscribeMock = vi.fn();
const unsubscribeMock = vi.fn();
const closeRpcClientMock = vi.fn();
const webSocketCalls: Array<{ url: string; config: unknown }> = [];
let subscriptionsSize = 0;
let requestsSize = 0;

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    webSocket: (url: string, config?: unknown) => {
      webSocketCalls.push({ url, config });
      return () => ({
        value: {
          subscribe: subscribeMock,
          getRpcClient: async () => ({
            subscriptions: { size: subscriptionsSize },
            requests: { size: requestsSize },
            close: closeRpcClientMock,
          }),
        },
      });
    },
  };
});

const { createArcWebSocketTransport } = await import(
  "../../src/indexer/arc-watch.js"
);

beforeEach(() => {
  vi.clearAllMocks();
  webSocketCalls.length = 0;
  subscriptionsSize = 0;
  requestsSize = 0;
  unsubscribeMock.mockResolvedValue({ result: true });
});

describe("createArcWebSocketTransport", () => {
  it("subscribes with viem webSocket(reconnect: false) and normalizes RPC logs", async () => {
    let onData!: (data: unknown) => void;
    subscribeMock.mockImplementation(async (args) => {
      onData = args.onData;
      return { subscriptionId: "0x1", unsubscribe: unsubscribeMock };
    });

    const received: ArcRawLog[] = [];
    const transport = createArcWebSocketTransport(ARC_TESTNET.wsUrl, "testnet");
    const sub = await transport.subscribe({
      address: ARC_TESTNET.tokenMessengerV2,
      topics: ["0xabc"],
      onLog: (log) => received.push(log),
      onError: () => {},
    });

    expect(webSocketCalls).toEqual([
      { url: ARC_TESTNET.wsUrl, config: { reconnect: false } },
    ]);
    expect(subscribeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        params: [
          "logs",
          {
            address: ARC_TESTNET.tokenMessengerV2,
            topics: ["0xabc"],
          },
        ],
      }),
    );

    onData({
      result: {
        address: ARC_TESTNET.tokenMessengerV2,
        blockHash: `0x${"a".repeat(64)}`,
        blockNumber: "0x10",
        data: "0x1234",
        logIndex: "0x2",
        removed: false,
        topics: ["0xabc"],
        transactionHash: `0x${"b".repeat(64)}`,
      },
    });
    // Non-object payloads are ignored safely.
    onData({ result: null });

    expect(received).toEqual([
      {
        address: ARC_TESTNET.tokenMessengerV2,
        blockHash: `0x${"a".repeat(64)}`,
        blockNumber: 16n,
        data: "0x1234",
        logIndex: 2,
        removed: false,
        topics: ["0xabc"],
        transactionHash: `0x${"b".repeat(64)}`,
      },
    ]);

    // When another subscription shares the socket, unsubscribe does not close the shared client.
    subscriptionsSize = 1;
    await sub.unsubscribe();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    expect(closeRpcClientMock).not.toHaveBeenCalled();

    // Idempotent second unsubscribe is a no-op.
    await sub.unsubscribe();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it("evicts the rpc client and propagates errors once on socket failure", async () => {
    let onError!: (err: unknown) => void;
    subscribeMock.mockImplementation(async (args) => {
      onError = args.onError;
      return { subscriptionId: "0x1", unsubscribe: unsubscribeMock };
    });

    const errors: Error[] = [];
    const transport = createArcWebSocketTransport(
      "wss://custom.example.test",
      "mainnet",
    );
    await transport.subscribe({
      address: ARC_TESTNET.tokenMessengerV2,
      topics: ["0xabc"],
      onLog: () => {},
      onError: (err) => errors.push(err),
    });

    subscriptionsSize = 0;
    onError("socket dropped");
    onError("duplicate error");

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe("socket dropped");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closeRpcClientMock).toHaveBeenCalledTimes(1);
  });

  it("closes the rpc client when initial subscribe throws", async () => {
    subscribeMock.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const transport = createArcWebSocketTransport(ARC_TESTNET.wsUrl, "testnet");

    await expect(
      transport.subscribe({
        address: ARC_TESTNET.tokenMessengerV2,
        topics: ["0xabc"],
        onLog: () => {},
        onError: () => {},
      }),
    ).rejects.toThrow("connect ECONNREFUSED");

    expect(closeRpcClientMock).toHaveBeenCalledTimes(1);
  });
});
