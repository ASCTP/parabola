import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { TransferRecord, TransferStore } from "./execution/contracts.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "./execution/errors.js";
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
  IndexerCursorError,
  InvalidIndexerCursorError,
} from "./indexer/errors.js";
import type { SettlementMetrics } from "./observability.js";
import { STORE_REQUEST_ID_HEADER } from "./store-http.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8788;
const DEFAULT_REQUEST_ID_TTL_MS = 60_000;
const DEFAULT_MAX_CACHED_REQUEST_IDS = 10_000;

export interface StoreServerOptions {
  transferStore: TransferStore;
  cursorStore?: IndexerCursorStore;
  host?: string;
  port?: number;
  token?: string;
  maxBodyBytes?: number;
  requestIdTtlMs?: number;
  maxCachedRequestIds?: number;
  now?: () => number;
  metrics?: SettlementMetrics;
  onRequest?: (event: StoreRequestEvent) => void;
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
  if (error instanceof TransferNotFoundError) {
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
    error instanceof InvalidIdempotencyKeyError ||
    error instanceof InvalidIndexerCursorError ||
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
  if (path === "/health" || path === "/transfers") {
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
  return "unknown";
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
  return {
    ...body,
    idempotencyKey,
    createdAt,
    updatedAt,
  } as TransferRecord;
}

function requireCursor(body: Record<string, unknown>): IndexerCursor {
  return {
    stream: requiredString(body, "stream"),
    blockNumber: requiredBigInt(body, "blockNumber"),
    blockHash: requiredString(body, "blockHash") as IndexerCursor["blockHash"],
    updatedAt: requiredNumber(body, "updatedAt"),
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
): Promise<StoreRouteResult> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  if (path === "/transfers") {
    if (request.method === "GET") {
      return {
        status: 200,
        body: { transfers: await options.transferStore.list() },
      };
    }
    if (request.method === "POST") {
      const record = requireTransferRecord(
        requireObject(await readJson(request, maxBodyBytes)),
      );
      const created = await options.transferStore.create(record);
      return { status: 200, body: { created } };
    }
    return { status: 405, body: { error: "Method not allowed" } };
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
      await options.transferStore.put(record);
      return { status: 204, noContent: true };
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

  const result = await requestCache.track(cacheKey, () =>
    executeRoute(request, path, options),
  );
  sendResult(response, result);
}

export function createStoreServer(options: StoreServerOptions): StoreServer {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const requestIdTtlMs = options.requestIdTtlMs ?? DEFAULT_REQUEST_ID_TTL_MS;
  const maxCachedRequestIds =
    options.maxCachedRequestIds ?? DEFAULT_MAX_CACHED_REQUEST_IDS;
  if (!Number.isInteger(requestIdTtlMs) || requestIdTtlMs <= 0) {
    throw new RangeError("requestIdTtlMs must be a positive integer");
  }
  if (!Number.isInteger(maxCachedRequestIds) || maxCachedRequestIds <= 0) {
    throw new RangeError("maxCachedRequestIds must be a positive integer");
  }
  const requestCache = new RequestIdCache(
    requestIdTtlMs,
    maxCachedRequestIds,
    options.now ?? Date.now,
  );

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

    void handle(request, response, options, requestCache).then(
      observe,
      (error) => {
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
