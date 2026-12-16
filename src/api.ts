import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { TransferStore } from "./execution/contracts.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "./execution/errors.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  HttpRequestError,
  readJson,
  sendJson,
} from "./http-json.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import {
  IndexerCursorError,
  InvalidIndexerRangeError,
  InvalidLedgerRangeError,
} from "./indexer/errors.js";
import type { SettlementMetrics } from "./observability.js";
import {
  API_ROUTE_TABLE,
  API_ROUTES,
  type ApiOperationId,
  arcIndexRequestSchema,
  arcSyncRequestSchema,
  createApiOpenApiDocument,
  createStoreOpenApiDocument,
  matchRouteTable,
  metricRouteFor,
  type OpenApiDocument,
  reconcileRequestSchema,
  type RouteSignature,
  STORE_ROUTES,
  stellarIndexRequestSchema,
  stellarSyncRequestSchema,
} from "./openapi.js";
import { createSettlementRuntime, type SettlementRuntime } from "./runtime.js";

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
>;

export interface ApiRequestEvent {
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

export interface ApiServerOptions {
  store: TransferStore;
  cursorStore: IndexerCursorStore;
  runtime?: ApiRuntime;
  host?: string;
  port?: number;
  token?: string;
  maxBodyBytes?: number;
  metrics?: SettlementMetrics;
  onRequest?: (event: ApiRequestEvent) => void;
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
  params: Record<string, string>;
  maxBodyBytes: number;
}

type ApiRouteHandler = (context: ApiHandlerContext) => Promise<void>;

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
    error instanceof TransferEvidenceError ||
    error instanceof InvalidIdempotencyKeyError ||
    error instanceof InvalidIndexerRangeError ||
    error instanceof InvalidLedgerRangeError ||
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

export const API_HANDLERS: Readonly<Record<ApiOperationId, ApiRouteHandler>> = {
  async getApiHealth({ response }) {
    sendJson(response, 200, { status: "ok" });
  },
  async getApiOpenApiDocument({ response }) {
    sendJson(response, 200, createApiOpenApiDocument());
  },
  async listTransfers({ response, options }) {
    sendJson(response, 200, { transfers: await options.store.list() });
  },
  async getTransfer({ response, options, params }) {
    const idempotencyKey = params.idempotencyKey as string;
    const record = await options.store.get(idempotencyKey);
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    sendJson(response, 200, { transfer: record });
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
  async indexArcRange({ request, response, runtime, params, maxBodyBytes }) {
    const kind = params.kind as "burns" | "mints";
    const indexOptions = arcIndexRequestSchema.parse(
      await readJson(request, maxBodyBytes),
    );
    const summary =
      kind === "burns"
        ? await runtime.indexArcBurns(indexOptions)
        : await runtime.indexArcMints(indexOptions);
    sendJson(response, 200, { summary });
  },
  async indexStellarRange({
    request,
    response,
    runtime,
    params,
    maxBodyBytes,
  }) {
    const kind = params.kind as "burns" | "mints";
    const indexOptions = stellarIndexRequestSchema.parse(
      await readJson(request, maxBodyBytes),
    );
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
    };
    const result =
      kind === "burns"
        ? await runtime.syncStellarBurns(syncOptions)
        : await runtime.syncStellarMints(syncOptions);
    sendJson(response, 200, { result });
  },
};

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: ApiServerOptions,
  runtime: ApiRuntime,
): Promise<void> {
  const path = requestPath(request);
  const method = request.method ?? "GET";
  const matched = matchRouteTable(API_ROUTE_TABLE, path, method);

  if (matched.status === "matched" && !matched.route.authenticated) {
    await API_HANDLERS[matched.route.operation.operationId]({
      request,
      response,
      options,
      runtime,
      params: matched.params,
      maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    });
    return;
  }
  if (matched.status === "method_not_allowed" && !matched.authenticated) {
    methodNotAllowed(response);
    return;
  }

  if (
    options.token !== undefined &&
    request.headers.authorization !== `Bearer ${options.token}`
  ) {
    sendJson(response, 401, { error: "Unauthorized" });
    return;
  }

  if (matched.status === "method_not_allowed") {
    methodNotAllowed(response);
    return;
  }
  if (matched.status === "not_found") {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  await API_HANDLERS[matched.route.operation.operationId]({
    request,
    response,
    options,
    runtime,
    params: matched.params,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
  });
}

export {
  API_ROUTES,
  createApiOpenApiDocument,
  createStoreOpenApiDocument,
  STORE_ROUTES,
  type OpenApiDocument,
  type RouteSignature,
};
export {
  createStoreServer,
  type StoreAddress,
  type StoreRequestEvent,
  type StoreServer,
  type StoreServerOptions,
} from "./store-server.js";

export function createApiServer(options: ApiServerOptions): ApiServer {
  const runtime = options.runtime ?? createSettlementRuntime(options.store);
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;

  const server = createServer((request, response) => {
    const startedAt = Date.now();
    const method = request.method ?? "GET";
    const route = metricRouteFor(API_ROUTE_TABLE, requestPath(request));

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

    void handle(request, response, options, runtime).then(observe, (error) => {
      if (response.headersSent) {
        response.destroy();
        observe();
        return;
      }
      sendJson(response, statusFor(error), { error: messageFor(error) });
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
