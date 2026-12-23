export type TransferHookState<TResult = unknown> =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "burning"; burnTxHash?: string }
  | { status: "attesting"; burnTxHash: string }
  | { status: "minting"; burnTxHash: string }
  | { status: "success"; result: TResult }
  | { status: "pending"; result: TResult }
  | { status: "error"; error: Error; burnTxHash?: string };

export type TransferHookAction<TResult = unknown> =
  | { type: "START" }
  | { type: "BURNING"; burnTxHash?: string }
  | { type: "ATTESTING"; burnTxHash: string }
  | { type: "MINTING"; burnTxHash: string }
  | { type: "SUCCESS"; result: TResult }
  | { type: "PENDING"; result: TResult }
  | { type: "ERROR"; error: Error; burnTxHash?: string }
  | { type: "RESET" };

export function transferHookReducer<TResult>(
  _state: TransferHookState<TResult>,
  action: TransferHookAction<TResult>,
): TransferHookState<TResult> {
  switch (action.type) {
    case "START":
      return { status: "signing" };
    case "BURNING":
      return { status: "burning", burnTxHash: action.burnTxHash };
    case "ATTESTING":
      return { status: "attesting", burnTxHash: action.burnTxHash };
    case "MINTING":
      return { status: "minting", burnTxHash: action.burnTxHash };
    case "SUCCESS":
      return { status: "success", result: action.result };
    case "PENDING":
      return { status: "pending", result: action.result };
    case "ERROR":
      return {
        status: "error",
        error: action.error,
        burnTxHash: action.burnTxHash,
      };
    case "RESET":
      return { status: "idle" };
  }
}

export type AsyncQueryState<TData> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; data: TData }
  | { status: "error"; error: Error };

/**
 * Execute an async SDK query safely with AbortSignal support so unmounts and
 * React StrictMode double-invocations never commit stale results.
 */
export async function runCancellableQuery<TData>(
  fn: (signal: AbortSignal) => Promise<TData>,
  signal: AbortSignal,
): Promise<AsyncQueryState<TData> | undefined> {
  try {
    const data = await fn(signal);
    if (signal.aborted) {
      return undefined;
    }
    return { status: "success", data };
  } catch (err) {
    if (signal.aborted) {
      return undefined;
    }
    return {
      status: "error",
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}
