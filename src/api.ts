import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { ApiKeyNotFoundError, type ApiKeyStore } from "./api-keys.js";
import {
  apiRouteGroup,
  handleApiKeysRequest,
  hasApiScope,
  requiredApiScope,
  sendInsufficientScope,
} from "./api-keys-http.js";
import { CONSOLE_CSP_HEADER, renderOperatorConsoleHtml } from "./console.js";
import {
  reportUnexpectedError,
  type ErrorReporter,
} from "./error-reporting.js";
import type { TransferStore } from "./execution/contracts.js";
import {
  findStuckTransfers,
  unquarantineTransfer,
  type StuckThresholds,
} from "./execution/stuck.js";
import { parseTransferRequest, queryTransferStore } from "./execution/query.js";
import {
  buildSettlementReport,
  formatSettlementReportCsv,
  settlementReportPeriod,
} from "./execution/report.js";
import {
  InvalidIdempotencyKeyError,
  InvalidTransferMetadataError,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "./execution/errors.js";
import {
  applyServerHardening,
  assertDecodablePath,
  enforceRequestGuards,
  type HttpServerLimits,
  normalizeRequestPath,
  resolveHttpLimits,
} from "./http-hardening.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  HttpRequestError,
  optionalString,
  readJson,
  requiredString,
  requireObject,
  sendJson,
} from "./http-json.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import {
  InboxEventMismatchError,
  InboxEventNotFoundError,
  IndexerCursorError,
  InvalidInboxEventError,
  InvalidIndexerRangeError,
  InvalidLedgerRangeError,
} from "./indexer/errors.js";
export {
  API_ROUTES,
  buildApiOpenApiDocument,
  generateClientExample,
  generateCurlExample,
  renderApiExplorerHtml,
  type OpenApiDocument,
  type OpenApiRouteSpec,
} from "./api-explorer.js";
export {
  DEFAULT_HTTP_LIMITS,
  type HttpServerLimits,
  normalizeRequestPath,
  resolveHttpLimits,
} from "./http-hardening.js";
import {
  attachInboxEvent,
  serializeInboxEvent,
  type EventInboxStore,
} from "./indexer/inbox.js";
import {
  getIndexerStatus,
  type IndexerLagThresholds,
  type IndexerStreamConfig,
} from "./indexer/status.js";
import {
  PROMETHEUS_CONTENT_TYPE,
  renderMetricsForScrape,
  type SettlementLogger,
  type SettlementMetrics,
} from "./observability.js";
import {
  checkEventLoopLiveness,
  createReadinessProbeRunner,
  createStoreReadinessCheck,
  type ReadinessCheck,
  type ReadinessProbeRunner,
} from "./probes.js";
import { RateLimiter, type RateLimitOptions } from "./rate-limit.js";
import {
  type AuthOptions,
  BearerAuthGuard,
  clientAddressFor,
  sendAuthFailure,
} from "./auth.js";
import {
  API_ROUTE_TABLE,
  API_ROUTES,
  type ApiOperationId,
  arcIndexRequestSchema,
  arcSyncRequestSchema,
  createApiOpenApiDocument,
  createStoreOpenApiDocument,
  decodeRouteParams,
  matchRouteTable,
  metricRouteFor,
  type OpenApiDocument,
  type OpenApiDocumentOptions,
  reconcileRequestSchema,
  type RouteSignature,
  STORE_ROUTES,
  stellarIndexRequestSchema,
  stellarSyncRequestSchema,
} from "./openapi.js";
import { createSettlementRuntime, type SettlementRuntime } from "./runtime.js";
import { migrateWebhookDelivery } from "./webhooks/attempt-history.js";
import { WebhookDispatcher } from "./webhooks/dispatcher.js";
import { WebhookEndpointManager } from "./webhooks/endpoint-manager.js";
import {
  WebhookDeliveryNotFoundError,
  WebhookConfigurationError,
  WebhookDeliveryStateError,
  WebhookEndpointConflictError,
  WebhookEndpointNotFoundError,
} from "./webhooks/errors.js";
import type {
  TransferWebhookEvent,
  WebhookEndpoint,
  WebhookEndpointStore,
  WebhookFetch,
} from "./webhooks/contracts.js";
import { generateWebhookSecret } from "./webhooks/secrets.js";
import {
  maskWebhookEndpoint,
  sendWebhookTestEvent,
} from "./webhooks/test-event.js";
import {
  TransferEventHub,
  type ApiEventsOptions,
  type TransferEventRoute,
} from "./sse.js";
import type {
  ChainId,
  Network,
  SimulateTransferParams,
  TransferSpeed,
} from "./types.js";
import type {
  InboxWebhookEvent,
  WebhookDeliveryStore,
} from "./webhooks/contracts.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;

export type ApiRuntime = Pick<
  SettlementRuntime,
  | "reconcile"
  | "indexArcBurns"
  | "indexArcMints"
  | "indexStellarBurns"
  | "indexStellarMints"
  | "syncArcBurns"
  | "syncArcMints"
  | "syncStellarBurns"
  | "syncStellarMints"
> &
  Partial<Pick<SettlementRuntime, "simulateTransfer">>;

export interface AuditEntry {
  timestamp: number;
  action: string;
  resource: string;
  resourceId?: string;
  actor?: string;
  method: string;
  route: string;
  details?: Record<string, unknown>;
}

