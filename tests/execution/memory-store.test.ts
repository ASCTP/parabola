import { expect, it } from "vitest";
import { transferHooks } from "../stores/hooks.js";
import { runTransferStoreSuite } from "../../src/conformance/stores.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";

runTransferStoreSuite(
  "MemoryTransferStore",
  () => new MemoryTransferStore(),
  transferHooks,
);

it("reclaims an expired lease", async () => {
  const store = new MemoryTransferStore();
  await store.claim("order-1", "owner-a", 0);

  await expect(
    store.claim("order-1", "owner-b", 60_000),
  ).resolves.toMatchObject({ status: "claimed" });
  await expect(store.renew("order-1", "owner-a", 60_000)).resolves.toBe(false);
});
