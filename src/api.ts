import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  type AuditFilter,
  type AuditLog,
  type AuditOutcome,
  type AuditPage,
  defaultCliActor,
} from "./execution/audit.js";
import type { TransferStore } from "./execution/contracts.js";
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
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "./execution/errors.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import {
  IndexerCursorError,
  InvalidIndexerRangeError,
  InvalidLedgerRangeError,
} from "./indexer/errors.js";
import {
  registerLogSecret,
  type SettlementLogger,
  type SettlementMetrics,
  transferTraceId,
} from "./observability.js";
import { createSettlementRuntime, type SettlementRuntime } from "./runtime.js";
import type { Network } from "./types.js";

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
  auditLog?: AuditLog;
  resolveActor?: (request: IncomingMessage) => string | undefined;
  runtime?: ApiRuntime;
  host?: string;
  port?: number;
  token?: string;
  maxBodyBytes?: number;
  metrics?: SettlementMetrics;
  logger?: SettlementLogger;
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
    path === "/transfers" ||
    path === "/audit" ||
    path === "/audit/verify"
  ) {
    return path;
  }
  if (/^\/transfers\/[^/]+$/.test(path)) {
    return "/transfers/:idempotencyKey";
  }
  if (/^\/transfers\/[^/]+\/reconcile$/.test(path)) {
    return "/transfers/:idempotencyKey/reconcile";
  }
  if (/^\/index\/(arc|stellar)\/(burns|mints)$/.test(path)) {
    return "/index/:chain/:kind";
  }
  if (/^\/sync\/(arc|stellar)\/(burns|mints)$/.test(path)) {
    return "/sync/:chain/:kind";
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

function resolveRequestActor(
  request: IncomingMessage,
  options: ApiServerOptions,
): string {
  const custom = options.resolveActor?.(request);
  if (custom && custom.trim() !== "") {
    return custom.trim();
  }
  if (options.token !== undefined) {
    return "api:token";
  }
  return defaultCliActor();
}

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

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: ApiServerOptions,
  runtime: ApiRuntime,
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

  if (path === "/transfers") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    sendJson(response, 200, { transfers: await options.store.list() });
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
    if (options.auditLog) {
      await options.auditLog.append({
        action: "transfer.reconcile",
        actor: resolveRequestActor(request, options),
        target: idempotencyKey,
        outcome: "ok",
        details: {
          changed: outcome.changed,
          phase: outcome.record.phase,
          burnTxHash: optionalString(body, "burnTxHash"),
          attestationHash: optionalString(body, "attestationHash"),
          mintTxHash: optionalString(body, "mintTxHash"),
        },
      });
    }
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
      };
      const summary =
        kind === "burns"
          ? await runtime.indexArcBurns(indexOptions)
          : await runtime.indexArcMints(indexOptions);
      if (options.auditLog) {
        await options.auditLog.append({
          action: "index.run",
          actor: resolveRequestActor(request, options),
          target: `arc:${indexOptions.network}:${kind}`,
          outcome: "ok",
          details: {
            chain,
            kind,
            network: indexOptions.network,
            reconciled: summary.reconciled.length,
            unmatched: summary.unmatched.length,
            skipped: summary.skipped.length,
          },
        });
      }
      sendJson(response, 200, { summary });
      return;
    }

    const indexOptions = {
      network: requiredNetwork(body),
      startLedger: requiredNumber(body, "startLedger"),
      endLedger: requiredNumber(body, "endLedger"),
      rpcUrl: optionalString(body, "rpcUrl"),
    };
    const summary =
      kind === "burns"
        ? await runtime.indexStellarBurns(indexOptions)
        : await runtime.indexStellarMints(indexOptions);
    if (options.auditLog) {
      await options.auditLog.append({
        action: "index.run",
        actor: resolveRequestActor(request, options),
        target: `stellar:${indexOptions.network}:${kind}`,
        outcome: "ok",
        details: {
          chain,
          kind,
          network: indexOptions.network,
          reconciled: summary.reconciled.length,
          unmatched: summary.unmatched.length,
          skipped: summary.skipped.length,
        },
      });
    }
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
      };
      const result =
        kind === "burns"
          ? await runtime.syncArcBurns(syncOptions)
          : await runtime.syncArcMints(syncOptions);
      if (options.auditLog) {
        await options.auditLog.append({
          action: "cursor.sync",
          actor: resolveRequestActor(request, options),
          target: result.cursor?.stream ?? `arc:${syncOptions.network}:${kind}`,
          outcome: "ok",
          details: {
            chain,
            kind,
            network: syncOptions.network,
            rewound: result.rewound,
          },
        });
      }
      sendJson(response, 200, { result });
      return;
    }

    const syncOptions = {
      network: requiredNetwork(body),
      startLedger: requiredNumber(body, "startLedger"),
      rpcUrl: optionalString(body, "rpcUrl"),
      stream: optionalString(body, "stream"),
      cursorStore: options.cursorStore,
    };
    const result =
      kind === "burns"
        ? await runtime.syncStellarBurns(syncOptions)
        : await runtime.syncStellarMints(syncOptions);
    if (options.auditLog) {
      await options.auditLog.append({
        action: "cursor.sync",
        actor: resolveRequestActor(request, options),
        target:
          result.cursor?.stream ?? `stellar:${syncOptions.network}:${kind}`,
        outcome: "ok",
        details: {
          chain,
          kind,
          network: syncOptions.network,
          rewound: false,
        },
      });
    }
    sendJson(response, 200, { result });
    return;
  }

  if (path === "/audit/verify") {
    if (!options.auditLog) {
      sendJson(response, 501, { error: "Audit log is not configured" });
      return;
    }
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    sendJson(response, 200, await options.auditLog.verify());
    return;
  }

  if (path === "/audit") {
    if (!options.auditLog) {
      sendJson(response, 501, { error: "Audit log is not configured" });
      return;
    }
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const { filter, page } = parseAuditQuery(url);
    sendJson(response, 200, await options.auditLog.list(filter, page));
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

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
  const runtime = options.runtime ?? createSettlementRuntime(options.store);
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const unregisterSecret = registerLogSecret(options.token);

  const server = createServer((request, response) => {
    const startedAt = Date.now();
    const method = request.method ?? "GET";
    const path = requestPath(request);
    const route = routeFor(path);
    const transferKey = transferKeyFromPath(path);
    const traceId = transferKey
      ? transferTraceId(transferKey)
      : headerTraceId(request);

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

    void handle(request, response, options, runtime).then(
      () => observe(),
      (error) => {
        if (response.headersSent) {
          response.destroy();
          observe(error);
          return;
        }
        sendJson(response, statusFor(error), { error: messageFor(error) });
        observe(error);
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
      unregisterSecret();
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
