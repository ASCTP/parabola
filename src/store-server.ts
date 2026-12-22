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
  DEFAULT_MAX_BODY_BYTES,
  HttpRequestError,
  readJson,
  requireObject,
  requiredBigInt,
  requiredNumber,
  requiredPositiveInteger,
  requiredString,
  sendJson,
} from "./http-json.js";
import type { IndexerCursor, IndexerCursorStore } from "./indexer/cursor.js";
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

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8788;
const DEFAULT_EVENT_KEEPALIVE_MS = 15_000;

export interface StoreServerOptions {
  transferStore: TransferStore;
  cursorStore?: IndexerCursorStore;
  inboxStore?: EventInboxStore;
  host?: string;
  port?: number;
  token?: string;
  auth?: AuthOptions;
  maxBodyBytes?: number;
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

interface StoreRouteResult {
  status: number;
  body?: unknown;
  noContent?: boolean;
}

class RequestIdCache {
  private readonly completed = new Map<
    string,
    { result: StoreRouteResult; expiresAt: number }
  >();
  private readonly inFlight = new Map<string, Promise<StoreRouteResult>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly nowFn: () => number,
  ) {}

  getCompleted(key: string): StoreRouteResult | undefined {
    const entry = this.completed.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= this.nowFn()) {
      this.completed.delete(key);
      return undefined;
    }
    return entry.result;
  }

  getInFlight(key: string): Promise<StoreRouteResult> | undefined {
    return this.inFlight.get(key);
  }

  track(
    key: string,
    work: () => Promise<StoreRouteResult>,
  ): Promise<StoreRouteResult> {
    const promise = work().then(
      (result) => {
        this.inFlight.delete(key);
        if (result.status < 500) {
          this.store(key, result);
        }
        return result;
      },
      (error) => {
        this.inFlight.delete(key);
        throw error;
      },
    );
    this.inFlight.set(key, promise);
    return promise;
  }

  private store(key: string, result: StoreRouteResult): void {
    const now = this.nowFn();
    for (const [entryKey, entry] of this.completed) {
      if (entry.expiresAt <= now) {
        this.completed.delete(entryKey);
      }
    }
    while (this.completed.size >= this.maxEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.completed.delete(oldestKey);
    }
    this.completed.set(key, { result, expiresAt: now + this.ttlMs });
  }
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

function routeFor(path: string): string {
  if (
    path === "/health" ||
    path === "/livez" ||
    path === "/readyz" ||
    path === "/metrics" ||
    path === "/events" ||
    path === "/transfers" ||
    path === "/transfers/durations" ||
    path === "/inbox"
  ) {
    return path;
  }
  const actionMatch = /^\/transfers\/[^/]+\/(claim|renew|release)$/.exec(path);
  if (actionMatch) {
    return `/transfers/:idempotencyKey/${actionMatch[1] as string}`;
  }
  if (/^\/transfers\/[^/]+$/.test(path)) {
    return "/transfers/:idempotencyKey";
  }
  if (/^\/cursors\/[^/]+$/.test(path)) {
    return "/cursors/:stream";
  }
  if (/^\/inbox\/[^/]+$/.test(path)) {
    return "/inbox/:eventId";
  }
  return "unknown";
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

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpRequestError(400, "Invalid path encoding");
  }
}

function sendNoContent(response: ServerResponse): void {
  response.writeHead(204);
  response.end();
}

function sendResult(response: ServerResponse, result: StoreRouteResult): void {
  if (result.noContent) {
    sendNoContent(response);
    return;
  }
  sendJson(response, result.status, result.body);
}

function requireTransferRecord(body: Record<string, unknown>): TransferRecord {
  const idempotencyKey = requiredString(body, "idempotencyKey");
  const createdAt = requiredNumber(body, "createdAt");
  const updatedAt = requiredNumber(body, "updatedAt");
  const { metadata, tags } = validateTransferMetadataAndTags(
    body.metadata,
    body.tags,
  );
  const upgraded = transferSchemaRegistry.upgrade({
    ...body,
    ...(metadata === undefined ? {} : { metadata }),
    ...(tags === undefined ? {} : { tags }),
    idempotencyKey,
    createdAt,
    updatedAt,
  });
  return upgraded.record as TransferRecord;
}

