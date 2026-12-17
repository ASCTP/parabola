import { expect, it } from "vitest";
import {
  runTransferStoreSuite,
  runIndexerCursorStoreSuite,
  runWebhookDeliveryStoreSuite,
  runWebhookEndpointStoreSuite,
} from "../../src/conformance/stores.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { MemoryWebhookEndpointStore } from "../../src/webhooks/endpoint-memory-store.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";
import { transferHooks } from "./hooks.js";

// A setup exception must not count as a detected contract violation.
const brokenHooks = {
  ...transferHooks,
  it(name: string, run: () => Promise<void>) {
    it(`detects violation: ${name}`, async () => {
      await expect(run()).rejects.toMatchObject({ name: "AssertionError" });
    });
  },
};

class BrokenTransferStore extends MemoryTransferStore {
  override async create(item: Parameters<MemoryTransferStore["create"]>[0]) {
    await super.create(item);
    return true;
  }
  override async list() {
    return [];
  }
  override async get(key: string) {
    return key === "order-1" ? super.get(key) : undefined;
  }
  override async put() {}
  override async delete() {}
  override async claim() {
    return { status: "claimed" as const };
  }
  override async renew() {
    return true;
  }
}

runTransferStoreSuite(
  "broken transfers",
  () => new BrokenTransferStore(),
  brokenHooks,
);
runIndexerCursorStoreSuite(
  "broken cursors",
  () => ({
    async get(stream) {
      return { stream, blockNumber: 0n, blockHash: "0x00", updatedAt: 0 };
    },
    async put() {},
    async delete() {},
  }),
  brokenHooks,
);
runWebhookEndpointStoreSuite(
  "broken endpoints",
  () =>
    Object.assign(new MemoryWebhookEndpointStore(), {
      async create() {
        return false;
      },
    }),
  brokenHooks,
);
runWebhookDeliveryStoreSuite(
  "broken deliveries",
  () =>
    Object.assign(new MemoryWebhookDeliveryStore(), {
      async create() {
        return false;
      },
    }),
  brokenHooks,
);
