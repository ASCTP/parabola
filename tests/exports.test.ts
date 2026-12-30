import { describe, expect, it } from "vitest";
import * as root from "../src/index.js";
import * as api from "../src/api.js";
import * as conformance from "../src/conformance/index.js";
import * as execution from "../src/execution/index.js";
import * as indexer from "../src/indexer/index.js";
import * as observability from "../src/observability.js";
import * as otel from "../src/otel.js";
import * as providers from "../src/providers/index.js";
import * as webhooks from "../src/webhooks/index.js";

describe("package subpath exports", () => {
  it("exposes simulateTransfer from the package root", () => {
    expect(root.simulateTransfer).toBeTypeOf("function");
  });

  it("exposes the default read retry policy from the package root", () => {
    expect(root.DEFAULT_RETRY_POLICY).toEqual({
      maxAttempts: 3,
      baseDelayMs: 500,
      maxDelayMs: 5_000,
      totalTimeoutMs: 30_000,
      attemptTimeoutMs: 10_000,
    });
  });

  it("exposes TransferAbortedError from the package root", () => {
    const error = new root.TransferAbortedError("burned", "0xburn");
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "TransferAbortedError",
      phase: "burned",
      burnTxHash: "0xburn",
    });
  });

  it("exposes the durable execution surface", () => {
    expect(execution.executeTransfer).toBeTypeOf("function");
    expect(execution.reconcileTransfer).toBeTypeOf("function");
    expect(execution.appendTimelineEntry).toBeTypeOf("function");
    expect(execution.compactTimeline).toBeTypeOf("function");
    expect(execution.migrateTransferRecord).toBeTypeOf("function");
    expect(execution.migrateTransferStore).toBeTypeOf("function");
    expect(execution.TRANSFER_RECORD_SCHEMA_VERSION).toBe(3);
    expect(execution.MemoryTransferStore).toBeTypeOf("function");
    expect(execution.FileTransferStore).toBeTypeOf("function");
    expect(execution.RemoteTransferStore).toBeTypeOf("function");
    expect(execution.RemoteStoreError).toBeTypeOf("function");
    expect(execution.queryTransferRecords).toBeTypeOf("function");
    expect(execution.queryTransferStore).toBeTypeOf("function");
    expect(execution.MAX_TRANSFER_PAGE_LIMIT).toBe(200);
    expect(execution.exportTransfers).toBeTypeOf("function");
    expect(execution.SETTLEMENT_EXPORT_SCHEMA_VERSION).toBe("1.0");
    expect(execution.SchemaMigrationRegistry).toBeTypeOf("function");
    expect(execution.UnsupportedSchemaVersionError).toBeTypeOf("function");
    expect(execution.migrateFileStoreDirectory).toBeTypeOf("function");
    expect(execution.CURRENT_SCHEMA_VERSIONS.transfer).toBe(3);
    expect(execution.MemoryAuditLog).toBeTypeOf("function");
    expect(execution.FileAuditLog).toBeTypeOf("function");
    expect(execution.RemoteAuditLog).toBeTypeOf("function");
    expect(execution.computeAuditEntryHash).toBeTypeOf("function");
    expect(execution.verifyAuditChain).toBeTypeOf("function");
    expect(execution.redactAuditDetails).toBeTypeOf("function");
    expect(execution.defaultCliActor).toBeTypeOf("function");
  });

  it("exposes the indexer surface", () => {
    expect(indexer.indexArcBurns).toBeTypeOf("function");
    expect(indexer.indexStellarMints).toBeTypeOf("function");
    expect(indexer.syncArcBurns).toBeTypeOf("function");
    expect(indexer.syncStellarBurns).toBeTypeOf("function");
    expect(indexer.watchArcBurns).toBeTypeOf("function");
    expect(indexer.watchArcMints).toBeTypeOf("function");
    expect(indexer.createArcWebSocketTransport).toBeTypeOf("function");
    expect(indexer.MemoryIndexerCursorStore).toBeTypeOf("function");
    expect(indexer.FileIndexerCursorStore).toBeTypeOf("function");
    expect(indexer.RemoteIndexerCursorStore).toBeTypeOf("function");
    expect(indexer.MemoryEventInboxStore).toBeTypeOf("function");
    expect(indexer.FileEventInboxStore).toBeTypeOf("function");
    expect(indexer.RemoteEventInboxStore).toBeTypeOf("function");
    expect(indexer.attachInboxEvent).toBeTypeOf("function");
    expect(indexer.verifyInboxEventForRecord).toBeTypeOf("function");
    expect(indexer.inboxEventId).toBeTypeOf("function");
    expect(indexer.RemoteStoreError).toBeTypeOf("function");
    expect(indexer.getIndexerStatus).toBeTypeOf("function");
    expect(indexer.recordIndexerSyncMetrics).toBeTypeOf("function");
    expect(indexer.DEFAULT_INDEXER_THRESHOLDS).toBeDefined();
  });

  it("exposes the API and store server surface", () => {
    expect(api.createApiServer).toBeTypeOf("function");
    expect(api.createApiOpenApiDocument).toBeTypeOf("function");
    expect(api.createStoreServer).toBeTypeOf("function");
    expect(api.getIndexerStatus).toBeTypeOf("function");
    expect(api.BearerAuthGuard).toBeTypeOf("function");
    expect(api.compareTokens).toBeTypeOf("function");
    expect(api.generateAuthToken).toBeTypeOf("function");
    expect(api.validateAuthToken).toBeTypeOf("function");
    expect(api.DEFAULT_AUTH_OPTIONS).toBeDefined();
    expect(api.DEFAULT_MIN_TOKEN_LENGTH).toBe(32);
    expect(api.createApiOpenApiDocument).toBeTypeOf("function");
    expect(api.createStoreOpenApiDocument).toBeTypeOf("function");
  });

  it("exposes the observability surface", () => {
    expect(observability.MemoryMetrics).toBeTypeOf("function");
    expect(observability.MemoryLogger).toBeTypeOf("function");
    expect(observability.MemoryErrorReporter).toBeTypeOf("function");
    expect(observability.MemoryTracer).toBeTypeOf("function");
    expect(observability.JsonLogger).toBeTypeOf("function");
    expect(observability.OpenTelemetryMetrics).toBeTypeOf("function");
    expect(observability.createOpenTelemetryMetrics).toBeTypeOf("function");
    expect(observability.PrometheusMetrics).toBeTypeOf("function");
    expect(observability.createPrometheusMetrics).toBeTypeOf("function");
    expect(observability.renderPrometheus).toBeTypeOf("function");
    expect(observability.renderMetricsForScrape).toBeTypeOf("function");
    expect(observability.DEFAULT_PROMETHEUS_HISTOGRAM_BUCKETS).toBeDefined();
    expect(observability.PROMETHEUS_CONTENT_TYPE).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    );
    expect(observability.PARABOLA_METRIC_DEFINITIONS).toBeDefined();
    expect(observability.RECOMMENDED_HISTOGRAM_BOUNDARIES).toBeDefined();
    expect(observability.noopMetrics).toBeDefined();
    expect(observability.noopTracer).toBeDefined();
    expect(observability.formatTraceparent).toBeTypeOf("function");
    expect(observability.parseTraceparent).toBeTypeOf("function");
    expect(observability.injectTraceContext).toBeTypeOf("function");
    expect(observability.extractTraceContext).toBeTypeOf("function");
  });

  it("exposes the otel subpath surface", () => {
    expect(otel.OpenTelemetryTracer).toBeTypeOf("function");
    expect(otel.createOpenTelemetryTracer).toBeTypeOf("function");
    expect(otel.OpenTelemetryMetrics).toBeTypeOf("function");
    expect(otel.createOpenTelemetryMetrics).toBeTypeOf("function");
  });

  it("exposes the conformance surface", () => {
    expect(conformance.runTransferStoreSuite).toBeTypeOf("function");
    expect(conformance.runIndexerCursorStoreSuite).toBeTypeOf("function");
    expect(conformance.runWebhookEndpointStoreSuite).toBeTypeOf("function");
    expect(conformance.runWebhookDeliveryStoreSuite).toBeTypeOf("function");
    expect(conformance.ConformanceError).toBeTypeOf("function");
    expect(conformance.assertChainAdapterConforms).toBeTypeOf("function");
    expect(conformance.assertSettlementDependenciesConform).toBeTypeOf(
      "function",
    );
    expect(conformance.probeChainAdapter).toBeTypeOf("function");
    expect(conformance.probeSolanaDevnet).toBeTypeOf("function");
    expect(conformance.runChainAdapterTestKit).toBeTypeOf("function");
    expect(conformance.createAllowedChainsValidator).toBeTypeOf("function");
    expect(conformance.isEvmAddress).toBeTypeOf("function");
    expect(conformance.isEvmTransactionHash).toBeTypeOf("function");
    expect(conformance.isStellarAddress).toBeTypeOf("function");
    expect(conformance.isStellarTransactionHash).toBeTypeOf("function");
    expect(conformance.isSolanaAddress).toBeTypeOf("function");
    expect(conformance.isSolanaTransactionSignature).toBeTypeOf("function");
    expect(conformance.isNonEmptyString).toBeTypeOf("function");
    expect(conformance.arcAdapterValidators).toBeDefined();
    expect(conformance.stellarAdapterValidators).toBeDefined();
    expect(conformance.solanaAdapterValidators).toBeDefined();
    expect(conformance.assertAuditLogConforms).toBeTypeOf("function");
  });

  it("exposes the provider surface", () => {
    expect(providers.ChainAdapterRegistry).toBeTypeOf("function");
    expect(providers.ProviderRegistryError).toBeTypeOf("function");
    expect(providers.createDefaultSettlementDependencies).toBeTypeOf(
      "function",
    );
    expect(providers.defaultSettlementDependencies).toBeDefined();
  });

  it("exposes the webhook surface", () => {
    expect(webhooks.WebhookDispatcher).toBeTypeOf("function");
    expect(webhooks.HttpWebhookTransport).toBeTypeOf("function");
    expect(webhooks.defaultWebhookTransports).toBeTypeOf("function");
    expect(webhooks.WebhookReplayGuard).toBeTypeOf("function");
    expect(webhooks.WebhookEndpointManager).toBeTypeOf("function");
    expect(webhooks.MemoryWebhookEndpointStore).toBeTypeOf("function");
    expect(webhooks.FileWebhookEndpointStore).toBeTypeOf("function");
    expect(webhooks.MemoryWebhookDeliveryStore).toBeTypeOf("function");
    expect(webhooks.FileWebhookDeliveryStore).toBeTypeOf("function");
    expect(webhooks.signWebhookPayload).toBeTypeOf("function");
    expect(webhooks.verifyWebhookSignature).toBeTypeOf("function");
    expect(webhooks.transferWebhookEvent).toBeTypeOf("function");
    expect(webhooks.inboxWebhookEvent).toBeTypeOf("function");
  });
});