function requireCursor(body: Record<string, unknown>): IndexerCursor {
  const upgraded = cursorSchemaRegistry.upgrade(body);
  const record = upgraded.record as Record<string, unknown>;
  return {
    schemaVersion: record.schemaVersion as number,
    stream: requiredString(record, "stream"),
    blockNumber: requiredBigInt(record, "blockNumber"),
    blockHash: requiredString(
      record,
      "blockHash",
    ) as IndexerCursor["blockHash"],
    updatedAt: requiredNumber(record, "updatedAt"),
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

function extractRequestId(request: IncomingMessage): string | undefined {
  const raw = request.headers[STORE_REQUEST_ID_HEADER];
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function isMutatingMethod(method: string | undefined): boolean {
  return method === "POST" || method === "PUT" || method === "DELETE";
}

async function executeRoute(
  request: IncomingMessage,
  path: string,
  options: StoreServerOptions,
  broadcaster: StoreEventBroadcaster,
  readiness: ReadinessProbeRunner,
  authGuard: BearerAuthGuard | undefined,
): Promise<void> {
  const url = requestUrl(request);
  const path = url.pathname;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  if (path === "/health") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    sendJson(response, 200, { status: "ok" });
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

  if (authGuard !== undefined) {
    const auth = await authGuard.verify(
      clientAddressFor(request),
      request.headers.authorization,
    );
    if (!auth.ok) {
      sendAuthFailure(response, auth);
      return;
    }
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

  if (path === "/events") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    broadcaster.attach(response);
    return;
  }

  if (path === "/transfers") {
    if (request.method === "GET") {
      const parsed = parseTransferRequest(url.searchParams);
      if (parsed.hasQuery) {
        const page = await queryTransferStore(
          options.transferStore,
          parsed.filter,
          parsed.page,
        );
        sendJson(response, 200, page);
        return;
      }
      const query = parsed.list;
      sendJson(response, 200, {
        transfers: await options.transferStore.list(query),
      });
      return;
    }
    if (request.method === "POST") {
      const record = requireTransferRecord(
        requireObject(await readJson(request, maxBodyBytes)),
      );
      const created = await options.transferStore.create(record);
      if (created) {
        broadcaster.notifyFallback({ record, previousPhase: undefined });
      }
      sendJson(response, 200, { created });
      return;
    }
    return { status: 405, body: { error: "Method not allowed" } };
  }

  if (path === "/transfers/durations") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const url = new URL(
      request.url ?? path,
      `http://${request.headers.host ?? "localhost"}`,
    );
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
    return;
  }

  const actionMatch = /^\/transfers\/([^/]+)\/(claim|renew|release)$/.exec(
    path,
  );
  if (actionMatch) {
    if (request.method !== "POST") {
      return { status: 405, body: { error: "Method not allowed" } };
    }
    const idempotencyKey = decodeSegment(actionMatch[1] as string);
    const action = actionMatch[2] as "claim" | "renew" | "release";
    const body = requireObject(await readJson(request, maxBodyBytes));

    if (action === "claim") {
      const claim = await options.transferStore.claim(
        idempotencyKey,
        requiredString(body, "owner"),
        requiredPositiveInteger(body, "leaseMs"),
      );
      return { status: 200, body: claim };
    }

    if (action === "renew") {
      const renewed = await options.transferStore.renew(
        idempotencyKey,
        requiredString(body, "owner"),
        requiredPositiveInteger(body, "leaseMs"),
      );
      return { status: 200, body: { renewed } };
    }

    await options.transferStore.release(
      idempotencyKey,
      requiredString(body, "owner"),
    );
    return { status: 204, noContent: true };
  }

  const transferMatch = /^\/transfers\/([^/]+)$/.exec(path);
  if (transferMatch) {
    const idempotencyKey = decodeSegment(transferMatch[1] as string);

    if (request.method === "GET") {
      const record = await options.transferStore.get(idempotencyKey);
      if (!record) {
        throw new TransferNotFoundError(idempotencyKey);
      }
      return { status: 200, body: { transfer: record } };
    }

    if (request.method === "PUT") {
      const record = requireTransferRecord(
        requireObject(await readJson(request, maxBodyBytes)),
      );
      if (record.idempotencyKey !== idempotencyKey) {
        throw new HttpRequestError(
          400,
          "idempotencyKey must match the request path",
        );
      }
      const previous =
        !broadcaster.hasNativeSubscribe && broadcaster.activeCount() > 0
          ? await options.transferStore.get(idempotencyKey)
          : undefined;
      await options.transferStore.put(record);
      broadcaster.notifyFallback({
        record,
        previousPhase: previous?.phase,
      });
      sendNoContent(response);
      return;
    }

    if (request.method === "DELETE") {
      await options.transferStore.delete(idempotencyKey);
      return { status: 204, noContent: true };
    }

    return { status: 405, body: { error: "Method not allowed" } };
  }

  const cursorMatch = /^\/cursors\/([^/]+)$/.exec(path);
  if (cursorMatch) {
    if (!options.cursorStore) {
      return {
        status: 501,
        body: { error: "Cursor store is not configured" },
      };
    }
    const stream = decodeSegment(cursorMatch[1] as string);

    if (request.method === "GET") {
      const cursor = await options.cursorStore.get(stream);
      if (!cursor) {
        throw new HttpRequestError(
          404,
          `Indexer cursor ${stream} was not found`,
        );
      }
      return { status: 200, body: { cursor } };
    }

    if (request.method === "PUT") {
      const cursor = requireCursor(
        requireObject(await readJson(request, maxBodyBytes)),
      );
      if (cursor.stream !== stream) {
        throw new HttpRequestError(400, "stream must match the request path");
      }
      await options.cursorStore.put(cursor);
      return { status: 204, noContent: true };
    }

    if (request.method === "DELETE") {
      await options.cursorStore.delete(stream);
      return { status: 204, noContent: true };
    }

    return { status: 405, body: { error: "Method not allowed" } };
  }

  return { status: 404, body: { error: "Not found" } };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: StoreServerOptions,
  requestCache: RequestIdCache,
): Promise<void> {
  const path = requestPath(request);

  if (path === "/health") {
    if (request.method !== "GET") {
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (
    options.token !== undefined &&
    request.headers.authorization !== `Bearer ${options.token}`
  ) {
    sendJson(response, 401, { error: "Unauthorized" });
    return;
  }

  const requestId = isMutatingMethod(request.method)
    ? extractRequestId(request)
    : undefined;

  if (requestId === undefined) {
    const result = await executeRoute(request, path, options);
    sendResult(response, result);
    return;
  }

  const cacheKey = `${request.method}:${path}:${requestId}`;
  const cached = requestCache.getCompleted(cacheKey);
  if (cached) {
    sendResult(response, cached);
    return;
  }

  const pending = requestCache.getInFlight(cacheKey);
  if (pending) {
    const result = await pending;
    sendResult(response, result);
    return;
  }

  if (path === "/inbox") {
    if (!options.inboxStore) {
      sendJson(response, 501, {
        error: "Event inbox store is not configured",
      });
      return;
    }
    if (request.method === "GET") {
      const events = await options.inboxStore.list();
      sendJson(response, 200, {
        events: events.map((entry) => serializeInboxEvent(entry)),
      });
      return;
    }
    methodNotAllowed(response);
    return;
  }

  const inboxMatch = /^\/inbox\/([^/]+)$/.exec(path);
  if (inboxMatch) {
    if (!options.inboxStore) {
      sendJson(response, 501, {
        error: "Event inbox store is not configured",
      });
      return;
    }
    const eventId = decodeSegment(inboxMatch[1] as string);

    if (request.method === "GET") {
      const entry = await options.inboxStore.get(eventId);
      if (!entry) {
        throw new InboxEventNotFoundError(eventId);
      }
      sendJson(response, 200, { event: serializeInboxEvent(entry) });
      return;
    }

    if (request.method === "PUT") {
      const entry = deserializeInboxEvent(
        requireObject(await readJson(request, maxBodyBytes)),
      );
      if (entry.id !== eventId) {
        throw new HttpRequestError(400, "id must match the request path");
      }
      const created = await options.inboxStore.put(entry);
      sendJson(response, 200, { created });
      return;
    }

    if (request.method === "DELETE") {
      await options.inboxStore.delete(eventId);
      sendNoContent(response);
      return;
    }

    methodNotAllowed(response);
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

export function createStoreServer(options: StoreServerOptions): StoreServer {
  const authGuard =
    options.token !== undefined
      ? new BearerAuthGuard(options.token, options.auth, options.logger)
      : undefined;
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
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

  const server = createServer((request, response) => {
    const startedAt = Date.now();
    const method = request.method ?? "GET";
    const route = routeFor(requestPath(request));

    const observe = () => {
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
      options.onRequest?.({ method, route, status, durationMs });
    };

    void handle(
      request,
      response,
      options,
      broadcaster,
      readiness,
      authGuard,
    ).then(observe, (error) => {
      const traceHeader =
        request.headers["x-trace-id"] ?? request.headers["x-request-id"];
      const traceId = Array.isArray(traceHeader) ? traceHeader[0] : traceHeader;
      reportUnexpectedError(options.errorReporter, error, {
        component: "store-server",
        phase: route,
        traceId,
        extra: { method, route },
      });
      if (response.headersSent) {
        response.destroy();
        observe();
      },
    );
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
