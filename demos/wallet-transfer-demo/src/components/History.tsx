import type { ChainId, Network } from "@asctp/parabola";
import type { HistoryEntry } from "../lib/history.js";
import { explorerUrl } from "../lib/explorer.js";
import { shortenTxHash } from "../lib/formatting.js";

const PHASE_LABEL = {
  burned: "Waiting for attestation",
  attested: "Ready to complete",
  complete: "Complete",
} as const;

interface Props {
  entries: HistoryEntry[];
  network: Network;
  canComplete: (to: ChainId) => boolean;
  completing: boolean;
  onComplete: (entry: HistoryEntry) => void;
  onRemove: (entry: HistoryEntry) => void;
}

export function History({ entries, network, canComplete, completing, onComplete, onRemove }: Props) {
  if (entries.length === 0) {
    return <p className="hint">No transfers stored in this browser for the connected wallets.</p>;
  }

  return (
    <ul className="history">
      {entries.map((entry) => (
        <li key={entry.burnTxHash} className="history-entry">
          <div className="history-row">
            <span>
              {entry.amount} USDC, {entry.from} to {entry.to}
            </span>
            <span className={`history-phase ${entry.phase}`}>{PHASE_LABEL[entry.phase]}</span>
          </div>
          <div className="history-row">
            <span className="history-links">
              <a href={explorerUrl(entry.from, entry.burnTxHash, network)} target="_blank" rel="noreferrer">
                Burn {shortenTxHash(entry.burnTxHash)}
              </a>
              {entry.mintTxHash && (
                <a href={explorerUrl(entry.to, entry.mintTxHash, network)} target="_blank" rel="noreferrer">
                  Mint {shortenTxHash(entry.mintTxHash)}
                </a>
              )}
            </span>
            <span className="history-actions">
              {entry.phase === "attested" && (
                <button type="button" onClick={() => onComplete(entry)} disabled={completing || !canComplete(entry.to)}>
                  {canComplete(entry.to) ? "Complete" : `Connect ${entry.to} wallet`}
                </button>
              )}
              <button type="button" className="link-button" onClick={() => onRemove(entry)}>
                Remove
              </button>
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