export interface ApiRequestEvent {
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

export interface ApiServerOptions {
  store: TransferStore;
  cursorStore: IndexerCursorStore;
  inboxStore?: EventInboxStore;
  onInboxEvent?: (event: InboxWebhookEvent) => void | Promise<void>;
  webhookDeliveryStore?: WebhookDeliveryStore;
  /** Stores the endpoints managed through `/webhooks/endpoints`. */
  webhookEndpointStore?: WebhookEndpointStore;
  /** HTTP client used by endpoint test deliveries. Defaults to the global fetch. */
  webhookHttp?: WebhookFetch;
  /** Accepts credentials and private or loopback hosts in endpoint URLs. For tests and local development only. */
  allowUnsafeWebhookUrls?: boolean;
  /** Receives an entry for each endpoint management action. */
  onAudit?: (entry: AuditEntry) => void | Promise<void>;
  runtime?: ApiRuntime;
  host?: string;
  port?: number;
  token?: string;
  /** Additional bearer tokens accepted alongside `token`. Each must meet the minimum token length. */
  tokens?: readonly string[];
  /**
   * Accepts managed API keys alongside the static tokens, enforces each key's scopes,
   * counts its usage, and serves `/keys` for management with the operate scope.
   */
  apiKeys?: ApiKeyStore;
  /** Enable the read-only operator console at `/console`. Default: false. */
  console?: boolean;
  auth?: AuthOptions;
  maxBodyBytes?: number;
  rateLimit?: RateLimitOptions;
  /** Request, header, timeout and connection limits applied before routing. */
  limits?: HttpServerLimits;
  /** Options for the `GET /events` transfer change stream. */
  events?: ApiEventsOptions;
  metrics?: SettlementMetrics;
  /** Per-phase thresholds used by `GET /transfers/stuck`. Defaults to `DEFAULT_STUCK_THRESHOLDS`. */
  stuckThresholds?: StuckThresholds;
  /** Receives `transfer.stuck` and `transfer.quarantined` events raised while listing stuck transfers. */
  onEvent?: (event: TransferWebhookEvent) => void | Promise<void>;
  /** Optional indexer streams checked on `GET /health` for lag/freshness degradation. */
  indexerStreams?: readonly IndexerStreamConfig[];
  /** Lag and freshness thresholds used when evaluating `indexerStreams` on `GET /health`. */
  indexerThresholds?: IndexerLagThresholds;
  /** When true, `GET /metrics` bypasses bearer token authentication for scrapers. Defaults to false. */
  metricsPublic?: boolean;
  logger?: SettlementLogger;
  errorReporter?: ErrorReporter;
  onRequest?: (event: ApiRequestEvent) => void;
  /** Additional readiness checks run by `GET /readyz` alongside the default store check. */
  readinessChecks?: readonly ReadinessCheck[];
  /** Cache TTL in milliseconds for `GET /readyz` results. Default 2000. */
  readinessCacheTtlMs?: number;
  /** Default per-check timeout in milliseconds for `GET /readyz`. Default 2000. */
  readinessTimeoutMs?: number;
}

export interface ApiAddress {
  host: string;
  port: number;
  url: string;
}

export interface ApiServer {
  readonly server: Server;
  listen(): Promise<ApiAddress>;
  close(): Promise<void>;
}

interface ApiHandlerContext {
  request: IncomingMessage;
  response: ServerResponse;
  options: ApiServerOptions;
  runtime: ApiRuntime;
  readiness: ReadinessProbeRunner;
  authGuard: BearerAuthGuard | undefined;
  params: Record<string, string>;
  maxBodyBytes: number;
  url: URL;
  tokenBucket?: string;
  eventHub?: TransferEventHub;
  openApiDocument?: OpenApiDocument;
  rateLimiter?: RateLimiter;
}

async function authorizeRequest(
  context: Pick<
    ApiHandlerContext,
    "request" | "response" | "authGuard" | "options" | "url"
  >,
): Promise<string | undefined> {
  if (context.authGuard === undefined) {
    return "anonymous";
  }
  const auth = await context.authGuard.verify(
    clientAddressFor(context.request),
    context.request.headers.authorization,
  );
  if (!auth.ok) {
    sendAuthFailure(context.response, auth);
    return undefined;
  }
  if (!auth.apiKey) {
    return `token:${auth.tokenIndex}`;
  }
  const bucket = `key:${auth.apiKey.id}`;
  const apiKeys = context.options.apiKeys;
  if (apiKeys) {
    const path = context.url.pathname;
    const scope = requiredApiScope(context.request.method, path);
    if (!hasApiScope(auth.apiKey, scope)) {
      sendInsufficientScope(context.response, scope);
      return undefined;
    }
    const group = apiRouteGroup(path);
    context.options.metrics?.counter("parabola_api_key_requests_total", 1, {
      key_id: auth.apiKey.id,
      route_group: group,
    });
    // Metering must never fail the request it is counting.
    await apiKeys
      .recordUsage(auth.apiKey.id, group, Date.now())
      .catch(() => undefined);
  }
  return bucket;
}

/**
 * Charges the caller's rate limit only after authorizeRequest accepts the request.
 * Returns undefined once a response has been sent.
 */
async function authorizeAndLimit(
  context: Pick<
    ApiHandlerContext,
    "request" | "response" | "authGuard" | "options" | "url" | "rateLimiter"
  >,
): Promise<string | undefined> {
  const bucket = await authorizeRequest(context);
  if (bucket === undefined) {
    return undefined;
  }
  const allowed =
    context.rateLimiter?.checkRequest(
      context.request,
      context.response,
      context.options.metrics,
    ) ?? true;
  return allowed ? bucket : undefined;
}

function requireInboxStore(options: ApiServerOptions): EventInboxStore {
  if (!options.inboxStore) {
    throw new HttpRequestError(501, "Event inbox store is not configured");
  }
  return options.inboxStore;
}

type ApiRouteHandler = (context: ApiHandlerContext) => Promise<void>;

function statusFor(error: unknown): number {
  if (error instanceof HttpRequestError) {
    return error.status;
  }
  if (
    error instanceof TransferNotFoundError ||
    error instanceof WebhookDeliveryNotFoundError ||
    error instanceof WebhookEndpointNotFoundError ||
    error instanceof InboxEventNotFoundError ||
    error instanceof ApiKeyNotFoundError
  ) {
    return 404;
  }
  if (
    error instanceof TransferConflictError ||
    error instanceof TransferLeaseLostError ||
    error instanceof IndexerCursorError ||
    error instanceof WebhookEndpointConflictError ||
    error instanceof WebhookDeliveryStateError
  ) {
    return 409;
  }
  if (
    error instanceof TransferEvidenceError ||
    error instanceof InvalidIdempotencyKeyError ||
    error instanceof InvalidTransferMetadataError ||
    error instanceof InvalidIndexerRangeError ||
    error instanceof InvalidLedgerRangeError ||
    error instanceof InvalidInboxEventError ||
    error instanceof InboxEventMismatchError ||
    error instanceof WebhookConfigurationError ||
    error instanceof RangeError
  ) {
    return 400;
  }
  return 500;
}

function messageFor(error: unknown): string {
  if (statusFor(error) === 500) {
    return "Internal server error";
  }
  return error instanceof Error ? error.message : String(error);
}

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "Method not allowed" });
}

