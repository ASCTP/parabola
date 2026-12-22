// @vitest-environment happy-dom
/// <reference lib="dom" />
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { History } from "../../../demos/wallet-transfer-demo/src/components/History.js";
import { useHistory } from "../../../demos/wallet-transfer-demo/src/hooks/useHistory.js";
import {
  historyKey,
  type HistoryEntry,
  saveEntry,
} from "../../../demos/wallet-transfer-demo/src/lib/history.js";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const entry: HistoryEntry = {
  burnTxHash: "0xburn",
  from: "arc",
  to: "stellar",
  network: "testnet",
  sender: "0xsender",
  recipient: "GRECIPIENT",
  amount: "1.5",
  phase: "burned",
  createdAt: 1,
};

const resolve = vi.fn();
let container: HTMLDivElement;
let root: Root;

function View() {
  const history = useHistory("testnet", ["0xsender", null], resolve, 1);
  return (
    <History
      entries={history.entries}
      network="testnet"
      canComplete={() => true}
      completing={false}
      onComplete={() => {}}
      onRemove={history.remove}
    />
  );
}

async function render() {
  await act(async () => root.render(<View />));
}
const settle = () => act(() => new Promise((done) => setTimeout(done, 20)));

beforeEach(() => {
  window.localStorage.clear();
  resolve.mockReset();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

describe("wallet demo history", () => {
  it("resumes a stored burn until Iris returns its attestation", async () => {
    saveEntry(window.localStorage, entry);
    resolve
      .mockRejectedValueOnce(new Error("not indexed"))
      .mockResolvedValueOnce({ attestation: null })
      .mockResolvedValue({ attestation: "0xatt" });
    await render();
    expect(container.textContent).toContain("Waiting for attestation");
    await settle();
    expect(container.textContent).toContain("Ready to complete");
    expect(resolve).toHaveBeenCalledWith({
      from: "arc",
      burnTxHash: "0xburn",
      network: "testnet",
    });
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("shows an empty history for corrupted storage", async () => {
    window.localStorage.setItem(historyKey("testnet", "0xsender"), "{oops");
    await render();
    expect(container.textContent).toContain("No transfers stored");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("removes an entry and stops following it", async () => {
    saveEntry(window.localStorage, entry);
    resolve.mockResolvedValue({ attestation: null });
    await render();
    const remove = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Remove",
    );
    await act(async () => remove?.click());
    expect(container.textContent).toContain("No transfers stored");
    await settle();
    const calls = resolve.mock.calls.length;
    await settle();
    expect(resolve.mock.calls.length).toBe(calls);
  });
});
