import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileTransferStore,
  MemoryTransferStore,
  RemoteTransferStore,
  StaleLeaseError,
  type TransferRecord,
} from "../../src/execution/index.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/index.js";
import { type StoreServer, createStoreServer } from "../../src/store-server.js";

const tempDirs: string[] = [];
const servers: StoreServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) {
      await s.close();
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

function makeRecord(
  key: string,
  phase: TransferRecord["phase"],
): TransferRecord {
  return {
    idempotencyKey: key,
    phase,
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

describe("Fencing tokens on transfer leases", () => {
  it("MemoryTransferStore issues monotonic tokens and rejects stale writes with StaleLeaseError", async () => {
    const store = new MemoryTransferStore();
    const key = "fence-mem-1";
    await store.create(makeRecord(key, "planned"));

    const claim1 = await store.claim(key, "worker-a", 10);
    expect(claim1.status).toBe("claimed");
    if (claim1.status !== "claimed") {
      throw new Error("expected claimed");
    }
    expect(claim1.fencingToken).toBe(1);

    // Release and re-claim by worker-b -> token must strictly increase
    await store.release(key, "worker-a");
    const claim2 = await store.claim(key, "worker-b", 30_000);
    expect(claim2.status).toBe("claimed");
    if (claim2.status !== "claimed") {
      throw new Error("expected claimed");
    }
    expect(claim2.fencingToken).toBe(2);

    // Worker-b writes minted state with token 2
    await store.put(makeRecord(key, "minted"), {
      fencingToken: claim2.fencingToken,
    });

    // Stalled worker-a tries to overwrite with stale token 1 -> rejected
    await expect(
      store.put(makeRecord(key, "burning"), {
        fencingToken: claim1.fencingToken,
      }),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    // New owner's record remains intact
    const current = await store.get(key);
    expect(current?.phase).toBe("minted");
  });

  it("FileTransferStore keeps fencing tokens monotonic across release and store restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parabola-fence-file-"));
    tempDirs.push(dir);
    const key = "fence-file-1";

    const store1 = new FileTransferStore(dir);
    await store1.create(makeRecord(key, "planned"));
    const claim1 = await store1.claim(key, "worker-a", 30_000);
    expect(claim1.status).toBe("claimed");
    if (claim1.status !== "claimed") {
      throw new Error("expected claimed");
    }
    expect(claim1.fencingToken).toBe(1);
    await store1.release(key, "worker-a");

    // Simulate store restart with a fresh FileTransferStore instance
    const store2 = new FileTransferStore(dir);
    const claim2 = await store2.claim(key, "worker-b", 30_000);
    expect(claim2.status).toBe("claimed");
    if (claim2.status !== "claimed") {
      throw new Error("expected claimed");
    }
    expect(claim2.fencingToken).toBe(2);

    await store2.put(makeRecord(key, "minted"), {
      fencingToken: claim2.fencingToken,
    });

    await expect(
      store2.put(makeRecord(key, "burning"), {
        fencingToken: claim1.fencingToken,
      }),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    expect((await store2.get(key))?.phase).toBe("minted");
  });

  it("RemoteTransferStore and StoreServer propagate fencing tokens and StaleLeaseError", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
    });
    servers.push(server);
    const { url } = await server.listen();

    const remote = new RemoteTransferStore({ url });
    const key = "fence-remote-1";
    await remote.create(makeRecord(key, "planned"));

    const claim1 = await remote.claim(key, "worker-a", 30_000);
    expect(claim1.status).toBe("claimed");
    if (claim1.status !== "claimed") {
      throw new Error("expected claimed");
    }
    expect(claim1.fencingToken).toBe(1);
    await remote.release(key, "worker-a");

    const claim2 = await remote.claim(key, "worker-b", 30_000);
    expect(claim2.status).toBe("claimed");
    if (claim2.status !== "claimed") {
      throw new Error("expected claimed");
    }
    expect(claim2.fencingToken).toBe(2);

    await remote.put(makeRecord(key, "minted"), {
      fencingToken: claim2.fencingToken,
    });

    await expect(
      remote.put(makeRecord(key, "burning"), {
        fencingToken: claim1.fencingToken,
      }),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    expect((await remote.get(key))?.phase).toBe("minted");
  });
});
