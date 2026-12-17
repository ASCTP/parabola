import type { SettlementMetrics } from "../observability.js";
import type { ChainId, Network, TransferSpeed } from "../types.js";
import type { TransferStore } from "./contracts.js";

export type TransferSloOutcome =
  | "success"
  | "pending"
  | "recoverable"
  | "failed"
  | "fallback_standard"
  | "recovered";

export const TRANSFER_SLO_OUTCOMES: readonly TransferSloOutcome[] = [
  "success",
  "pending",
  "recoverable",
  "failed",
  "fallback_standard",
  "recovered",
];

export type TransferRouteLabel = "arc->stellar" | "stellar->arc";

export function routeLabelFor(from: ChainId, to: ChainId): TransferRouteLabel {
  return from === "arc" && to === "stellar" ? "arc->stellar" : "stellar->arc";
}

export function recordTransferOutcomeMetrics(
  metrics: SettlementMetrics | undefined,
  params: {
    outcome: TransferSloOutcome;
    from: ChainId;
    to: ChainId;
    network: Network;
    speed: TransferSpeed;
    durationMs: number;
  },
): void {
  if (!metrics) {
    return;
  }
  const labels = {
    outcome: params.outcome,
    route: routeLabelFor(params.from, params.to),
    network: params.network,
    speed: params.speed,
  };
  metrics.counter("parabola_transfers_total", 1, labels);
  metrics.histogram(
    "parabola_transfer_duration_seconds",
    Math.max(0, params.durationMs) / 1_000,
    labels,
  );
}

export function recordAttestationWaitMetrics(
  metrics: SettlementMetrics | undefined,
  params: {
    from: ChainId;
    to: ChainId;
    network: Network;
    speed: TransferSpeed;
    waitMs: number;
  },
): void {
  if (!metrics) {
    return;
  }
  metrics.histogram(
    "parabola_attestation_wait_seconds",
    Math.max(0, params.waitMs) / 1_000,
    {
      route: routeLabelFor(params.from, params.to),
      network: params.network,
      speed: params.speed,
    },
  );
}

export async function recordTransferPhaseAges(
  store: TransferStore,
  metrics: SettlementMetrics | undefined,
  now: number = Date.now(),
): Promise<void> {
  if (!metrics) {
    return;
  }
  const records = await store.list();
  const maxAgeByKey = new Map<
    string,
    {
      phase: string;
      route: TransferRouteLabel;
      network: Network;
      ageSec: number;
    }
  >();

  for (const record of records) {
    if (record.phase === "minted" || record.phase === "failed") {
      continue;
    }
    const route = routeLabelFor(record.from, record.to);
    const key = `${record.phase}|${route}|${record.network}`;
    const ageSec = Math.max(0, now - record.updatedAt) / 1_000;
    const existing = maxAgeByKey.get(key);
    if (!existing || ageSec > existing.ageSec) {
      maxAgeByKey.set(key, {
        phase: record.phase,
        route,
        network: record.network,
        ageSec,
      });
    }
  }

  for (const entry of maxAgeByKey.values()) {
    metrics.gauge("parabola_transfer_phase_age_seconds", entry.ageSec, {
      phase: entry.phase,
      route: entry.route,
      network: entry.network,
    });
  }
}