function requiredQueryString(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (value === null || value.trim() === "") {
    throw new HttpRequestError(400, `${name} is required`);
  }
  return value;
}

function optionalQueryString(
  params: URLSearchParams,
  name: string,
): string | undefined {
  const value = params.get(name);
  if (value === null || value.trim() === "") {
    return undefined;
  }
  return value;
}

function parseSimulateQuery(params: URLSearchParams): SimulateTransferParams {
  const from = requiredQueryString(params, "from") as ChainId;
  const to = requiredQueryString(params, "to") as ChainId;
  const amount = requiredQueryString(params, "amount");
  const recipient = requiredQueryString(params, "recipient");

  const speedRaw = optionalQueryString(params, "speed") ?? "standard";
  if (speedRaw !== "standard" && speedRaw !== "fast") {
    throw new HttpRequestError(400, "speed must be standard or fast");
  }
  const speed: TransferSpeed = speedRaw;

  const networkRaw = optionalQueryString(params, "network") ?? "mainnet";
  if (networkRaw !== "mainnet" && networkRaw !== "testnet") {
    throw new HttpRequestError(400, "network must be mainnet or testnet");
  }
  const network: Network = networkRaw;

  const maxWaitRaw = optionalQueryString(params, "maxWait");
  let maxWait: number | undefined;
  if (maxWaitRaw !== undefined) {
    if (!/^\d+$/.test(maxWaitRaw)) {
      throw new HttpRequestError(400, "maxWait must be a non-negative integer");
    }
    const parsed = Number(maxWaitRaw);
    if (!Number.isSafeInteger(parsed)) {
      throw new HttpRequestError(400, "maxWait must be a non-negative integer");
    }
    maxWait = parsed;
  }

  const maxFee = optionalQueryString(params, "maxFee");
  const sourceAddress = optionalQueryString(params, "sourceAddress");

  const options =
    maxFee !== undefined || maxWait !== undefined
      ? { maxFee, maxWait }
      : undefined;

  return {
    from,
    to,
    amount,
    recipient,
    speed,
    network,
    sourceAddress,
    options,
  };
}
function requestPath(request: IncomingMessage): string {
  try {
    return new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`,
    ).pathname;
  } catch {
    return "/";
  }
}

function resolveAllowedTokens(options: ApiServerOptions): string[] {
  const unique = new Set<string>();
  if (options.token !== undefined) {
    unique.add(options.token);
  }
  for (const entry of options.tokens ?? []) {
    unique.add(entry);
  }
  return [...unique];
}

export const API_HANDLERS: Readonly<Record<ApiOperationId, ApiRouteHandler>> = {
  async getApiHealth({ response, options }) {
    if (options.indexerStreams && options.indexerStreams.length > 0) {
      const indexer = await getIndexerStatus({
        cursorStore: options.cursorStore,
        streams: options.indexerStreams,
        thresholds: options.indexerThresholds,
      });
      sendJson(response, 200, {
        status: indexer.status,
        ...(indexer.reasons.length > 0 ? { reasons: indexer.reasons } : {}),
        indexer,
      });
      return;
    }
    sendJson(response, 200, { status: "ok" });
  },
  async getApiOpenApiDocument({ response, openApiDocument }) {
    sendJson(response, 200, openApiDocument ?? createApiOpenApiDocument());
  },
  async streamTransferEvents({
    request,
    response,
    url,
    tokenBucket,
    eventHub,
  }) {
    if (!eventHub || !url) {
      sendJson(response, 501, { error: "Event streaming is not configured" });
      return;
    }
    eventHub.connect(request, response, url, tokenBucket ?? "anonymous");
  },
  async listTransfers({ request, response, options }) {
    const url = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`,
    );
    const parsed = parseTransferRequest(url.searchParams);
    if (parsed.hasQuery) {
      const page = await queryTransferStore(
        options.store,
        parsed.filter,
        parsed.page,
      );
      sendJson(response, 200, page);
      return;
    }
    sendJson(response, 200, {
      transfers: await options.store.list(parsed.list),
    });
  },
  async getSettlementReport({ response, options, url }) {
    const params = url.searchParams;
    const format = params.get("format") ?? "json";
    let period: ReturnType<typeof settlementReportPeriod>;
    try {
      if (format !== "json" && format !== "csv") {
        throw new RangeError("format must be json or csv");
      }
      period = settlementReportPeriod(
        params.get("from") ?? "",
        params.get("to") ?? "",
        params.get("tz") ?? "UTC",
      );
    } catch (error) {
      if (error instanceof RangeError) {
        sendJson(response, 400, { error: error.message });
        return;
      }
      throw error;
    }
    const report = await buildSettlementReport(options.store, period);
    if (format === "csv") {
      response.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
      response.end(formatSettlementReportCsv(report));
      return;
    }
    sendJson(response, 200, report);
  },
  async getTransfer({ response, options, params }) {
    const idempotencyKey = params.idempotencyKey as string;
    const record = await options.store.get(idempotencyKey);
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    sendJson(response, 200, {
      transfer: record,
      timeline: record.timeline ?? [],
      ...(record.timelineTruncated
        ? {
            timelineTruncated: true,
            timelineOmittedCount: record.timelineOmittedCount,
            timelineTruncationNote: record.timelineTruncationNote,
          }
        : {}),
    });
  },
  async reconcileTransfer({
    request,
    response,
    runtime,
    params,
    maxBodyBytes,
  }) {
    const idempotencyKey = params.idempotencyKey as string;
    const evidence = reconcileRequestSchema.parse(
      await readJson(request, maxBodyBytes),
    );
    const outcome = await runtime.reconcile({ idempotencyKey, evidence });
    sendJson(response, 200, outcome);
  },
  async indexArcRange({
    request,
    response,
    options,
    runtime,
    params,
    maxBodyBytes,
  }) {
    const kind = params.kind as "burns" | "mints";
    const indexOptions = {
      ...arcIndexRequestSchema.parse(await readJson(request, maxBodyBytes)),
      inboxStore: options.inboxStore,
      onInboxEvent: options.onInboxEvent,
    };
    const summary =
      kind === "burns"
        ? await runtime.indexArcBurns(indexOptions)
        : await runtime.indexArcMints(indexOptions);
    sendJson(response, 200, { summary });
  },
  async indexStellarRange({
    request,
    response,
    options,
    runtime,
    params,
    maxBodyBytes,
  }) {
    const kind = params.kind as "burns" | "mints";
    const indexOptions = {
      ...stellarIndexRequestSchema.parse(await readJson(request, maxBodyBytes)),
      inboxStore: options.inboxStore,
      onInboxEvent: options.onInboxEvent,
    };
    const summary =
      kind === "burns"
        ? await runtime.indexStellarBurns(indexOptions)
        : await runtime.indexStellarMints(indexOptions);
    sendJson(response, 200, { summary });
  },
  async syncArcCursor({
    request,
    response,
    options,
    runtime,
    params,
    maxBodyBytes,
  }) {
    const kind = params.kind as "burns" | "mints";
    const syncOptions = {
      ...arcSyncRequestSchema.parse(await readJson(request, maxBodyBytes)),
      cursorStore: options.cursorStore,
      inboxStore: options.inboxStore,
      onInboxEvent: options.onInboxEvent,
    };
    const result =
      kind === "burns"
        ? await runtime.syncArcBurns(syncOptions)
        : await runtime.syncArcMints(syncOptions);
    sendJson(response, 200, { result });
  },
  async syncStellarCursor({
    request,
    response,
    options,
    runtime,
    params,
    maxBodyBytes,
  }) {
    const kind = params.kind as "burns" | "mints";
    const syncOptions = {
      ...stellarSyncRequestSchema.parse(await readJson(request, maxBodyBytes)),
      cursorStore: options.cursorStore,
      inboxStore: options.inboxStore,
      onInboxEvent: options.onInboxEvent,
    };
    const result =
      kind === "burns"
        ? await runtime.syncStellarBurns(syncOptions)
        : await runtime.syncStellarMints(syncOptions);
    sendJson(response, 200, { result });
  },
  async getApiLiveness({ response }) {
    await checkEventLoopLiveness();
    sendJson(response, 200, { status: "ok" });
  },
  async getApiReadiness({ response, readiness }) {
    const report = await readiness.run();
    sendJson(response, report.status === "ok" ? 200 : 503, report);
  },
  async getApiMetrics({
    request,
    response,
    options,
    authGuard,
    url,
    rateLimiter,
  }) {
    if (options.metricsPublic !== true) {
      const bucket = await authorizeAndLimit({
        request,
        response,
        authGuard,
        options,
        url,
        rateLimiter,
      });
      if (bucket === undefined) {
        return;
      }
    }
    const body = renderMetricsForScrape(options.metrics);
    if (body === undefined) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    response.writeHead(200, { "content-type": PROMETHEUS_CONTENT_TYPE });
    response.end(body);
  },
  async getApiOperatorConsole({ response, options }) {
    if (!options.console) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    const html = renderOperatorConsoleHtml();
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
      "content-security-policy": CONSOLE_CSP_HEADER,
      "x-content-type-options": "nosniff",
    });
    response.end(html);
  },
  async simulateTransfer({ response, options, runtime, url }) {
    const simulateParams = parseSimulateQuery(url.searchParams);
    const simulate =
      runtime.simulateTransfer ??
      createSettlementRuntime(options.store).simulateTransfer;
    const report = await simulate(simulateParams);
    sendJson(response, 200, report);
  },
  async listInboxEvents({ response, options }) {
    const inboxStore = requireInboxStore(options);
    const events = await inboxStore.list();
    sendJson(response, 200, {
      events: events.map((entry) => serializeInboxEvent(entry)),
    });
  },
  async getInboxEvent({ response, options, params }) {
    const inboxStore = requireInboxStore(options);
    const eventId = params.eventId as string;
    const entry = await inboxStore.get(eventId);
    if (!entry) {
      throw new InboxEventNotFoundError(eventId);
    }
    sendJson(response, 200, { event: serializeInboxEvent(entry) });
  },
  async attachInboxEventToTransfer({
    request,
    response,
    options,
    authGuard,
    params,
    maxBodyBytes,
  }) {
    const inboxStore = requireInboxStore(options);
    if (authGuard === undefined) {
      sendJson(response, 403, {
        error: "Inbox attach requires bearer token authentication",
      });
      return;
    }
    const body = requireObject(await readJson(request, maxBodyBytes));
    const idempotencyKey = requiredString(body, "idempotencyKey");
    const attached = await attachInboxEvent({
      store: options.store,
      inboxStore,
      eventId: params.eventId as string,
      idempotencyKey,
    });
    sendJson(response, 200, {
      event: serializeInboxEvent(attached.event),
      outcome: attached.outcome,
    });
  },
};

