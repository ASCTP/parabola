import { rpc } from "@stellar/stellar-sdk";
import { createPublicClient, http } from "viem";
import { arcMainnetChain, arcTestnetChain } from "../chains/arc.js";
import { arcConfig, stellarConfig } from "../constants.js";
import type { SettlementMetrics } from "../observability.js";
import type { ChainId, Network } from "../types.js";
import type { IndexerSummary } from "./contracts.js";
import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";

export type IndexerKind = "burns" | "mints";

export interface IndexerStreamConfig {
  chain: ChainId;
  kind: IndexerKind;
  network: Network;
  /** Cursor stream identifier. Defaults to `${chain}:${network}:${kind}`. */
  stream?: string;
  /** Optional RPC URL used when `getHead` is omitted. */
  rpcUrl?: string;
  /** Optional head block/ledger reader override (recommended for tests or shared RPC clients). */
  getHead?: () => Promise<bigint>;
  /** Optional per-stream lag threshold override (blocks on Arc, ledgers on Stellar). */
  maxLag?: bigint;
  /** Optional per-stream maximum seconds since the last cursor update before degraded. */
  maxStalenessSeconds?: number;
}

export interface IndexerLagThresholds {
  /** Maximum allowed Arc block lag before reporting degraded. Defaults to 50. */
  maxArcBlockLag?: bigint;
  /** Maximum allowed Stellar ledger lag before reporting degraded. Defaults to 30. */
  maxStellarLedgerLag?: bigint;
  /** Maximum allowed seconds since the last cursor update before reporting degraded. Defaults to 300. */
  maxStalenessSeconds?: number;
}

export const DEFAULT_INDEXER_THRESHOLDS = {
  maxArcBlockLag: 50n,
  maxStellarLedgerLag: 30n,
  maxStalenessSeconds: 300,
} as const;

export interface IndexerStreamStatus {
  stream: string;
  chain: ChainId;
  kind: IndexerKind;
  network: Network;
  head: bigint | null;
  cursor: bigint | null;
  lag: bigint | null;
  cursorUpdatedAt: number | null;
  secondsSinceUpdate: number | null;
  status: "ok" | "degraded";
  reasons: string[];
  error?: string;
}

export interface IndexerHealthStatus {
  status: "ok" | "degraded";
  reasons: string[];
  streams: IndexerStreamStatus[];
  checkedAt: number;
}

export interface GetIndexerStatusOptions {
  cursorStore: IndexerCursorStore;
  streams: readonly IndexerStreamConfig[];
  thresholds?: IndexerLagThresholds;
  now?: () => number;
}

export interface RecordIndexerSyncMetricsParams {
  chain: ChainId;
  kind: IndexerKind;
  network: Network;
  status: "ok" | "error";
  head?: bigint;
  cursor?: IndexerCursor;
  summary?: IndexerSummary;
  now?: number;
}

export function defaultIndexerStreamName(
  chain: ChainId,
  network: Network,
  kind: IndexerKind,
): string {
  return `${chain}:${network}:${kind}`;
}

export function recordIndexerSyncMetrics(
  metrics: SettlementMetrics | undefined,
  params: RecordIndexerSyncMetricsParams,
): void {
  if (!metrics) {
    return;
  }

  const baseLabels = {
    chain: params.chain,
    kind: params.kind,
    network: params.network,
  };

  metrics.counter("parabola_indexer_sync_cycles_total", 1, {
    ...baseLabels,
    status: params.status,
  });

  if (params.status === "error") {
    metrics.counter("parabola_indexer_sync_failures_total", 1, baseLabels);
  }

  if (params.head !== undefined) {
    metrics.gauge(
      "parabola_indexer_head_position",
      Number(params.head),
      baseLabels,
    );
  }

  if (params.cursor !== undefined) {
    const cursorPos = params.cursor.blockNumber;
    metrics.gauge(
      "parabola_indexer_cursor_position",
      Number(cursorPos),
      baseLabels,
    );
    if (params.head !== undefined) {
      const lag = params.head > cursorPos ? params.head - cursorPos : 0n;
      metrics.gauge("parabola_indexer_lag", Number(lag), baseLabels);
    }
    const now = params.now ?? Date.now();
    const ageSeconds = Math.max(0, (now - params.cursor.updatedAt) / 1000);
    metrics.gauge(
      "parabola_indexer_cursor_age_seconds",
      ageSeconds,
      baseLabels,
    );
  }

  if (params.summary) {
    if (params.summary.reconciled.length > 0) {
      metrics.counter(
        "parabola_indexer_events_total",
        params.summary.reconciled.length,
        { ...baseLabels, outcome: "matched" },
      );
    }
    if (params.summary.unmatched.length > 0) {
      metrics.counter(
        "parabola_indexer_events_total",
        params.summary.unmatched.length,
        { ...baseLabels, outcome: "unmatched" },
      );
    }
    if (params.summary.ambiguous.length > 0) {
      metrics.counter(
        "parabola_indexer_events_total",
        params.summary.ambiguous.length,
        { ...baseLabels, outcome: "ambiguous" },
      );
    }
  }
}

