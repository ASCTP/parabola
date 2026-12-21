import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  reportUnexpectedError,
  type ErrorReporter,
} from "./error-reporting.js";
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
import type { SettlementLogger, SettlementMetrics } from "./observability.js";
import { buildOpenApiDocument, type OpenApiDocument } from "./openapi.js";
import { createSettlementRuntime, type SettlementRuntime } from "./runtime.js";
import type {
  ChainId,
  Network,
  SimulateTransferParams,
  TransferSpeed,
} from "./types.js";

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

export type ApiScope =
  | "*"
  | "transfers:read"
  | "transfers:write"
  | "indexer:write"
  | "webhooks:read"
  | "webhooks:write";

export interface ApiTokenConfig {
  token: string;
  scopes: readonly ApiScope[];
  subject?: string;
}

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
  webhookEndpointStore?: WebhookEndpointStore;
  webhookDeliveryStore?: WebhookDeliveryStore;
  webhookHttp?: WebhookFetch;
  allowUnsafeWebhookUrls?: boolean;
  runtime?: ApiRuntime;
  host?: string;
  port?: number;
  token?: string;
  tokens?: readonly ApiTokenConfig[];
  maxBodyBytes?: number;
  metrics?: SettlementMetrics;
  errorReporter?: ErrorReporter;
  onRequest?: (event: ApiRequestEvent) => void;
  onAudit?: (entry: AuditEntry) => void;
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
    error instanceof WebhookEndpointNotFoundError ||
    error instanceof WebhookDeliveryNotFoundError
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
    error instanceof InvalidIndexerRangeError ||
    error instanceof InvalidLedgerRangeError ||
    error instanceof WebhookConfigurationError ||
    error instanceof InvalidWebhookEventError ||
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
  if (path === "/health" || path === "/transfers" || path === "/simulate") {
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
  if (/^\/webhooks\/endpoints\/[^/]+$/.test(path)) {
    return "/webhooks/endpoints/:id";
  }
  if (/^\/webhooks\/endpoints\/[^/]+\/enable$/.test(path)) {
    return "/webhooks/endpoints/:id/enable";
  }
  if (/^\/webhooks\/endpoints\/[^/]+\/disable$/.test(path)) {
    return "/webhooks/endpoints/:id/disable";
  }
  if (/^\/webhooks\/endpoints\/[^/]+\/rotate$/.test(path)) {
    return "/webhooks/endpoints/:id/rotate";
  }
  if (/^\/webhooks\/endpoints\/[^/]+\/test$/.test(path)) {
    return "/webhooks/endpoints/:id/test";
  }
  if (/^\/webhooks\/endpoints\/[^/]+\/redeliver$/.test(path)) {
    return "/webhooks/endpoints/:id/redeliver";
  }
  if (/^\/webhooks\/deliveries\/[^/]+\/redeliver$/.test(path)) {
    return "/webhooks/deliveries/:id/redeliver";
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

interface AuthPrincipal {
  scopes: readonly ApiScope[];
  subject?: string;
}

function authenticate(
  request: IncomingMessage,
  options: ApiServerOptions,
): AuthPrincipal | undefined {
  const configuredTokens: ApiTokenConfig[] = [];
  if (options.token !== undefined) {
    configuredTokens.push({
      token: options.token,
      scopes: ["*"],
      subject: "default",
    });
  }
  if (options.tokens !== undefined) {
    configuredTokens.push(...options.tokens);
  }
  if (configuredTokens.length === 0) {
    return { scopes: ["*"] };
  }
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return undefined;
  }
  const presented = authHeader.slice("Bearer ".length);
  const matched = configuredTokens.find((entry) => entry.token === presented);
  if (!matched) {
    return undefined;
  }
  return {
    scopes: matched.scopes,
    subject: matched.subject,
  };
}

function requireScope(principal: AuthPrincipal, scope: ApiScope): void {
  if (principal.scopes.includes("*") || principal.scopes.includes(scope)) {
    return;
  }
  throw new HttpRequestError(403, `Missing required scope: ${scope}`);
}

function emitAudit(
  options: ApiServerOptions,
  principal: AuthPrincipal,
  request: IncomingMessage,
  path: string,
  action: string,
  resource: string,
  resourceId?: string,
  details?: Record<string, unknown>,
): void {
  const entry: AuditEntry = {
    timestamp: Date.now(),
    action,
    resource,
    ...(resourceId !== undefined ? { resourceId } : {}),
    ...(principal.subject !== undefined ? { actor: principal.subject } : {}),
    method: request.method ?? "POST",
    route: routeFor(path),
    ...(details !== undefined ? { details } : {}),
  };
  options.onAudit?.(entry);
  options.logger?.log({
    level: "info",
    event: `audit.${action}`,
    timestamp: entry.timestamp,
    fields: {
      resource: entry.resource,
      ...(entry.resourceId !== undefined
        ? { resourceId: entry.resourceId }
        : {}),
      ...(entry.actor !== undefined ? { actor: entry.actor } : {}),
      method: entry.method,
      route: entry.route,
      ...(entry.details !== undefined ? entry.details : {}),
    },
  });
}

function optionalEvents(body: Record<string, unknown>): string[] | undefined {
  const value = body.events;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    throw new HttpRequestError(
      400,
      "events must be an array of non-empty strings",
    );
  }
  return [...value];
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

async function readOptionalJsonObject(
  request: IncomingMessage,
  maxBodyBytes: number,
): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"];
  if (!contentType) {
    return {};
  }
  return requireObject(await readJson(request, maxBodyBytes));
}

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
  if (!options.webhookEndpointStore || !options.webhookDeliveryStore) {
    throw new HttpRequestError(501, "Webhook stores are not configured");
  }
  return new WebhookDispatcher({
    endpointStore: options.webhookEndpointStore,
    store: options.webhookDeliveryStore,
    http: options.webhookHttp,
    metrics: options.metrics,
    logger: options.logger,
  });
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

  if (path === "/openapi.json") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    sendJson(response, 200, buildOpenApiDocument());
    return;
  }

  const principal = authenticate(request, options);
  if (!principal) {
    sendJson(response, 401, { error: "Unauthorized" });
    return;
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

  if (path === "/transfers") {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    requireScope(principal, "transfers:read");
    sendJson(response, 200, { transfers: await options.store.list() });
    return;
  }

  const transferMatch = /^\/transfers\/([^/]+)$/.exec(path);
  if (transferMatch) {
    if (request.method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    requireScope(principal, "transfers:read");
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
    requireScope(principal, "transfers:write");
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
    requireScope(principal, "indexer:write");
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
    sendJson(response, 200, { summary });
    return;
  }

  const syncMatch = /^\/sync\/(arc|stellar)\/(burns|mints)$/.exec(path);
  if (syncMatch) {
    if (request.method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    requireScope(principal, "indexer:write");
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
    sendJson(response, 200, { result });
    return;
  }

  if (path === "/webhooks/endpoints") {
    if (request.method === "GET") {
      requireScope(principal, "webhooks:read");
      const manager = requireWebhookManager(options);
      const endpoints = (await manager.list()).map(maskWebhookEndpoint);
      sendJson(response, 200, { endpoints });
      return;
    }
    if (request.method === "POST") {
      requireScope(principal, "webhooks:write");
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
      requireScope(principal, "webhooks:read");
      const manager = requireWebhookManager(options);
      const endpoint = await manager.get(id);
      if (!endpoint) {
        throw new WebhookEndpointNotFoundError(id);
      }
      sendJson(response, 200, { endpoint: maskWebhookEndpoint(endpoint) });
      return;
    }
    if (request.method === "PATCH") {
      requireScope(principal, "webhooks:write");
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
      requireScope(principal, "webhooks:write");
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
    requireScope(principal, "webhooks:write");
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
    requireScope(principal, "webhooks:write");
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
    requireScope(principal, "webhooks:write");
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
    requireScope(principal, "webhooks:write");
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
    requireScope(principal, "webhooks:read");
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
    requireScope(principal, "webhooks:write");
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

export { buildOpenApiDocument, type OpenApiDocument };

export {
  createStoreServer,
  type StoreAddress,
  type StoreRequestEvent,
  type StoreServer,
  type StoreServerOptions,
} from "./store-server.js";

export function createApiServer(options: ApiServerOptions): ApiServer {
  const runtime =
    options.runtime ??
    createSettlementRuntime(options.store, {
      errorReporter: options.errorReporter,
    });
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;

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

    void handle(request, response, options, runtime).then(observe, (error) => {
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
