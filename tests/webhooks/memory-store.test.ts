import { runWebhookDeliveryStoreSuite } from "../../src/conformance/stores.js";
import { describe, expect, it } from "vitest";
import type { WebhookDelivery } from "../../src/webhooks/contracts.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";

function delivery(
  id: string,
  overrides: Partial<WebhookDelivery> = {},
): WebhookDelivery {
  return {
    id,
    eventId: `evt_${id}`,
    endpointId: "endpoint_1",
    url: "https://example.com/hooks",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: 1_000,
    createdAt: 1_000,
    updatedAt: 1_000,
    event: {
      id: `evt_${id}`,
      type: "transfer.minted",
      createdAt: 1_000,
      data: { idempotencyKey: id },
    },
    ...overrides,
  };
}

describe("memory webhook delivery store", () => {
  it("clones nested event data", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const record = delivery("delivery_1", {
      event: {
        id: "evt_1",
        type: "transfer.minted",
        createdAt: 1_000,
        data: { nested: { value: 1 } },
      },
    });
    await store.create(record);

    const first = await store.get("delivery_1");
    const firstData = first?.event.data as { nested: { value: number } };
    firstData.nested.value = 2;

    const second = await store.get("delivery_1");
    const secondData = second?.event.data as { nested: { value: number } };
    expect(secondData.nested.value).toBe(1);
  });

  it("rejects an invalid due limit", async () => {
    const store = new MemoryWebhookDeliveryStore();

    await expect(store.listDue(1_000, -1)).rejects.toThrow(RangeError);
    await expect(store.listDue(1_000, 1.5)).rejects.toThrow(RangeError);
    await expect(store.listFailed(-1)).rejects.toThrow(RangeError);
  });
});

runWebhookDeliveryStoreSuite(
  "MemoryWebhookDeliveryStore",
  () => new MemoryWebhookDeliveryStore(),
  { describe, it, expect },
);
