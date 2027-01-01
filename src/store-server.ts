import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type {
  TransferChangeUnsubscribe,
  TransferDurationQuery,
  TransferRecord,
  TransferRecordChange,
  TransferStore,
} from "./execution/contracts.js";
import { extractRecentDurations } from "./execution/record.js";
import {
  reportUnexpectedError,
  type ErrorReporter,
} from "./error-reporting.js";
import { parseTransferRequest, queryTransferStore } from "./execution/query.js";
import {
  InvalidIdempotencyKeyError,
  InvalidTransferMetadataError,
  StaleLeaseError,
  TransferConflictError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "./execution/errors.js";
import { validateTransferMetadataAndTags } from "./execution/metadata.js";
import {
  cursorSchemaRegistry,
  InvalidSchemaVersionError,
  transferSchemaRegistry,
  UnsupportedSchemaVersionError,
} from "./execution/schema-version.js";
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
  readJson,
  requiredNumber,
  requiredString,
  requireObject,
  sendJson,
} from "./http-json.js";
import type {
  AuditEntryInput,
  AuditFilter,
  AuditLog,
  AuditOutcome,
  AuditPage,
} from "./execution/audit.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import {
  InboxEventNotFoundError,
  IndexerCursorError,
  InvalidInboxEventError,
  InvalidIndexerCursorError,
} from "./indexer/errors.js";
import {
  checkEventLoopLiveness,
  createReadinessProbeRunner,
  createStoreReadinessCheck,
  type ReadinessCheck,
  type ReadinessProbeRunner,
} from "./probes.js";
import { RateLimiter, type RateLimitOptions } from "./rate-limit.js";
import {
  deserializeInboxEvent,
  serializeInboxEvent,
  type EventInboxStore,
} from "./indexer/inbox.js";
import {
  PROMETHEUS_CONTENT_TYPE,
  renderMetricsForScrape,
  type SettlementLogger,
  type SettlementMetrics,
} from "./observability.js";
import {
  type AuthOptions,
  BearerAuthGuard,
  clientAddressFor,
  sendAuthFailure,
} from "./auth.js";
import {
  createStoreOpenApiDocument,
  decodeRouteParams,
  leaseRequestSchema,
  matchRouteTable,
  metricRouteFor,
  parseIndexerCursorRequest,
  parseTransferRecordRequest,
  releaseLeaseRequestSchema,
  STORE_ROUTE_TABLE,
  STORE_ROUTES,
  type StoreOperationId,
} from "./openapi.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8788;
const DEFAULT_EVENT_KEEPALIVE_MS = 15_000;

export interface StoreServerOptions {
  transferStore: TransferStore;
  cursorStore?: IndexerCursorStore;
  /** Backs the authenticated `GET /audit`, `POST /audit` and `GET /audit/verify` routes. */
  auditLog?: AuditLog;
  inboxStore?: EventInboxStore;
  host?: string;
  port?: number;
  token?: string;
  auth?: AuthOptions;
  maxBodyBytes?: number;
  rateLimit?: RateLimitOptions;
  /** Request, header, timeout and connection limits applied before routing. */
  limits?: HttpServerLimits;
  eventKeepaliveMs?: number;
  metrics?: SettlementMetrics;
  /** When true, `GET /metrics` bypasses bearer token authentication for scrapers. Defaults to false. */
  metricsPublic?: boolean;
  logger?: SettlementLogger;
  errorReporter?: ErrorReporter;
  onRequest?: (event: StoreRequestEvent) => void;
  /** Additional readiness checks run by `GET /readyz` alongside the default store check. */
  readinessChecks?: readonly ReadinessCheck[];
  /** Cache TTL in milliseconds for `GET /readyz` results. Default 2000. */
  readinessCacheTtlMs?: number;
  /** Default per-check timeout in milliseconds for `GET /readyz`. Default 2000. */
  readinessTimeoutMs?: number;
}

