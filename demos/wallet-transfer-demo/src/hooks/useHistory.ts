import { useCallback, useEffect, useRef, useState } from "react";
import { resolveBurn, type Network } from "@asctp/parabola";
import { browserStorage, loadHistory, removeEntry, saveEntry, type HistoryEntry } from "../lib/history.js";
import { awaitAttestation } from "../lib/resume.js";

/**
 * History of the connected wallets on the selected network. Every burn that is not yet
 * attested is followed until it is, including ones started before a reload.
 */
export function useHistory(
  network: Network,
  addresses: (string | null)[],
  resolve: typeof resolveBurn = resolveBurn,
  intervalMs?: number,
) {
  const [revision, setRevision] = useState(0);
  const storage = browserStorage();
  const entries = addresses
    .flatMap((address) => (address ? loadHistory(storage, network, address) : []))
    .sort((a, b) => b.createdAt - a.createdAt);

  const save = useCallback((entry: HistoryEntry) => {
    saveEntry(browserStorage(), entry);
    setRevision((r) => r + 1);
  }, []);

  const polls = useRef(new Map<string, AbortController>());

  const remove = useCallback((entry: HistoryEntry) => {
    polls.current.get(entry.burnTxHash)?.abort();
    polls.current.delete(entry.burnTxHash);
    removeEntry(browserStorage(), entry);
    setRevision((r) => r + 1);
  }, []);

  const waiting = entries.filter((e) => e.phase === "burned");
  const waitingKey = waiting.map((e) => e.burnTxHash).join(",");

  useEffect(() => {
    // Stop following burns that are no longer listed (wallet or network changed).
    for (const [hash, controller] of polls.current) {
      if (waiting.some((e) => e.burnTxHash === hash)) continue;
      controller.abort();
      polls.current.delete(hash);
    }
    for (const entry of waiting) {
      if (polls.current.has(entry.burnTxHash)) continue;
      const controller = new AbortController();
      polls.current.set(entry.burnTxHash, controller);
      void awaitAttestation(entry, resolve, controller.signal, intervalMs).then((attestationHash) => {
        if (attestationHash && !controller.signal.aborted) {
          save({ ...entry, phase: "attested", attestationHash });
        }
      });
    }
    // `waitingKey` stands for `waiting`, which is a new array on every render.
  }, [waitingKey, revision, resolve, intervalMs, save]);

  useEffect(
    () => () => {
      for (const controller of polls.current.values()) controller.abort();
      polls.current.clear();
    },
    [],
  );

  return { entries, save, remove };
}
