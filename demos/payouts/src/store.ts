import type { PayoutBatch, PayoutBatchStore } from "./types.js";

/** In-memory batch store. Swap for a database in a real deployment. */
export class MemoryPayoutBatchStore implements PayoutBatchStore {
  private readonly batches = new Map<string, PayoutBatch>();

  async get(id: string): Promise<PayoutBatch | undefined> {
    const batch = this.batches.get(id);
    return batch ? structuredClone(batch) : undefined;
  }

  async put(batch: PayoutBatch): Promise<void> {
    this.batches.set(batch.id, structuredClone(batch));
  }

  async list(): Promise<PayoutBatch[]> {
    return [...this.batches.values()].map((batch) => structuredClone(batch));
  }
}
