import { TransferAbortedError } from "../errors.js";
import type { TransferPhase } from "../kernel/state.js";

export function throwIfAborted(
  signal: AbortSignal | undefined,
  phase: TransferPhase,
  burnTxHash?: string,
): void {
  if (signal?.aborted) {
    throw new TransferAbortedError(phase, burnTxHash, signal.reason);
  }
}

/** Waits `ms`, or rejects with the signal's reason as soon as it aborts. */
export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
