import type { resolveBurn } from "@asctp/parabola";
import type { HistoryEntry } from "./history.js";

export const RESUME_INTERVAL_MS = 5000;

/**
 * Reads a burn back from Iris until Circle has signed it, and resolves with the
 * attestation. Read-only: nothing is signed or submitted. Errors, including a burn
 * Iris has not indexed yet, are retried until `signal` aborts.
 */
export async function awaitAttestation(
  entry: Pick<HistoryEntry, "from" | "burnTxHash" | "network">,
  resolve: typeof resolveBurn,
  signal: AbortSignal,
  intervalMs: number = RESUME_INTERVAL_MS,
): Promise<string | null> {
  while (!signal.aborted) {
    try {
      const burn = await resolve({ from: entry.from, burnTxHash: entry.burnTxHash, network: entry.network });
      if (burn.attestation) return burn.attestation;
    } catch {
      // Not indexed yet, or Iris unreachable: try again.
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  return null;
}
