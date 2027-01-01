import type { IndexerCursor } from "./cursor.js";
import { InvalidIndexerCursorError } from "./errors.js";

const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * Validation shared by every `IndexerCursorStore`, so a cursor that one store
 * rejects is rejected by all of them with the same error.
 */
export function validateIndexerCursor(cursor: IndexerCursor): void {
  if (cursor.stream.trim() === "") {
    throw new InvalidIndexerCursorError("stream must be a non-empty string");
  }
  if (cursor.blockNumber < 0n) {
    throw new InvalidIndexerCursorError("blockNumber must not be negative");
  }
  if (!BLOCK_HASH.test(cursor.blockHash)) {
    throw new InvalidIndexerCursorError(
      "blockHash must be a 32-byte hex string",
    );
  }
  if (!Number.isFinite(cursor.updatedAt) || cursor.updatedAt < 0) {
    throw new InvalidIndexerCursorError(
      "updatedAt must be a non-negative finite number",
    );
  }
}
