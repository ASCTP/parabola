import { runWebhookEndpointStoreSuite } from "../../src/conformance/stores.js";
import { describe, expect, it } from "vitest";
import type { WebhookEndpoint } from "../../src/webhooks/contracts.js";
import { MemoryWebhookEndpointStore } from "../../src/webhooks/endpoint-memory-store.js";

function endpoint(
  id: string,
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    id,
    url: `https://example.com/${id}`,
    secret: `secret_${id}`,
    events: ["transfer.minted"],
    ...overrides,
  };
}

describe("memory webhook endpoint store", () => {
  it("clones the event filter", async () => {
    const store = new MemoryWebhookEndpointStore();
    const record = endpoint("orders");
    await store.create(record);

    (record.events as string[]).push("transfer.failed");

    expect((await store.get("orders"))?.events).toEqual(["transfer.minted"]);
  });
});

runWebhookEndpointStoreSuite(
  "MemoryWebhookEndpointStore",
  () => new MemoryWebhookEndpointStore(),
  { describe, it, expect },
);
