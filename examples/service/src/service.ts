import type { Network } from "@asctp/parabola";
import type { TransferStore } from "@asctp/parabola/execution";
import type { IndexerCursorStore } from "@asctp/parabola/indexer";
import {
  JsonLogger,
  type SettlementLogger,
} from "@asctp/parabola/observability";
import {
  createIndexerWorker,
  createSettlementRuntime,
  type IndexerWorker,
  type SettlementRuntime,
} from "@asctp/parabola/runtime";
import {
  WebhookDispatcher,
  WebhookEndpointManager,
  type WebhookDeliveryStore,
  type WebhookEndpointStore,
  type WebhookFetch,
} from "@asctp/parabola/webhooks";
import {
  createServiceApi,
  type ServiceAddress,
  type ServiceApi,
} from "./api.js";
import { JwtVerifier, type JwtVerifierOptions } from "./auth.js";
import { PrometheusMetrics } from "./metrics.js";
import type { SecretProvider } from "./secrets.js";
import { SecretBackedSigners } from "./signers.js";

export interface ServiceWorkerOptions {
  intervalMs?: number;
  arc?: {
    startBlock?: bigint;
    confirmations?: number;
    reorgWindow?: bigint;
    rpcUrl?: string;
    burns?: boolean;
    mints?: boolean;
  };
  stellar?: {
    startLedger?: number;
    rpcUrl?: string;
    burns?: boolean;
    mints?: boolean;
  };
}

export interface ServiceWebhookOptions {
  http?: WebhookFetch;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface ServiceOptions {
  store: TransferStore;
  cursorStore: IndexerCursorStore;
  endpointStore: WebhookEndpointStore;
  deliveryStore: WebhookDeliveryStore;
  secrets: SecretProvider;
  network: Network;
  jwt: JwtVerifier | JwtVerifierOptions;
  metrics?: PrometheusMetrics;
  runtime?: SettlementRuntime;
  worker?: ServiceWorkerOptions;
  webhook?: ServiceWebhookOptions;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  logger?: SettlementLogger;
}

export interface Service {
  readonly store: TransferStore;
  readonly cursorStore: IndexerCursorStore;
  readonly endpointStore: WebhookEndpointStore;
  readonly deliveryStore: WebhookDeliveryStore;
  readonly metrics: PrometheusMetrics;
  readonly runtime: SettlementRuntime;
  readonly worker: IndexerWorker;
  readonly dispatcher: WebhookDispatcher;
  readonly endpoints: WebhookEndpointManager;
  readonly api: ServiceApi;
  start(options?: { startWorker?: boolean }): Promise<ServiceAddress>;
  stop(): Promise<void>;
}

export function createService(options: ServiceOptions): Service {
  const metrics = options.metrics ?? new PrometheusMetrics();
  const logger = options.logger ?? new JsonLogger();
  const runtime = options.runtime ?? createSettlementRuntime(options.store);
  const signers = new SecretBackedSigners(options.secrets, options.network);
  const jwt =
    options.jwt instanceof JwtVerifier
      ? options.jwt
      : new JwtVerifier(options.jwt);

  const dispatcher = new WebhookDispatcher({
    endpointStore: options.endpointStore,
    store: options.deliveryStore,
    metrics,
    logger,
    ...options.webhook,
  });
  const endpoints = new WebhookEndpointManager(options.endpointStore);

  const worker = createIndexerWorker({
    runtime,
    cursorStore: options.cursorStore,
    arc: {
      network: options.network,
      startBlock: options.worker?.arc?.startBlock ?? 1n,
      confirmations: options.worker?.arc?.confirmations ?? 0,
      reorgWindow: options.worker?.arc?.reorgWindow,
      rpcUrl: options.worker?.arc?.rpcUrl,
      burns: options.worker?.arc?.burns,
      mints: options.worker?.arc?.mints,
    },
    stellar: {
      network: options.network,
      startLedger: options.worker?.stellar?.startLedger ?? 1,
      rpcUrl: options.worker?.stellar?.rpcUrl,
      burns: options.worker?.stellar?.burns,
      mints: options.worker?.stellar?.mints,
    },
    intervalMs: options.worker?.intervalMs ?? 15_000,
    metrics,
    onError(error, task) {
      logger.log({
        level: "error",
        event: "indexer.task.failed",
        timestamp: Date.now(),
        fields: {
          task,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    },
  });

  const api = createServiceApi({
    store: options.store,
    runtime,
    signers,
    dispatcher,
    endpoints,
    metrics,
    jwt,
    network: options.network,
    host: options.host,
    port: options.port,
    maxBodyBytes: options.maxBodyBytes,
    logger,
  });

  let workerRun: Promise<void> | undefined;

  return {
    store: options.store,
    cursorStore: options.cursorStore,
    endpointStore: options.endpointStore,
    deliveryStore: options.deliveryStore,
    metrics,
    runtime,
    worker,
    dispatcher,
    endpoints,
    api,
    async start(startOptions = {}) {
      const address = await api.listen();
      if (startOptions.startWorker !== false) {
        workerRun = worker.start().catch((error: unknown) => {
          logger.log({
            level: "error",
            event: "indexer.worker.failed",
            timestamp: Date.now(),
            fields: {
              error: error instanceof Error ? error.message : String(error),
            },
          });
        });
      }
      return address;
    },
    async stop() {
      worker.stop();
      await api.close();
      if (workerRun) {
        await workerRun.catch(() => undefined);
      }
    },
  };
}
