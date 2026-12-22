import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type {
  TransferDurationQuery,
  TransferRecord,
  TransferStore,
} from "./execution/contracts.js";
import { extractRecentDurations } from "./execution/record.js";
import {
  reportUnexpectedError,
  type ErrorReporter,
} from "./error-reporting.js";
import {
  parseTransferRequest,
  queryTransferStore,
} from "./execution/query.js";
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

export interface StoreServerOptions {
  transferStore: TransferStore;
  cursorStore?: IndexerCursorStore;
  inboxStore?: EventInboxStore;
  host?: string;
  port?: number;
  token?: string;
  auth?: AuthOptions;
  maxBodyBytes?: number;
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

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "Method not allowed" });
}

function sendNoContent(response: ServerResponse): void {
  response.writeHead(204);
  response.end();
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

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: StoreServerOptions,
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
      sendJson(response, 200, { created });
      return;
    }
    methodNotAllowed(response);
    return;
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
      methodNotAllowed(response);
      return;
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
      sendJson(response, 200, claim);
      return;
    }

    if (action === "renew") {
      const renewed = await options.transferStore.renew(
        idempotencyKey,
        requiredString(body, "owner"),
        requiredPositiveInteger(body, "leaseMs"),
      );
      sendJson(response, 200, { renewed });
      return;
    }

    await options.transferStore.release(
      idempotencyKey,
      requiredString(body, "owner"),
    );
    sendNoContent(response);
    return;
  }

  const transferMatch = /^\/transfers\/([^/]+)$/.exec(path);
  if (transferMatch) {
    const idempotencyKey = decodeSegment(transferMatch[1] as string);

    if (request.method === "GET") {
      const record = await options.transferStore.get(idempotencyKey);
      if (!record) {
        throw new TransferNotFoundError(idempotencyKey);
      }
      sendJson(response, 200, { transfer: record });
      return;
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
      await options.transferStore.put(record);
      sendNoContent(response);
      return;
    }

    if (request.method === "DELETE") {
      await options.transferStore.delete(idempotencyKey);
      sendNoContent(response);
      return;
    }

    methodNotAllowed(response);
    return;
  }

  const cursorMatch = /^\/cursors\/([^/]+)$/.exec(path);
  if (cursorMatch) {
    if (!options.cursorStore) {
      sendJson(response, 501, {
        error: "Cursor store is not configured",
      });
      return;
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
      sendJson(response, 200, { cursor });
      return;
    }

    if (request.method === "PUT") {
      const cursor = requireCursor(
        requireObject(await readJson(request, maxBodyBytes)),
      );
      if (cursor.stream !== stream) {
        throw new HttpRequestError(400, "stream must match the request path");
      }
      await options.cursorStore.put(cursor);
      sendNoContent(response);
      return;
    }

    if (request.method === "DELETE") {
      await options.cursorStore.delete(stream);
      sendNoContent(response);
      return;
    }

    methodNotAllowed(response);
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

    void handle(request, response, options, readiness, authGuard).then(
      observe,
      (error) => {
        const traceHeader =
          request.headers["x-trace-id"] ?? request.headers["x-request-id"];
        const traceId = Array.isArray(traceHeader)
          ? traceHeader[0]
          : traceHeader;
        reportUnexpectedError(options.errorReporter, error, {
          component: "store-server",
          phase: route,
          traceId,
          extra: { method, route },
        });
        if (response.headersSent) {
          response.destroy();
          observe();
          return;
        }
        sendJson(response, statusFor(error), {
          error: messageFor(error),
        });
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
