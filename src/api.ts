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
import { parseTransferRequest, queryTransferStore } from "./execution/query.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  HttpRequestError,
  optionalBigInt,
  optionalString,
  readJson,
  requireObject,
  requiredBigInt,
  requiredNumber,
  requiredString,
  sendJson,
} from "./http-json.js";
import {
  InvalidIdempotencyKeyError,
  InvalidTransferMetadataError,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "./execution/errors.js";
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
import {
  type AuthOptions,
  BearerAuthGuard,
  clientAddressFor,
  sendAuthFailure,
} from "./auth.js";
import {
  createApiOpenApiDocument,
  type ApiOpenApiDocument,
  type OpenApiDocumentOptions,
} from "./openapi.js";
import { createSettlementRuntime, type SettlementRuntime } from "./runtime.js";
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
import type { InboxWebhookEvent } from "./webhooks/contracts.js";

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
  /** Options for the `GET /events` transfer change stream. */
  events?: ApiEventsOptions;
  metrics?: SettlementMetrics;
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

function statusFor(error: unknown): number {
  if (error instanceof HttpRequestError) {
    return error.status;
  }
  if (
    error instanceof TransferNotFoundError ||
    error instanceof InboxEventNotFoundError ||
    error instanceof ApiKeyNotFoundError
  ) {
    return 404;
  }
  if (
    error instanceof TransferConflictError ||
    error instanceof TransferLeaseLostError ||
    error instanceof IndexerCursorError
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

function requiredNetwork(body: Record<string, unknown>): Network {
  const value = requiredString(body, "network");
  if (value !== "mainnet" && value !== "testnet") {
    throw new HttpRequestError(400, "network must be mainnet or testnet");
  }
  return value;
}

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "Method not allowed" });
}