function requireWebhookManager(
  options: ApiServerOptions,
): WebhookEndpointManager {
  if (!options.webhookEndpointStore) {
    throw new HttpRequestError(501, "Webhook endpoint store is not configured");
  }
  return new WebhookEndpointManager(options.webhookEndpointStore);
}

function requireWebhookDispatcher(
  options: ApiServerOptions,
): WebhookDispatcher {
  if (!options.webhookDeliveryStore) {
    throw new HttpRequestError(501, "Webhook delivery store is not configured");
  }
  return new WebhookDispatcher({
    store: options.webhookDeliveryStore,
    ...(options.webhookEndpointStore
      ? { endpointStore: options.webhookEndpointStore }
      : { endpoints: [] }),
  });
}

function optionalBoolean(
  body: Record<string, unknown>,
  name: string,
): boolean | undefined {
  const value = body[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new HttpRequestError(400, `${name} must be a boolean`);
  }
  return value;
}

function optionalEvents(
  body: Record<string, unknown>,
): readonly string[] | undefined {
  const value = body.events;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    throw new HttpRequestError(400, "events must be an array of strings");
  }
  return value as string[];
}

async function readOptionalJsonObject(
  request: IncomingMessage,
  maxBodyBytes: number,
): Promise<Record<string, unknown>> {
  const contentLength = request.headers["content-length"];
  const hasBody =
    contentLength !== undefined
      ? Number(contentLength) > 0
      : request.headers["transfer-encoding"] !== undefined;
  if (!hasBody) {
    return {};
  }
  return requireObject(await readJson(request, maxBodyBytes));
}

