import { describe, expect, it } from "vitest";
import {
  type HistoryEntry,
  type HistoryStorage,
  historyKey,
  loadHistory,
  MAX_ENTRIES,
  MAX_STORED_CHARS,
  removeEntry,
  saveEntry,
} from "../../../demos/wallet-transfer-demo/src/lib/history.js";

function memoryStorage(): HistoryStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

function entry(n: number, over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    burnTxHash: `burn-${n}`,
    from: "arc",
    to: "stellar",
    network: "testnet",
    sender: "0xsender",
    recipient: "GRECIPIENT",
    amount: "1.5",
    phase: "burned",
    createdAt: n,
    ...over,
  };
}

const list = (storage: HistoryStorage) =>
  loadHistory(storage, "testnet", "0xsender");

describe("transfer history storage", () => {
  it("keeps one list per network and wallet, newest first", () => {
    const storage = memoryStorage();
    saveEntry(storage, entry(1));
    saveEntry(storage, entry(2));
    saveEntry(storage, entry(3, { network: "mainnet" }));
    expect(list(storage).map((e) => e.burnTxHash)).toEqual([
      "burn-2",
      "burn-1",
    ]);
    expect(loadHistory(storage, "testnet", "0xother")).toEqual([]);
  });

  it("updates an entry without moving its phase backwards", () => {
    const storage = memoryStorage();
    saveEntry(storage, entry(1, { phase: "complete", mintTxHash: "mint" }));
    saveEntry(storage, entry(1, { phase: "burned", createdAt: 99 }));
    expect(list(storage)).toEqual([
      entry(1, { phase: "complete", mintTxHash: "mint" }),
    ]);
  });

  it("removes one entry", () => {
    const storage = memoryStorage();
    saveEntry(storage, entry(1));
    saveEntry(storage, entry(2));
    removeEntry(storage, entry(1));
    expect(list(storage).map((e) => e.burnTxHash)).toEqual(["burn-2"]);
  });

  it.each([
    "not json",
    "null",
    "[]",
    '{"version":2,"entries":[]}',
    '{"version":1,"entries":{}}',
  ])("reads %s as an empty history", (raw) => {
    const storage = memoryStorage();
    storage.setItem(historyKey("testnet", "0xsender"), raw);
    expect(list(storage)).toEqual([]);
  });

  it("drops malformed entries and keeps the rest", () => {
    const storage = memoryStorage();
    storage.setItem(
      historyKey("testnet", "0xsender"),
      JSON.stringify({
        version: 1,
        entries: [
          entry(1),
          { burnTxHash: 5 },
          null,
          entry(2, { phase: "toString" as never }),
        ],
      }),
    );
    expect(list(storage)).toEqual([entry(1)]);
  });

  it("evicts finished transfers before unfinished ones at the entry limit", () => {
    const storage = memoryStorage();
    saveEntry(storage, entry(0));
    for (let n = 1; n <= MAX_ENTRIES; n++)
      saveEntry(storage, entry(n, { phase: "complete" }));
    const hashes = list(storage).map((e) => e.burnTxHash);
    expect(hashes).toHaveLength(MAX_ENTRIES);
    expect(hashes).toContain("burn-0");
    expect(hashes).not.toContain("burn-1");
  });

  it("stays under the size limit", () => {
    const storage = memoryStorage();
    for (let n = 0; n < 30; n++)
      saveEntry(storage, entry(n, { attestationHash: "a".repeat(6000) }));
    expect(
      storage.getItem(historyKey("testnet", "0xsender"))?.length,
    ).toBeLessThanOrEqual(MAX_STORED_CHARS);
    expect(list(storage)[0]?.burnTxHash).toBe("burn-29");
  });

  it("does nothing, without throwing, when storage is missing or failing", () => {
    const broken: HistoryStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    for (const storage of [undefined, broken]) {
      expect(() => saveEntry(storage, entry(1))).not.toThrow();
      expect(() => removeEntry(storage, entry(1))).not.toThrow();
      expect(loadHistory(storage, "testnet", "0xsender")).toEqual([]);
    }
  });
});