function routeFor(path: string): string {
  if (
    path === "/health" ||
    path === "/openapi.json" ||
    path === "/events" ||
    path === "/livez" ||
    path === "/readyz" ||
    path === "/metrics" ||
    path === "/transfers" ||
    path === "/inbox" ||
    path === "/simulate" ||
    path === "/keys" ||
    path === "/keys/usage"
  ) {
    return path;
  }
  if (/^\/keys\/[^/]+\/(revoke|rotate)$/.test(path)) {
    return path.endsWith("/revoke") ? "/keys/:id/revoke" : "/keys/:id/rotate";
  }
  if (/^\/transfers\/[^/]+$/.test(path)) {
    return "/transfers/:idempotencyKey";
  }
  if (/^\/transfers\/[^/]+\/reconcile$/.test(path)) {
    return "/transfers/:idempotencyKey/reconcile";
  }
  if (/^\/inbox\/[^/]+$/.test(path)) {
    return "/inbox/:eventId";
  }
  if (/^\/inbox\/[^/]+\/attach$/.test(path)) {
    return "/inbox/:eventId/attach";
  }
  if (/^\/index\/(arc|stellar)\/(burns|mints)$/.test(path)) {
    return "/index/:chain/:kind";
  }
  if (/^\/sync\/(arc|stellar)\/(burns|mints)$/.test(path)) {
    return "/sync/:chain/:kind";
  }
  return "unknown";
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

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: ApiServerOptions,
  runtime: ApiRuntime,
  readiness: ReadinessProbeRunner,
  authGuard: BearerAuthGuard | undefined,
  eventHub: TransferEventHub,
  openApiDocument: ApiOpenApiDocument,
): Promise<void> {
  const url = new URL(
    request.url ?? "/",
    `http://${request.headers.host ?? "localhost"}`,
  );
  const path = url.pathname;

  if (path === "/health") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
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
    return;
  }

  if (path === "/console" || path === "/console/") {
    if (!options.console) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    if (request.method !== "GET") {
      methodNotAllowed(response);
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
    return;
  }

  if (path === "/livez") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    await checkEventLoopLiveness();
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (path === "/readyz") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const report = await readiness.run();
    sendJson(response, report.status === "ok" ? 200 : 503, report);
    return;
  }

  if (path === "/metrics" && options.metricsPublic === true) {
    const body = renderMetricsForScrape(options.metrics);
    if (body !== undefined) {
      if (request.method !== "GET") {
        methodNotAllowed(response);
        return;
      }
      response.writeHead(200, { "content-type": PROMETHEUS_CONTENT_TYPE });
      response.end(body);
      return;
    }
  }

  let tokenBucket = "anonymous";
  if (authGuard !== undefined) {
    const auth = await authGuard.verify(
      clientAddressFor(request),
      request.headers.authorization,
    );
    if (!auth.ok) {
      sendAuthFailure(response, auth);
      return;
    }
    tokenBucket = auth.apiKey
      ? `key:${auth.apiKey.id}`
      : `token:${auth.tokenIndex}`;
    if (auth.apiKey && options.apiKeys) {
      const scope = requiredApiScope(request.method, path);
      if (!hasApiScope(auth.apiKey, scope)) {
        sendInsufficientScope(response, scope);
        return;
      }
      const group = apiRouteGroup(path);
      options.metrics?.counter("parabola_api_key_requests_total", 1, {
        key_id: auth.apiKey.id,
        route_group: group,
      });
      // Metering must never fail the request it is counting.
      await options.apiKeys
        .recordUsage(auth.apiKey.id, group, Date.now())
        .catch(() => undefined);
    }
  }

  if (
    options.apiKeys &&
    authGuard !== undefined &&
    (path === "/keys" || path.startsWith("/keys/")) &&
    (await handleApiKeysRequest(
      request,
      response,
      path,
      options.apiKeys,
      options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    ))
  ) {
    return;
  }

  if (path === "/openapi.json") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    sendJson(response, 200, openApiDocument);
    return;
  }

  if (path === "/events") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    eventHub.connect(request, response, url, tokenBucket);
    return;
  }

  if (path === "/metrics") {
    const body = renderMetricsForScrape(options.metrics);
    if (body !== undefined) {
      if (request.method !== "GET") {
        methodNotAllowed(response);
        return;
      }
      response.writeHead(200, { "content-type": PROMETHEUS_CONTENT_TYPE });
      response.end(body);
      return;
    }
  }

  if (path === "/simulate") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const simulateParams = parseSimulateQuery(url.searchParams);
    const simulate =
      runtime.simulateTransfer ??
      createSettlementRuntime(options.store).simulateTransfer;
    const report = await simulate(simulateParams);
    sendJson(response, 200, report);
    return;
  }

  if (path === "/metrics") {
    const body = renderMetricsForScrape(options.metrics);
    if (body !== undefined) {
      if (request.method !== "GET") {
        methodNotAllowed(response);
        return;
      }
      response.writeHead(200, { "content-type": PROMETHEUS_CONTENT_TYPE });
      response.end(body);
      return;
    }
  }

  if (path === "/transfers") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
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
    return;
  }

  const transferMatch = /^\/transfers\/([^/]+)$/.exec(path);
  if (transferMatch) {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const idempotencyKey = decodeURIComponent(transferMatch[1] as string);
    const record = await options.store.get(idempotencyKey);
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    sendJson(response, 200, { transfer: record });
    return;
  }

  const reconcileMatch = /^\/transfers\/([^/]+)\/reconcile$/.exec(path);
  if (reconcileMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const idempotencyKey = decodeURIComponent(reconcileMatch[1] as string);
    const body = requireObject(
      await readJson(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    );
    const outcome = await runtime.reconcile({
      idempotencyKey,
      evidence: {
        burnTxHash: optionalString(body, "burnTxHash"),
        attestationHash: optionalString(body, "attestationHash"),
        mintTxHash: optionalString(body, "mintTxHash"),
      },
    });
    sendJson(response, 200, outcome);
    return;
  }

  const indexMatch = /^\/index\/(arc|stellar)\/(burns|mints)$/.exec(path);
  if (indexMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const chain = indexMatch[1] as "arc" | "stellar";
    const kind = indexMatch[2] as "burns" | "mints";
    const body = requireObject(
      await readJson(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    );

    if (chain === "arc") {
      const indexOptions = {
        network: requiredNetwork(body),
        fromBlock: requiredBigInt(body, "fromBlock"),
        toBlock: requiredBigInt(body, "toBlock"),
        rpcUrl: optionalString(body, "rpcUrl"),
        inboxStore: options.inboxStore,
        onInboxEvent: options.onInboxEvent,
      };
      const summary =
        kind === "burns"
          ? await runtime.indexArcBurns(indexOptions)
          : await runtime.indexArcMints(indexOptions);
      sendJson(response, 200, { summary });
      return;
    }

    const indexOptions = {
      network: requiredNetwork(body),
      startLedger: requiredNumber(body, "startLedger"),
      endLedger: requiredNumber(body, "endLedger"),
      rpcUrl: optionalString(body, "rpcUrl"),
      inboxStore: options.inboxStore,
      onInboxEvent: options.onInboxEvent,
    };
    const summary =
      kind === "burns"
        ? await runtime.indexStellarBurns(indexOptions)
        : await runtime.indexStellarMints(indexOptions);
    sendJson(response, 200, { summary });
    return;
  }

  const syncMatch = /^\/sync\/(arc|stellar)\/(burns|mints)$/.exec(path);
  if (syncMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const chain = syncMatch[1] as "arc" | "stellar";
    const kind = syncMatch[2] as "burns" | "mints";
    const body = requireObject(
      await readJson(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    );

    if (chain === "arc") {
      const syncOptions = {
        network: requiredNetwork(body),
        startBlock: requiredBigInt(body, "startBlock"),
        confirmations: requiredNumber(body, "confirmations"),
        reorgWindow: optionalBigInt(body, "reorgWindow"),
        rpcUrl: optionalString(body, "rpcUrl"),
        stream: optionalString(body, "stream"),
        cursorStore: options.cursorStore,
        inboxStore: options.inboxStore,
        onInboxEvent: options.onInboxEvent,
      };
      const result =
        kind === "burns"
          ? await runtime.syncArcBurns(syncOptions)
          : await runtime.syncArcMints(syncOptions);
      sendJson(response, 200, { result });
      return;
    }

    const syncOptions = {
      network: requiredNetwork(body),
      startLedger: requiredNumber(body, "startLedger"),
      rpcUrl: optionalString(body, "rpcUrl"),
      stream: optionalString(body, "stream"),
      cursorStore: options.cursorStore,
      inboxStore: options.inboxStore,
      onInboxEvent: options.onInboxEvent,
    };
    const result =
      kind === "burns"
        ? await runtime.syncStellarBurns(syncOptions)
        : await runtime.syncStellarMints(syncOptions);
    sendJson(response, 200, { result });
    return;
  }

  if (path === "/inbox") {
    if (!options.inboxStore) {
      sendJson(response, 501, { error: "Event inbox store is not configured" });
      return;
    }
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const events = await options.inboxStore.list();
    sendJson(response, 200, {
      events: events.map((entry) => serializeInboxEvent(entry)),
    });
    return;
  }

  const inboxAttachMatch = /^\/inbox\/([^/]+)\/attach$/.exec(path);
  if (inboxAttachMatch) {
    if (!options.inboxStore) {
      sendJson(response, 501, { error: "Event inbox store is not configured" });
      return;
    }
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    if (authGuard === undefined) {
      sendJson(response, 403, {
        error: "Inbox attach requires bearer token authentication",
      });
      return;
    }
    const eventId = decodeURIComponent(inboxAttachMatch[1] as string);
    const body = requireObject(
      await readJson(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    );
    const idempotencyKey = requiredString(body, "idempotencyKey");
    const attached = await attachInboxEvent({
      store: options.store,
      inboxStore: options.inboxStore,
      eventId,
      idempotencyKey,
    });
    sendJson(response, 200, {
      event: serializeInboxEvent(attached.event),
      outcome: attached.outcome,
    });
    return;
  }

  const inboxMatch = /^\/inbox\/([^/]+)$/.exec(path);
  if (inboxMatch) {
    if (!options.inboxStore) {
      sendJson(response, 501, { error: "Event inbox store is not configured" });
      return;
    }
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const eventId = decodeURIComponent(inboxMatch[1] as string);
    const entry = await options.inboxStore.get(eventId);
    if (!entry) {
      throw new InboxEventNotFoundError(eventId);
    }
    sendJson(response, 200, { event: serializeInboxEvent(entry) });
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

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
  createApiOpenApiDocument,
  type ApiOpenApiDocument,
  type OpenApiDocumentOptions,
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
  const runtime =
    options.runtime ??
    createSettlementRuntime(options.store, {
      errorReporter: options.errorReporter,
    });
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const readiness = createReadinessProbeRunner({
    checks: [
      createStoreReadinessCheck(options.store),
      ...(options.readinessChecks ?? []),
    ],
    cacheTtlMs: options.readinessCacheTtlMs,
    defaultTimeoutMs: options.readinessTimeoutMs,
    metrics: options.metrics,
  });

  const server = createServer((request, response) => {
    const startedAt = Date.now();
    const method = request.method ?? "GET";
    const route = routeFor(requestPath(request));

    const observe = () => {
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
    ).then(observe, (error) => {
      const traceHeader =
        request.headers["x-trace-id"] ?? request.headers["x-request-id"];
      const traceId = Array.isArray(traceHeader) ? traceHeader[0] : traceHeader;
      reportUnexpectedError(options.errorReporter, error, {
        component: "api",
        phase: route,
        traceId,
        extra: { method, route },
      });
      if (response.headersSent) {
        response.destroy();
        observe();
        return;
      }
      const body =
        error instanceof InboxEventMismatchError
          ? { error: messageFor(error), differences: error.differences }
          : { error: messageFor(error) };
      sendJson(response, statusFor(error), body);
      observe();
    });
  });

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
