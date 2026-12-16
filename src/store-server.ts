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
  InvalidIndexerCursorError,
} from "./indexer/errors.js";
import type { SettlementMetrics } from "./observability.js";
import {
  createStoreOpenApiDocument,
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

export interface StoreServerOptions {
  transferStore: TransferStore;
  cursorStore?: IndexerCursorStore;
  host?: string;
  port?: number;
  token?: string;
  maxBodyBytes?: number;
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

interface StoreHandlerContext {
  request: IncomingMessage;
  response: ServerResponse;
  options: StoreServerOptions;
  params: Record<string, string>;
  maxBodyBytes: number;
}

type StoreRouteHandler = (context: StoreHandlerContext) => Promise<void>;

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

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "Method not allowed" });
}

function sendNoContent(response: ServerResponse): void {
  response.writeHead(204);
  response.end();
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
  async storeListTransfers({ response, options }) {
    sendJson(response, 200, {
      transfers: await options.transferStore.list(),
    });
  },
  async storeCreateTransfer({ request, response, options, maxBodyBytes }) {
    const record = parseTransferRecordRequest(
      await readJson(request, maxBodyBytes),
    );
    const created = await options.transferStore.create(record);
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
  async storePutTransfer({ request, response, options, params, maxBodyBytes }) {
    const idempotencyKey = params.idempotencyKey as string;
    const record = parseTransferRecordRequest(
      await readJson(request, maxBodyBytes),
    );
    if (record.idempotencyKey !== idempotencyKey) {
      throw new HttpRequestError(
        400,
        "idempotencyKey must match the request path",
      );
    }
    await options.transferStore.put(record);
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
    const cursor = parseIndexerCursorRequest(
      await readJson(request, maxBodyBytes),
    );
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
};

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: StoreServerOptions,
): Promise<void> {
  const path = requestPath(request);
  const method = request.method ?? "GET";
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const matched = matchRouteTable(STORE_ROUTE_TABLE, path, method);

  if (matched.status === "matched" && !matched.route.authenticated) {
    await STORE_HANDLERS[matched.route.operation.operationId]({
      request,
      response,
      options,
      params: matched.params,
      maxBodyBytes,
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

  await STORE_HANDLERS[matched.route.operation.operationId]({
    request,
    response,
    options,
    params: matched.params,
    maxBodyBytes,
  });
}

export { STORE_ROUTES };

export function createStoreServer(options: StoreServerOptions): StoreServer {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;

  const server = createServer((request, response) => {
    const startedAt = Date.now();
    const method = request.method ?? "GET";
    const route = metricRouteFor(STORE_ROUTE_TABLE, requestPath(request));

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

    void handle(request, response, options).then(observe, (error) => {
      if (response.headersSent) {
        response.destroy();
        observe();
        return;
      }
      sendJson(response, statusFor(error), {
        error: messageFor(error),
      });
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
