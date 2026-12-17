import { describe, expect, it } from "vitest";
import {
  type TransferHookState,
  runCancellableQuery,
  transferHookReducer,
} from "../packages/react/src/index.js";

describe("@asctp/parabola-react state machines", () => {
  it("transitions through idle -> signing -> burning -> attesting -> minting -> success and reset", () => {
    let state: TransferHookState<{ burnTxHash: string; mintTxHash: string }> = {
      status: "idle",
    };

    state = transferHookReducer(state, { type: "START" });
    expect(state.status).toBe("signing");

    state = transferHookReducer(state, {
      type: "BURNING",
      burnTxHash: "0xburn",
    });
    expect(state).toEqual({ status: "burning", burnTxHash: "0xburn" });

    state = transferHookReducer(state, {
      type: "ATTESTING",
      burnTxHash: "0xburn",
    });
    expect(state).toEqual({ status: "attesting", burnTxHash: "0xburn" });

    state = transferHookReducer(state, {
      type: "MINTING",
      burnTxHash: "0xburn",
    });
    expect(state).toEqual({ status: "minting", burnTxHash: "0xburn" });

    state = transferHookReducer(state, {
      type: "SUCCESS",
      result: { burnTxHash: "0xburn", mintTxHash: "mint1" },
    });
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.result.mintTxHash).toBe("mint1");
    }

    state = transferHookReducer(state, { type: "RESET" });
    expect(state).toEqual({ status: "idle" });
  });

  it("handles pending and error states without auto-retrying", () => {
    const pending = transferHookReducer<{ burnTxHash: string }>(
      { status: "idle" },
      { type: "PENDING", result: { burnTxHash: "0xpending" } },
    );
    expect(pending.status).toBe("pending");

    const err = transferHookReducer(
      { status: "burning", burnTxHash: "0xburn" },
      {
        type: "ERROR",
        error: new Error("user rejected"),
        burnTxHash: "0xburn",
      },
    );
    expect(err.status).toBe("error");
    if (err.status === "error") {
      expect(err.error.message).toBe("user rejected");
      expect(err.burnTxHash).toBe("0xburn");
    }
  });

  it("suppresses stale results when aborted on unmount or StrictMode double-invoke", async () => {
    const controller = new AbortController();
    const promise = runCancellableQuery(async () => {
      controller.abort();
      return { fee: "0.01" };
    }, controller.signal);

    expect(await promise).toBeUndefined();

    const activeController = new AbortController();
    const ok = await runCancellableQuery(
      async () => ({ fee: "0.01" }),
      activeController.signal,
    );
    expect(ok).toEqual({ status: "success", data: { fee: "0.01" } });
  });
});