async function readDefaultHead(stream: IndexerStreamConfig): Promise<bigint> {
  if (stream.getHead) {
    return await stream.getHead();
  }
  if (stream.chain === "arc") {
    const cfg = arcConfig(stream.network);
    const chain =
      stream.network === "mainnet" ? arcMainnetChain : arcTestnetChain;
    const client = createPublicClient({
      chain,
      transport: http(stream.rpcUrl ?? cfg.rpcUrl),
    });
    return await client.getBlockNumber();
  }
  const server = new rpc.Server(
    stream.rpcUrl ?? stellarConfig(stream.network).sorobanRpcUrl,
  );
  const latest = await server.getLatestLedger();
  return BigInt(latest.sequence);
}

/**
 * Inspect cursor lag and freshness for each configured indexer stream and
 * classify overall health as `"ok"` or `"degraded"` with explicit reasons.
 */
export async function getIndexerStatus(
  options: GetIndexerStatusOptions,
): Promise<IndexerHealthStatus> {
  const checkedAt = (options.now ?? Date.now)();
  const defaultArcMaxLag =
    options.thresholds?.maxArcBlockLag ??
    DEFAULT_INDEXER_THRESHOLDS.maxArcBlockLag;
  const defaultStellarMaxLag =
    options.thresholds?.maxStellarLedgerLag ??
    DEFAULT_INDEXER_THRESHOLDS.maxStellarLedgerLag;
  const defaultMaxStaleness =
    options.thresholds?.maxStalenessSeconds ??
    DEFAULT_INDEXER_THRESHOLDS.maxStalenessSeconds;

  const streams = await Promise.all(
    options.streams.map(async (config): Promise<IndexerStreamStatus> => {
      const streamName =
        config.stream ??
        defaultIndexerStreamName(config.chain, config.network, config.kind);
      const maxLag =
        config.maxLag ??
        (config.chain === "arc" ? defaultArcMaxLag : defaultStellarMaxLag);
      const maxStaleness = config.maxStalenessSeconds ?? defaultMaxStaleness;
      const reasons: string[] = [];

      let cursorRecord: IndexerCursor | undefined;
      try {
        cursorRecord = await options.cursorStore.get(streamName);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reasons.push(`Failed to read cursor for ${streamName}: ${message}`);
        return {
          stream: streamName,
          chain: config.chain,
          kind: config.kind,
          network: config.network,
          head: null,
          cursor: null,
          lag: null,
          cursorUpdatedAt: null,
          secondsSinceUpdate: null,
          status: "degraded",
          reasons,
          error: message,
        };
      }

      let head: bigint | null = null;
      let headError: string | undefined;
      try {
        head = await readDefaultHead(config);
      } catch (error) {
        headError = error instanceof Error ? error.message : String(error);
        reasons.push(`Failed to read head for ${streamName}: ${headError}`);
      }

      const cursor = cursorRecord ? cursorRecord.blockNumber : null;
      const cursorUpdatedAt = cursorRecord ? cursorRecord.updatedAt : null;
      const secondsSinceUpdate =
        cursorUpdatedAt !== null
          ? Math.max(0, (checkedAt - cursorUpdatedAt) / 1000)
          : null;
      const lag =
        head !== null && cursor !== null
          ? head > cursor
            ? head - cursor
            : 0n
          : null;

      if (cursor === null) {
        reasons.push(`No cursor recorded for ${streamName}`);
      }
      if (lag !== null && lag > maxLag) {
        reasons.push(
          `${streamName} lag ${lag.toString()} exceeds threshold ${maxLag.toString()}`,
        );
      }
      if (secondsSinceUpdate !== null && secondsSinceUpdate > maxStaleness) {
        reasons.push(
          `${streamName} cursor age ${Math.round(secondsSinceUpdate)}s exceeds threshold ${maxStaleness}s`,
        );
      }

      return {
        stream: streamName,
        chain: config.chain,
        kind: config.kind,
        network: config.network,
        head,
        cursor,
        lag,
        cursorUpdatedAt,
        secondsSinceUpdate,
        status: reasons.length > 0 ? "degraded" : "ok",
        reasons,
        ...(headError !== undefined ? { error: headError } : {}),
      };
    }),
  );

  const reasons = streams.flatMap((stream) => stream.reasons);
  return {
    status: reasons.length > 0 ? "degraded" : "ok",
    reasons,
    streams,
    checkedAt,
  };
}