export interface StoreRequestEvent {
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

export interface StoreAddress {
  host: string;
  port: number;
  url: string;
}

export interface StoreServer {
  readonly server: Server;
  listen(): Promise<StoreAddress>;
  close(): Promise<void>;
}

interface StoreHandlerContext {
  request: IncomingMessage;
  response: ServerResponse;
  options: StoreServerOptions;
  readiness: ReadinessProbeRunner;
  authGuard: BearerAuthGuard | undefined;
  url: URL;
  params: Record<string, string>;
  maxBodyBytes: number;
  broadcaster?: StoreEventBroadcaster;
  rateLimiter?: RateLimiter;
}

type StoreRouteHandler = (context: StoreHandlerContext) => Promise<void>;

async function authorizeStoreRequest(
  context: Pick<StoreHandlerContext, "request" | "response" | "authGuard">,
): Promise<boolean> {
  if (context.authGuard === undefined) {
    return true;
  }
  const auth = await context.authGuard.verify(
    clientAddressFor(context.request),
    context.request.headers.authorization,
  );
  if (!auth.ok) {
    sendAuthFailure(context.response, auth);
    return false;
  }
  return true;
}

/** Charges the caller's rate limit only after the request is authorized. */
async function authorizeAndLimitStore(
  context: Pick<
    StoreHandlerContext,
    "request" | "response" | "authGuard" | "options" | "rateLimiter"
  >,
): Promise<boolean> {
  if (!(await authorizeStoreRequest(context))) {
    return false;
  }
  return (
    context.rateLimiter?.checkRequest(
      context.request,
      context.response,
      context.options.metrics,
    ) ?? true
  );
}

function requireInboxStore(options: StoreServerOptions): EventInboxStore {
  if (!options.inboxStore) {
    throw new HttpRequestError(501, "Event inbox store is not configured");
  }
  return options.inboxStore;
}

function statusFor(error: unknown): number {
  if (error instanceof HttpRequestError) {
    return error.status;
  }
  if (
    error instanceof TransferNotFoundError ||
    error instanceof InboxEventNotFoundError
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
  if (error instanceof UnsupportedSchemaVersionError) {
    return 422;
  }
  if (
    error instanceof InvalidIdempotencyKeyError ||
    error instanceof InvalidTransferMetadataError ||
    error instanceof InvalidIndexerCursorError ||
    error instanceof InvalidInboxEventError ||
    error instanceof InvalidSchemaVersionError ||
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

function requestUrl(request: IncomingMessage): URL {
  try {
    return new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`,
    );
  } catch {
    return new URL("http://localhost/");
  }
}

function requestPath(request: IncomingMessage): string {
  return requestUrl(request).pathname;
}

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

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "Method not allowed" });
}

function sendNoContent(response: ServerResponse): void {
  response.writeHead(204);
  response.end();
}

function parseValidatedTransferRecord(raw: unknown): TransferRecord {
  const parsed = parseTransferRecordRequest(raw);
  const { metadata, tags } = validateTransferMetadataAndTags(
    parsed.metadata,
    parsed.tags,
  );
  const upgraded = transferSchemaRegistry.upgrade({
    ...parsed,
    ...(metadata === undefined ? {} : { metadata }),
    ...(tags === undefined ? {} : { tags }),
  });
  return upgraded.record as TransferRecord;
}

function parseValidatedCursor(raw: unknown) {
  const parsed = parseIndexerCursorRequest(raw);
  const upgraded = cursorSchemaRegistry.upgrade(
    parsed as unknown as Record<string, unknown>,
  );
  return {
    ...parsed,
    schemaVersion: upgraded.record.schemaVersion as number,
  };
}
interface StoreEventBroadcaster {
  readonly hasNativeSubscribe: boolean;
  activeCount(): number;
  attach(response: ServerResponse): void;
  notifyFallback(change: TransferRecordChange): void;
  closeAll(): void;
}

function createStoreEventBroadcaster(
  transferStore: TransferStore,
  keepaliveMs: number,
): StoreEventBroadcaster {
  const streams = new Set<ServerResponse>();
  const hasNativeSubscribe = typeof transferStore.subscribe === "function";
  let sequence = 0;
  let unsubscribe: TransferChangeUnsubscribe | undefined;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  const stopIdleResources = () => {
    if (streams.size > 0) {
      return;
    }
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
    if (unsubscribe !== undefined) {
      unsubscribe();
      unsubscribe = undefined;
    }
  };

  const broadcast = (change: TransferRecordChange) => {
    if (streams.size === 0) {
      return;
    }
    sequence += 1;
    const frame = `id: ${sequence}\nevent: transfer.change\ndata: ${JSON.stringify(change)}\n\n`;
    for (const stream of [...streams]) {
      if (stream.writableEnded || stream.destroyed) {
        streams.delete(stream);
        continue;
      }
      try {
        stream.write(frame);
      } catch {
        streams.delete(stream);
        stream.destroy();
      }
    }
    stopIdleResources();
  };

  return {
    hasNativeSubscribe,
    activeCount() {
      return streams.size;
    },
    attach(response) {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      response.flushHeaders();
      response.write(": connected\n\n");

      streams.add(response);
      if (streams.size === 1) {
        if (transferStore.subscribe) {
          unsubscribe = transferStore.subscribe(broadcast);
        }
        keepaliveTimer = setInterval(() => {
          for (const stream of [...streams]) {
            if (stream.writableEnded || stream.destroyed) {
              streams.delete(stream);
              continue;
            }
            try {
              stream.write(": keepalive\n\n");
            } catch {
              streams.delete(stream);
              stream.destroy();
            }
          }
          stopIdleResources();
        }, keepaliveMs);
        keepaliveTimer.unref?.();
      }

      let closed = false;
      const cleanup = () => {
        if (closed) {
          return;
        }
        closed = true;
        response.off("close", cleanup);
        response.off("error", cleanup);
        streams.delete(response);
        stopIdleResources();
      };

      response.on("close", cleanup);
      response.on("error", cleanup);
    },
    notifyFallback(change) {
      if (!hasNativeSubscribe && streams.size > 0) {
        broadcast(change);
      }
    },
    closeAll() {
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = undefined;
      }
      if (unsubscribe !== undefined) {
        unsubscribe();
        unsubscribe = undefined;
      }
      for (const stream of [...streams]) {
        streams.delete(stream);
        if (!stream.writableEnded && !stream.destroyed) {
          stream.end();
        }
      }
    },
  };
}

function requireCursorStore(options: StoreServerOptions): IndexerCursorStore {
  if (!options.cursorStore) {
    throw new HttpRequestError(501, "Cursor store is not configured");
  }
  return options.cursorStore;
}

export const STORE_HANDLERS: Readonly<
  Record<StoreOperationId, StoreRouteHandler>
> = {
  async getStoreHealth({ response }) {
    sendJson(response, 200, { status: "ok" });
  },
  async getStoreOpenApiDocument({ response }) {
    sendJson(response, 200, createStoreOpenApiDocument());
  },
  async storeStreamTransferEvents({ response, broadcaster }) {
    if (!broadcaster) {
      sendJson(response, 501, { error: "Event streaming is not configured" });
      return;
    }
    broadcaster.attach(response);
  },
  async storeListTransfers({ request, response, options }) {
    const parsed = parseTransferRequest(requestUrl(request).searchParams);
    if (parsed.hasQuery) {
      const page = await queryTransferStore(
        options.transferStore,
        parsed.filter,
        parsed.page,
      );
      sendJson(response, 200, page);
      return;
    }
    sendJson(response, 200, {
      transfers: await options.transferStore.list(parsed.list),
    });
  },
  async storeCreateTransfer({
    request,
    response,
    options,
    maxBodyBytes,
    broadcaster,
  }) {
    const record = parseValidatedTransferRecord(
      await readJson(request, maxBodyBytes),
    );
    const created = await options.transferStore.create(record);
    if (created) {
      broadcaster?.notifyFallback({ record, previousPhase: undefined });
    }
    sendJson(response, 200, { created });
  },
  async storeGetTransfer({ response, options, params }) {
    const idempotencyKey = params.idempotencyKey as string;
    const record = await options.transferStore.get(idempotencyKey);
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    sendJson(response, 200, { transfer: record });
  },
  async storePutTransfer({
    request,
    response,
    options,
    params,
    maxBodyBytes,
    broadcaster,
    url,
  }) {
    const idempotencyKey = params.idempotencyKey as string;
    const record = parseValidatedTransferRecord(
      await readJson(request, maxBodyBytes),
    );
    if (record.idempotencyKey !== idempotencyKey) {
      throw new HttpRequestError(
        400,
        "idempotencyKey must match the request path",
      );
    }
    const rawToken = url.searchParams.get("fencingToken");
    let fencingToken: number | undefined;
    if (rawToken !== null) {
      const parsed = Number(rawToken);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new HttpRequestError(
          400,
          "fencingToken must be a non-negative integer",
        );
      }
      fencingToken = parsed;
    }
    const previous =
      broadcaster &&
      !broadcaster.hasNativeSubscribe &&
      broadcaster.activeCount() > 0
        ? await options.transferStore.get(idempotencyKey)
        : undefined;
    try {
      await options.transferStore.put(
        record,
        fencingToken !== undefined ? { fencingToken } : undefined,
      );
    } catch (err) {
      if (err instanceof StaleLeaseError) {
        sendJson(response, 409, {
          error: err.message,
          code: "STALE_LEASE",
          idempotencyKey: err.idempotencyKey,
          providedToken: err.providedToken,
          currentToken: err.currentToken,
        });
        return;
      }
      throw err;
    }
    broadcaster?.notifyFallback({
      record,
      previousPhase: previous?.phase,
    });
    sendNoContent(response);
  },
  async storeDeleteTransfer({ response, options, params }) {
    await options.transferStore.delete(params.idempotencyKey as string);
    sendNoContent(response);
  },
  async storeClaimTransferLease({
    request,
    response,
    options,
    params,
    maxBodyBytes,
  }) {
    const lease = leaseRequestSchema.parse(
      await readJson(request, maxBodyBytes),
    );
    const claim = await options.transferStore.claim(
      params.idempotencyKey as string,
      lease.owner,
      lease.leaseMs,
    );
    sendJson(response, 200, claim);
  },
  async storeRenewTransferLease({
    request,
    response,
    options,
    params,
    maxBodyBytes,
  }) {
    const lease = leaseRequestSchema.parse(
      await readJson(request, maxBodyBytes),
    );
    const renewed = await options.transferStore.renew(
      params.idempotencyKey as string,
      lease.owner,
      lease.leaseMs,
    );
    sendJson(response, 200, { renewed });
  },
  async storeReleaseTransferLease({
    request,
    response,
    options,
    params,
    maxBodyBytes,
  }) {
    const release = releaseLeaseRequestSchema.parse(
      await readJson(request, maxBodyBytes),
    );
    await options.transferStore.release(
      params.idempotencyKey as string,
      release.owner,
    );
    sendNoContent(response);
  },
  async storeGetCursor({ response, options, params }) {
    const cursorStore = requireCursorStore(options);
    const stream = params.stream as string;
    const cursor = await cursorStore.get(stream);
    if (!cursor) {
      throw new HttpRequestError(404, `Indexer cursor ${stream} was not found`);
    }
    sendJson(response, 200, { cursor });
  },
  async storePutCursor({ request, response, options, params, maxBodyBytes }) {
    const cursorStore = requireCursorStore(options);
    const stream = params.stream as string;
    const cursor = parseValidatedCursor(await readJson(request, maxBodyBytes));
    if (cursor.stream !== stream) {
      throw new HttpRequestError(400, "stream must match the request path");
    }
    await cursorStore.put(cursor);
    sendNoContent(response);
  },
  async storeDeleteCursor({ response, options, params }) {
    const cursorStore = requireCursorStore(options);
    await cursorStore.delete(params.stream as string);
    sendNoContent(response);
  },
  async getStoreLiveness({ response }) {
    await checkEventLoopLiveness();
    sendJson(response, 200, { status: "ok" });
  },
  async getStoreReadiness({ response, readiness }) {
    const report = await readiness.run();
    sendJson(response, report.status === "ok" ? 200 : 503, report);
  },
  async getStoreMetrics({
    request,
    response,
    options,
    authGuard,
    rateLimiter,
  }) {
    if (options.metricsPublic !== true) {
      const authorized = await authorizeAndLimitStore({
        request,
        response,
        authGuard,
        options,
        rateLimiter,
      });
      if (!authorized) {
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
  async storeGetTransferDurations({ response, options, url }) {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const network = url.searchParams.get("network");
    const speed = url.searchParams.get("speed");
    const rawLimit = url.searchParams.get("limit");

    if (
      (from !== "arc" && from !== "stellar") ||
      (to !== "arc" && to !== "stellar") ||
      (network !== "mainnet" && network !== "testnet") ||
      (speed !== "standard" && speed !== "fast")
    ) {
      throw new HttpRequestError(
        400,
        "from, to, network, and speed query parameters are required",
      );
    }

    let limit: number | undefined;
    if (rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new HttpRequestError(400, "limit must be a positive integer");
      }
      limit = parsed;
    }

    const query: TransferDurationQuery = {
      from,
      to,
      network,
      speed,
      ...(limit !== undefined ? { limit } : {}),
    };
    const durationsMs = options.transferStore.listRecentDurations
      ? await options.transferStore.listRecentDurations(query)
      : extractRecentDurations(await options.transferStore.list(), query);
    sendJson(response, 200, { durationsMs });
  },
  async storeListInboxEvents({ response, options }) {
    const inboxStore = requireInboxStore(options);
    const events = await inboxStore.list();
    sendJson(response, 200, {
      events: events.map((entry) => serializeInboxEvent(entry)),
    });
  },
  async storeGetInboxEvent({ response, options, params }) {
    const inboxStore = requireInboxStore(options);
    const eventId = params.eventId as string;
    const entry = await inboxStore.get(eventId);
    if (!entry) {
      throw new InboxEventNotFoundError(eventId);
    }
    sendJson(response, 200, { event: serializeInboxEvent(entry) });
  },
  async storePutInboxEvent({
    request,
    response,
    options,
    params,
    maxBodyBytes,
  }) {
    const inboxStore = requireInboxStore(options);
    const eventId = params.eventId as string;
    const entry = deserializeInboxEvent(
      requireObject(await readJson(request, maxBodyBytes)),
    );
    if (entry.id !== eventId) {
      throw new HttpRequestError(400, "id must match the request path");
    }
    const created = await inboxStore.put(entry);
    sendJson(response, 200, { created });
  },
  async storeDeleteInboxEvent({ response, options, params }) {
    const inboxStore = requireInboxStore(options);
    await inboxStore.delete(params.eventId as string);
    sendNoContent(response);
  },
};

function optionalQueryNumber(
  params: URLSearchParams,
  name: string,
): number | undefined {
  const raw = params.get(name);
  if (raw === null || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new HttpRequestError(400, `${name} must be a valid number`);
  }
  return value;
}

function parseAuditQuery(url: URL): { filter: AuditFilter; page: AuditPage } {
  const params = url.searchParams;
  const outcomeRaw = params.get("outcome") ?? undefined;
  if (
    outcomeRaw !== undefined &&
    outcomeRaw !== "ok" &&
    outcomeRaw !== "error"
  ) {
    throw new HttpRequestError(400, "outcome must be ok or error");
  }
  const filter: AuditFilter = {
    action: params.get("action") ?? undefined,
    actor: params.get("actor") ?? undefined,
    target: params.get("target") ?? undefined,
    outcome: outcomeRaw as AuditOutcome | undefined,
    since: optionalQueryNumber(params, "since"),
    until: optionalQueryNumber(params, "until"),
  };
  const page: AuditPage = {
    limit: optionalQueryNumber(params, "limit"),
    offset: optionalQueryNumber(params, "offset"),
  };
  return { filter, page };
}

function requireAuditEntryInput(
  body: Record<string, unknown>,
): AuditEntryInput {
  const action = requiredString(body, "action");
  const actor = requiredString(body, "actor");
  const target =
    body.target === undefined ? undefined : requiredString(body, "target");
  const timestamp =
    body.timestamp === undefined
      ? undefined
      : requiredNumber(body, "timestamp");
  const outcome =
    body.outcome === undefined
      ? undefined
      : (requiredString(body, "outcome") as AuditOutcome);
  const details =
    body.details === undefined ? undefined : requireObject(body.details);
  return { action, actor, target, timestamp, outcome, details };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: StoreServerOptions,
  broadcaster: StoreEventBroadcaster,
  readiness: ReadinessProbeRunner,
  authGuard: BearerAuthGuard | undefined,
  rateLimiter: RateLimiter | undefined,
  limits: Required<HttpServerLimits>,
): Promise<void> {
  if (!enforceRequestGuards(request, response, limits)) {
    return;
  }
  const rawPath = normalizeRequestPath(request.url);
  const url = requestUrl(request);
  const method = request.method ?? "GET";
  const matched = matchRouteTable(STORE_ROUTE_TABLE, url.pathname, method);
  const base = {
    request,
    response,
    options,
    readiness,
    authGuard,
    url,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    broadcaster,
    rateLimiter,
  };

  if (matched.status === "matched") {
    if (matched.route.authenticated && !(await authorizeAndLimitStore(base))) {
      return;
    }
    assertDecodablePath(rawPath);
    await STORE_HANDLERS[matched.route.operation.operationId]({
      ...base,
      params: decodeRouteParams(matched.params),
    });
    return;
  }
  if (matched.status === "method_not_allowed") {
    if (matched.authenticated && !(await authorizeAndLimitStore(base))) {
      return;
    }
    assertDecodablePath(rawPath);
    if (matched.metricRoute === "/cursors/:stream" && !options.cursorStore) {
      sendJson(response, 501, { error: "Cursor store is not configured" });
      return;
    }
    methodNotAllowed(response);
    return;
  }
  if (!(await authorizeAndLimitStore(base))) {
    return;
  }
  assertDecodablePath(rawPath);
  if (url.pathname === "/audit" || url.pathname === "/audit/verify") {
    if (!options.auditLog) {
      sendJson(response, 501, { error: "Audit log is not configured" });
      return;
    }
    if (url.pathname === "/audit/verify") {
      if (method !== "GET") {
        methodNotAllowed(response);
        return;
      }
      sendJson(response, 200, await options.auditLog.verify());
      return;
    }
    if (method === "GET") {
      const { filter, page } = parseAuditQuery(url);
      sendJson(response, 200, await options.auditLog.list(filter, page));
      return;
    }
    if (method === "POST") {
      const input = requireAuditEntryInput(
        requireObject(await readJson(request, base.maxBodyBytes)),
      );
      const entry = await options.auditLog.append(input);
      sendJson(response, 200, { entry });
      return;
    }
    methodNotAllowed(response);
    return;
  }
  sendJson(response, 404, { error: "Not found" });
}

export { STORE_ROUTES };

export function createStoreServer(options: StoreServerOptions): StoreServer {
  const rateLimiter = options.rateLimit
    ? new RateLimiter(options.rateLimit)
    : undefined;
  const authGuard =
    options.token !== undefined
      ? new BearerAuthGuard(options.token, options.auth, options.logger)
      : undefined;
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const limits = resolveHttpLimits(options.limits);
  const eventKeepaliveMs =
    options.eventKeepaliveMs ?? DEFAULT_EVENT_KEEPALIVE_MS;
  if (!Number.isInteger(eventKeepaliveMs) || eventKeepaliveMs <= 0) {
    throw new RangeError("eventKeepaliveMs must be a positive integer");
  }
  const broadcaster = createStoreEventBroadcaster(
    options.transferStore,
    eventKeepaliveMs,
  );
  const readiness = createReadinessProbeRunner({
    checks: [
      createStoreReadinessCheck(options.transferStore),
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
      const route = metricRouteFor(STORE_ROUTE_TABLE, requestPath(request));
      const transferKey = transferKeyFromPath(requestPath(request));
      const traceId = headerTraceId(request);

      const observe = (error?: unknown) => {
        const status = response.statusCode;
        const durationMs = Date.now() - startedAt;
        options.metrics?.counter("parabola_store_requests_total", 1, {
          method,
          route,
          status: String(status),
        });
        options.metrics?.histogram(
          "parabola_store_request_duration_ms",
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
            component: "store-server",
            event: "store.request.failed",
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
            component: "store-server",
            event: "store.request.completed",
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
        broadcaster,
        readiness,
        authGuard,
        rateLimiter,
        limits,
      ).then(observe, (error) => {
        reportUnexpectedError(options.errorReporter, error, {
          component: "store-server",
          phase: route,
          traceId,
          extra: { method, route },
        });
        if (response.headersSent) {
          response.destroy();
          observe(error);
          return;
        }
        sendJson(response, statusFor(error), {
          error: messageFor(error),
        });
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
          const address = server.address();
          if (typeof address !== "object" || address === null) {
            reject(new Error("Store server did not expose a TCP address"));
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
      broadcaster.closeAll();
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
