# Stellar Event History Beyond the RPC Retention Window

Soroban RPC endpoints retain a bounded window of ledger history (typically ~7 days on public endpoints). When backfilling or recovering from a long outage, `indexStellarBurns()` and `indexStellarMints()` can automatically fall back to Stellar Horizon for ledgers older than the RPC retention window.

## How Range Splitting Works

1. `readStellarEventsWithSource()` queries `reader.getHealth()` to read `oldestLedger`.
2. **Inside window (`startLedger >= oldestLedger`):** Reads directly from Soroban RPC (`source: "rpc"`).
3. **Before window (`endLedger < oldestLedger`):** Reads from Horizon (`source: "horizon"`), decoding Soroban contract events from each transaction's `result_meta_xdr` (`TransactionMeta` V3/V4) and feeding them into the exact same burn/mint decoders and matching logic.
4. **Across boundary (`startLedger < oldestLedger <= endLedger`):** Splits the range at `oldestLedger`, reading `[startLedger, oldestLedger - 1]` from Horizon and `[oldestLedger, endLedger]` from Soroban RPC.
5. **Unavailable range:** If ledgers are older than `oldestLedger` and no Horizon reader/URL is available (or Horizon returns an error), throws `LedgerRangeUnavailableError` naming the unavailable `startLedger..endLedger` range.

## Usage

```ts
import {
  createHorizonEventReader,
  indexStellarMints,
} from "@asctp/parabola/indexer";

const summary = await indexStellarMints(store, {
  network: "mainnet",
  startLedger: 50_000_000,
  endLedger: 50_005_000,
  horizonUrl: "https://horizon.stellar.org",
});

console.log(summary.sources); // e.g. { horizon: 3, rpc: 2 }
```