function emitAudit(
  options: ApiServerOptions,
  actor: string,
  request: IncomingMessage,
  route: string,
  action: string,
  resource: string,
  resourceId: string,
  details?: Record<string, unknown>,
): void {
  if (!options.onAudit) {
    return;
  }
  const entry: AuditEntry = {
    timestamp: Date.now(),
    action,
    resource,
    resourceId,
    actor,
    method: request.method ?? "GET",
    route,
    ...(details !== undefined ? { details } : {}),
  };
  Promise.resolve(options.onAudit(entry)).catch(() => undefined);
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: ApiServerOptions,
  runtime: ApiRuntime,
  readiness: ReadinessProbeRunner,
  authGuard: BearerAuthGuard | undefined,
  eventHub: TransferEventHub,
  openApiDocument: OpenApiDocument,
  rateLimiter: RateLimiter | undefined,
  limits: Required<HttpServerLimits>,
): Promise<void> {
  if (!enforceRequestGuards(request, response, limits)) {
    return;
  }
  const rawPath = normalizeRequestPath(request.url);
  const url = new URL(
    request.url ?? "/",
    `http://${request.headers.host ?? "localhost"}`,
  );
  const method = request.method ?? "GET";
  const matched = matchRouteTable(API_ROUTE_TABLE, url.pathname, method);
  const base = {
    request,
    response,
    options,
    runtime,
    readiness,
    authGuard,
    url,
    eventHub,
    openApiDocument,
    rateLimiter,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
  };

  if (url.pathname === "/transfers/stuck") {
    if ((await authorizeAndLimit(base)) === undefined) {
      return;
    }
    if (method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const stuck = await findStuckTransfers(options.store, Date.now(), {
      thresholds: options.stuckThresholds,
      metrics: options.metrics,
      onEvent: options.onEvent,
    });
    sendJson(response, 200, { stuck });
    return;
  }

  const unquarantineMatch = /^\/transfers\/([^/]+)\/unquarantine$/.exec(
    url.pathname,
  );
  if (unquarantineMatch) {
    if ((await authorizeAndLimit(base)) === undefined) {
      return;
    }
    assertDecodablePath(rawPath);
    if (method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const idempotencyKey = decodeURIComponent(unquarantineMatch[1] as string);
    const outcome = await unquarantineTransfer(options.store, idempotencyKey);
    sendJson(response, 200, outcome);
    return;
  }

  if (matched.status === "matched") {
    const tokenBucket = matched.route.authenticated
      ? await authorizeAndLimit(base)
      : "anonymous";
    if (tokenBucket === undefined) {
      return;
    }
    assertDecodablePath(rawPath);
    await API_HANDLERS[matched.route.operation.operationId]({
      ...base,
      params: decodeRouteParams(matched.params),
      tokenBucket,
    });
    return;
  }
  if (matched.status === "method_not_allowed") {
    if (
      matched.authenticated &&
      (await authorizeAndLimit(base)) === undefined
    ) {
      return;
    }
    assertDecodablePath(rawPath);
    methodNotAllowed(response);
    return;
  }
  const principal = await authorizeAndLimit(base);
  if (principal === undefined) {
    return;
  }
  assertDecodablePath(rawPath);

  const path = url.pathname;
  if (
    options.apiKeys &&
    authGuard !== undefined &&
    (path === "/keys" || path.startsWith("/keys/")) &&
    (await handleApiKeysRequest(
      request,
      response,
      path,
      options.apiKeys,
      base.maxBodyBytes,
    ))
  ) {
    return;
  }

  if (path === "/webhooks/deliveries" && options.webhookDeliveryStore) {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const statusFilter = url.searchParams.get("status");
    const deliveries =
      statusFilter === "failed"
        ? await options.webhookDeliveryStore.listFailed()
        : (await options.webhookDeliveryStore.list()).filter((delivery) =>
            statusFilter ? delivery.status === statusFilter : true,
          );
    sendJson(response, 200, {
      deliveries: deliveries.map(migrateWebhookDelivery),
    });
    return;
  }

  const webhookDeliveryMatch = /^\/webhooks\/deliveries\/([^/]+)$/.exec(path);
  if (webhookDeliveryMatch && options.webhookDeliveryStore) {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const deliveryId = decodeURIComponent(webhookDeliveryMatch[1] as string);
    const delivery = await options.webhookDeliveryStore.get(deliveryId);
    if (!delivery) {
      throw new WebhookDeliveryNotFoundError(deliveryId);
    }
    sendJson(response, 200, { delivery: migrateWebhookDelivery(delivery) });
    return;
  }

  if (path === "/webhooks/endpoints") {
    if (request.method === "GET") {
      const manager = requireWebhookManager(options);
      const endpoints = (await manager.list()).map(maskWebhookEndpoint);
      sendJson(response, 200, { endpoints });
      return;
    }
    if (request.method === "POST") {
      const manager = requireWebhookManager(options);
      const body = requireObject(
        await readJson(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
      );
      const endpoint: WebhookEndpoint = {
        id: requiredString(body, "id"),
        url: requiredString(body, "url"),
        secret: optionalString(body, "secret") ?? generateWebhookSecret(),
        ...(optionalEvents(body) !== undefined
          ? { events: optionalEvents(body) }
          : {}),
        enabled: optionalBoolean(body, "enabled") ?? true,
      };
      const created = await manager.create(endpoint);
      emitAudit(
        options,
        principal,
        request,
        path,
        "webhook.endpoint.created",
        "webhook_endpoint",
        created.id,
        {
          url: created.url,
          enabled: created.enabled ?? true,
          ...(created.events !== undefined ? { events: created.events } : {}),
        },
      );
      sendJson(response, 201, {
        endpoint: {
          ...created,
          enabled: created.enabled ?? true,
        },
      });
      return;
    }
    methodNotAllowed(response);
    return;
  }

  const webhookEndpointMatch = /^\/webhooks\/endpoints\/([^/]+)$/.exec(path);
  if (webhookEndpointMatch) {
    const id = decodeURIComponent(webhookEndpointMatch[1] as string);
    if (request.method === "GET") {
      const manager = requireWebhookManager(options);
      const endpoint = await manager.get(id);
      if (!endpoint) {
        throw new WebhookEndpointNotFoundError(id);
      }
      sendJson(response, 200, { endpoint: maskWebhookEndpoint(endpoint) });
      return;
    }
    if (request.method === "PATCH") {
      const manager = requireWebhookManager(options);
      const existing = await manager.get(id);
      if (!existing) {
        throw new WebhookEndpointNotFoundError(id);
      }
      const body = requireObject(
        await readJson(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
      );
      const nextUrl = optionalString(body, "url") ?? existing.url;
      const nextEnabled =
        optionalBoolean(body, "enabled") ?? existing.enabled ?? true;
      const nextEvents =
        body.events === null
          ? undefined
          : (optionalEvents(body) ?? existing.events);
      const updated: WebhookEndpoint = {
        id: existing.id,
        url: nextUrl,
        secret: existing.secret,
        enabled: nextEnabled,
        ...(nextEvents !== undefined ? { events: nextEvents } : {}),
      };
      await manager.update(updated);
      emitAudit(
        options,
        principal,
        request,
        path,
        "webhook.endpoint.updated",
        "webhook_endpoint",
        updated.id,
        {
          url: updated.url,
          enabled: updated.enabled ?? true,
          ...(updated.events !== undefined ? { events: updated.events } : {}),
        },
      );
      sendJson(response, 200, { endpoint: maskWebhookEndpoint(updated) });
      return;
    }
    if (request.method === "DELETE") {
      const manager = requireWebhookManager(options);
      await manager.remove(id);
      emitAudit(
        options,
        principal,
        request,
        path,
        "webhook.endpoint.deleted",
        "webhook_endpoint",
        id,
      );
      sendJson(response, 200, { deleted: true, id });
      return;
    }
    methodNotAllowed(response);
    return;
  }

  const webhookToggleMatch =
    /^\/webhooks\/endpoints\/([^/]+)\/(enable|disable)$/.exec(path);
  if (webhookToggleMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const id = decodeURIComponent(webhookToggleMatch[1] as string);
    const enabled = webhookToggleMatch[2] === "enable";
    const manager = requireWebhookManager(options);
    const existing = await manager.get(id);
    if (!existing) {
      throw new WebhookEndpointNotFoundError(id);
    }
    const updated: WebhookEndpoint = {
      ...existing,
      enabled,
    };
    await manager.update(updated);
    emitAudit(
      options,
      principal,
      request,
      path,
      enabled ? "webhook.endpoint.enabled" : "webhook.endpoint.disabled",
      "webhook_endpoint",
      id,
      { enabled },
    );
    sendJson(response, 200, { endpoint: maskWebhookEndpoint(updated) });
    return;
  }

  const webhookRotateMatch = /^\/webhooks\/endpoints\/([^/]+)\/rotate$/.exec(
    path,
  );
  if (webhookRotateMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const id = decodeURIComponent(webhookRotateMatch[1] as string);
    const manager = requireWebhookManager(options);
    const existing = await manager.get(id);
    if (!existing) {
      throw new WebhookEndpointNotFoundError(id);
    }
    const body = await readOptionalJsonObject(
      request,
      options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    );
    const nextSecret =
      optionalString(body, "secret") ?? generateWebhookSecret();
    const updated: WebhookEndpoint = {
      ...existing,
      secret: nextSecret,
    };
    await manager.update(updated);
    emitAudit(
      options,
      principal,
      request,
      path,
      "webhook.endpoint.rotated",
      "webhook_endpoint",
      id,
    );
    sendJson(response, 200, {
      endpoint: {
        ...updated,
        enabled: updated.enabled ?? true,
      },
    });
    return;
  }

  const webhookTestMatch = /^\/webhooks\/endpoints\/([^/]+)\/test$/.exec(path);
  if (webhookTestMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const id = decodeURIComponent(webhookTestMatch[1] as string);
    const manager = requireWebhookManager(options);
    const existing = await manager.get(id);
    if (!existing) {
      throw new WebhookEndpointNotFoundError(id);
    }
    const result = await sendWebhookTestEvent(existing, {
      http: options.webhookHttp,
      validation: { allowUnsafeUrls: options.allowUnsafeWebhookUrls },
    });
    emitAudit(
      options,
      principal,
      request,
      path,
      "webhook.endpoint.tested",
      "webhook_endpoint",
      id,
      {
        eventId: result.eventId,
        ok: result.ok,
        ...(result.responseStatus !== undefined
          ? { responseStatus: result.responseStatus }
          : {}),
        durationMs: result.durationMs,
      },
    );
    sendJson(response, 200, { result });
    return;
  }

  const webhookEndpointRedeliverMatch =
    /^\/webhooks\/endpoints\/([^/]+)\/redeliver$/.exec(path);
  if (webhookEndpointRedeliverMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const id = decodeURIComponent(webhookEndpointRedeliverMatch[1] as string);
    const manager = requireWebhookManager(options);
    const existing = await manager.get(id);
    if (!existing) {
      throw new WebhookEndpointNotFoundError(id);
    }
    const dispatcher = requireWebhookDispatcher(options);
    const failed = (await dispatcher.listFailed()).filter(
      (delivery) => delivery.endpointId === id,
    );
    const deliveries = [];
    for (const delivery of failed) {
      deliveries.push(await dispatcher.redeliver(delivery.id));
    }
    emitAudit(
      options,
      principal,
      request,
      path,
      "webhook.deliveries.redelivered",
      "webhook_endpoint",
      id,
      { count: deliveries.length },
    );
    sendJson(response, 200, { deliveries });
    return;
  }

  if (path === "/webhooks/deliveries/failed") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const dispatcher = requireWebhookDispatcher(options);
    const endpointId = url.searchParams.get("endpointId") ?? undefined;
    const rawLimit = url.searchParams.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit !== "") {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        throw new HttpRequestError(400, "limit must be a positive integer");
      }
      limit = parsedLimit;
    }
    let deliveries = await dispatcher.listFailed(
      endpointId === undefined ? limit : undefined,
    );
    if (endpointId !== undefined) {
      deliveries = deliveries.filter(
        (delivery) => delivery.endpointId === endpointId,
      );
      if (limit !== undefined) {
        deliveries = deliveries.slice(0, limit);
      }
    }
    sendJson(response, 200, { deliveries });
    return;
  }

  const webhookDeliveryRedeliverMatch =
    /^\/webhooks\/deliveries\/([^/]+)\/redeliver$/.exec(path);
  if (webhookDeliveryRedeliverMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const id = decodeURIComponent(webhookDeliveryRedeliverMatch[1] as string);
    const dispatcher = requireWebhookDispatcher(options);
    const delivery = await dispatcher.redeliver(id);
    emitAudit(
      options,
      principal,
      request,
      path,
      "webhook.delivery.redelivered",
      "webhook_delivery",
      delivery.id,
      { endpointId: delivery.endpointId },
    );
    sendJson(response, 200, { delivery });
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

export { buildApiOpenApiDocument as buildOpenApiDocument } from "./api-explorer.js";

export {
  RateLimiter,
  createRateLimiter,
  defaultRateLimitIdentity,
  routeGroupForMethod,
  type RateLimitDecision,
  type RateLimitOptions,
  type RateLimitRouteGroup,
  type RateLimitRule,
} from "./rate-limit.js";
export {
  ApiClientError,
  createApiClient,
  type ApiCallOptions,
  type ApiClient,
  type ApiClientOptions,
  type ApiErrorCode,
  type ApiStreamEvent,
  type ApiTokenProvider,
  type HealthResponse,
  type IndexArcRequest,
  type IndexStellarRequest,
  type ListTransfersOptions,
  type ListTransfersPage,
  type StreamEventsOptions,
  type SyncArcRequest,
  type SyncStellarRequest,
} from "./api-client.js";
export {
  checkEventLoopLiveness,
  createIndexerFreshnessCheck,
  createIrisReadinessCheck,
  createReadinessProbeRunner,
  createRpcReadinessCheck,
  createStoreReadinessCheck,
  DEFAULT_PROBE_CACHE_TTL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  type ReadinessCheck,
  type ReadinessCheckOutcome,
  type ReadinessCheckResult,
  type ReadinessProbeOptions,
  type ReadinessProbeRunner,
  type ReadinessReport,
} from "./probes.js";

export {
  DEFAULT_INDEXER_THRESHOLDS,
  getIndexerStatus,
  type GetIndexerStatusOptions,
  type IndexerHealthStatus,
  type IndexerKind,
  type IndexerLagThresholds,
  type IndexerStreamConfig,
  type IndexerStreamStatus,
} from "./indexer/status.js";
export {
  BearerAuthGuard,
  compareTokens,
  DEFAULT_AUTH_OPTIONS,
  DEFAULT_MIN_TOKEN_LENGTH,
  generateAuthToken,
  validateAuthToken,
  type AuthCheckResult,
  type AuthOptions,
} from "./auth.js";
export {
  API_ROUTES as OPENAPI_API_ROUTES,
  createApiOpenApiDocument,
  createStoreOpenApiDocument,
  STORE_ROUTES,
  type OpenApiDocument as ApiOpenApiDocument,
  type OpenApiDocument as OpenApiSpecDocument,
  type OpenApiDocumentOptions,
  type RouteSignature,
};
export type { ApiEventsOptions, TransferEventRoute };
export {
  API_KEY_PREFIX,
  API_KEY_SCOPES,
  API_KEY_SQL_SCHEMA,
  type ApiKeyInfo,
  ApiKeyNotFoundError,
  type ApiKeyRecord,
  type ApiKeyStore,
  type ApiKeyUsage,
  type ApiKeyVerification,
  createApiKey,
  type CreateApiKeyInput,
  FileApiKeyStore,
  MemoryApiKeyStore,
  PARABOLA_OPERATE_SCOPE,
  PARABOLA_READ_SCOPE,
  revokeApiKey,
  rotateApiKey,
  type SqlClient,
  SqlApiKeyStore,
  verifyApiKey,
} from "./api-keys.js";
export {
  createStoreServer,
  type StoreAddress,
  type StoreRequestEvent,
  type StoreServer,
  type StoreServerOptions,
} from "./store-server.js";

function transferKeyFromPath(path: string): string | undefined {
  const match = /^\/transfers\/([^/]+)$/.exec(path);
  if (!match?.[1]) {
    return undefined;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function headerTraceId(request: IncomingMessage): string | undefined {
  const raw = request.headers["x-trace-id"] ?? request.headers["x-request-id"];
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

export function createApiServer(options: ApiServerOptions): ApiServer {
  const allowedTokens = resolveAllowedTokens(options);
  const authGuard =
    allowedTokens.length > 0 || options.apiKeys !== undefined
      ? new BearerAuthGuard(
          allowedTokens,
          options.auth,
          options.logger,
          options.apiKeys,
        )
      : undefined;
  const eventHub = new TransferEventHub(
    options.store,
    options.events,
    options.metrics,
  );
  const openApiDocument = createApiOpenApiDocument();
  const rateLimiter = options.rateLimit
    ? new RateLimiter(options.rateLimit)
    : undefined;
  const runtime =
    options.runtime ??
    createSettlementRuntime(options.store, {
      errorReporter: options.errorReporter,
    });
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const limits = resolveHttpLimits(options.limits);
  const readiness = createReadinessProbeRunner({
    checks: [
      createStoreReadinessCheck(options.store),
      ...(options.readinessChecks ?? []),
    ],
    cacheTtlMs: options.readinessCacheTtlMs,
    defaultTimeoutMs: options.readinessTimeoutMs,
    metrics: options.metrics,
  });

  const server = createServer(
    { maxHeaderSize: limits.maxHeaderSize },
    (request, response) => {
      const startedAt = Date.now();
      const method = request.method ?? "GET";
      const route = metricRouteFor(API_ROUTE_TABLE, requestPath(request));
      const transferKey = transferKeyFromPath(requestPath(request));
      const traceId = headerTraceId(request);

      const observe = (error?: unknown) => {
        const status = response.statusCode;
        const durationMs = Date.now() - startedAt;
        options.metrics?.counter("parabola_api_requests_total", 1, {
          method,
          route,
          status: String(status),
        });
        options.metrics?.histogram(
          "parabola_api_request_duration_ms",
          durationMs,
          {
            method,
            route,
            status: String(status),
          },
        );
        if (error !== undefined) {
          options.logger?.log({
            time: new Date().toISOString(),
            level: status >= 500 ? "error" : "warn",
            component: "api",
            event: "api.request.failed",
            message: `${method} ${route} failed with ${status}`,
            transferKey,
            traceId,
            context: {
              method,
              route,
              status,
              durationMs,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        } else {
          options.logger?.log({
            time: new Date().toISOString(),
            level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
            component: "api",
            event: "api.request.completed",
            message: `${method} ${route} ${status}`,
            transferKey,
            traceId,
            context: {
              method,
              route,
              status,
              durationMs,
            },
          });
        }
        options.onRequest?.({ method, route, status, durationMs });
      };

      void handle(
        request,
        response,
        options,
        runtime,
        readiness,
        authGuard,
        eventHub,
        openApiDocument,
        rateLimiter,
        limits,
      ).then(observe, (error) => {
        reportUnexpectedError(options.errorReporter, error, {
          component: "api",
          phase: route,
          traceId,
          extra: { method, route },
        });
        if (response.headersSent) {
          response.destroy();
          observe(error);
          return;
        }
        const body =
          error instanceof InboxEventMismatchError
            ? { error: messageFor(error), differences: error.differences }
            : { error: messageFor(error) };
        sendJson(response, statusFor(error), body);
        observe(error);
      });
    },
  );
  applyServerHardening(server, limits);

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          eventHub.start();
          const address = server.address();
          if (typeof address !== "object" || address === null) {
            reject(new Error("API server did not expose a TCP address"));
            return;
          }
          resolve({
            host: address.address,
            port: address.port,
            url: `http://${address.address}:${address.port}`,
          });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    close() {
      eventHub.close();
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
