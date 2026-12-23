import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  TransferError,
  type Network,
  type TransferParams,
  type TransferSpeed,
} from "@asctp/parabola";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
  transferLogFields,
  type TransferRecord,
  type TransferStore,
} from "@asctp/parabola/execution";
import { IndexerCursorError } from "@asctp/parabola/indexer";
import type { SettlementLogger } from "@asctp/parabola/observability";
import type { SettlementRuntime } from "@asctp/parabola/runtime";
import {
  InvalidWebhookEventError,
  WebhookConfigurationError,
  WebhookDeliveryNotFoundError,
  WebhookDeliveryStateError,
  type WebhookDispatcher,
  WebhookEndpointConflictError,
  type WebhookEndpointManager,
  WebhookEndpointNotFoundError,
  transferWebhookEvent,
} from "@asctp/parabola/webhooks";
import { JwtAuthError, type JwtVerifier } from "./auth.js";
import type { PrometheusMetrics } from "./metrics.js";
import type { SecretBackedSigners } from "./signers.js";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

export class ServiceHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ServiceHttpError";
  }
}

export interface ServiceApiOptions {
  store: TransferStore;
  runtime: SettlementRuntime;
  signers: SecretBackedSigners;
  dispatcher: WebhookDispatcher;
  endpoints: WebhookEndpointManager;
  metrics: PrometheusMetrics;
  jwt: JwtVerifier;
  network: Network;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  logger?: SettlementLogger;
}

export interface ServiceAddress {
  host: string;
  port: number;
  url: string;
}

export interface ServiceApi {
  readonly server: Server;
  listen(): Promise<ServiceAddress>;
  close(): Promise<void>;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body?: unknown,
): void {
  if (body === undefined) {
    response.writeHead(status);
    response.end();
    return;
  }
  const payload = JSON.stringify(body, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

async function readJsonObject(
  request: IncomingMessage,
  maxBodyBytes: number,
): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.includes("application/json")) {
    throw new ServiceHttpError(415, "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) {
      throw new ServiceHttpError(413, "Request body is too large");
    }
    chunks.push(buffer);
  }
  if (size === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ServiceHttpError(400, "Request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ServiceHttpError(400, "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function requiredString(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ServiceHttpError(400, `${name} must be a non-empty string`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = body[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ServiceHttpError(400, `${name} must be a non-empty string`);
  }
  return value;
}

function statusFor(error: unknown): number {
  if (error instanceof ServiceHttpError) {
    return error.status;
  }
  if (error instanceof JwtAuthError) {
    return 401;
  }
  if (error instanceof TransferError) {
    return 502;
  }
  if (error instanceof TransferNotFoundError) {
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
    error instanceof WebhookEndpointNotFoundError ||
    error instanceof WebhookDeliveryNotFoundError
  ) {
    return 404;
  }
  if (
    error instanceof TransferEvidenceError ||
    error instanceof InvalidIdempotencyKeyError ||
    error instanceof InvalidWebhookEventError ||
    error instanceof WebhookConfigurationError ||
    error instanceof RangeError
  ) {
    return 400;
  }
  return 500;
}

function messageFor(error: unknown): string {
  if (error instanceof ServiceHttpError) {
    return error.message;
  }
  const status = statusFor(error);
  if (status === 401) {
    return "Unauthorized";
  }
  if (status === 404) {
    return "Not found";
  }
  if (status === 400) {
    return "Invalid request";
  }
  return "Internal server error";
}

function routeFor(path: string): string {
  if (
    path === "/health" ||
    path === "/metrics" ||
    path === "/transfers" ||
    path === "/webhooks/endpoints"
  ) {
    return path;
  }
  if (/^\/transfers\/[^/]+$/.test(path)) {
    return "/transfers/:idempotencyKey";
  }
  if (/^\/transfers\/[^/]+\/reconcile$/.test(path)) {
    return "/transfers/:idempotencyKey/reconcile";
  }
  if (/^\/webhooks\/endpoints\/[^/]+$/.test(path)) {
    return "/webhooks/endpoints/:id";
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
    throw new ServiceHttpError(400, "Invalid path encoding");
  }
}

function eventIdFor(record: TransferRecord): string {
  return `${record.idempotencyKey}:${record.phase}:${
    record.mintTxHash ?? record.burnTxHash ?? record.error ?? ""
  }`;
}

interface TransferRequest {
  from: "arc" | "stellar";
  to: "arc" | "stellar";
  amount: string;
  recipient: string;
  speed: TransferSpeed;
  idempotencyKey: string;
}

function parseTransferRequest(
  request: IncomingMessage,
  body: Record<string, unknown>,
  network: Network,
): TransferRequest {
  const from = requiredString(body, "from");
  const to = requiredString(body, "to");
  if (from !== "arc" && from !== "stellar") {
    throw new ServiceHttpError(400, "from must be arc or stellar");
  }
  if (to !== "arc" && to !== "stellar") {
    throw new ServiceHttpError(400, "to must be arc or stellar");
  }
  if (from === to) {
    throw new ServiceHttpError(400, "from and to must be different chains");
  }
  const requestedNetwork = optionalString(body, "network");
  if (requestedNetwork !== undefined && requestedNetwork !== network) {
    throw new ServiceHttpError(
      400,
      `network must match the service network ${network}`,
    );
  }
  const speed = optionalString(body, "speed") ?? "standard";
  if (speed !== "standard" && speed !== "fast") {
    throw new ServiceHttpError(400, "speed must be standard or fast");
  }
  const headerKey = headerValue(request.headers["idempotency-key"]);
  const bodyKey = optionalString(body, "idempotencyKey");
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new ServiceHttpError(
      400,
      "Idempotency-Key header and idempotencyKey body field disagree",
    );
  }
  const idempotencyKey = headerKey ?? bodyKey;
  if (!idempotencyKey) {
    throw new ServiceHttpError(
      400,
      "Idempotency-Key header or idempotencyKey body field is required",
    );
  }
  return {
    from,
    to,
    amount: requiredString(body, "amount"),
    recipient: requiredString(body, "recipient"),
    speed,
    idempotencyKey,
  };
}

async function buildTransferParams(
  input: TransferRequest,
  signers: SecretBackedSigners,
  network: Network,
): Promise<TransferParams> {
  const arc = await signers.arc();
  const stellar = await signers.stellar();
  if (input.from === "arc" && input.to === "stellar") {
    return {
      from: "arc",
      to: "stellar",
      amount: input.amount,
      recipient: input.recipient,
      speed: input.speed,
      network,
      signer: arc,
      options: { destinationSigner: stellar },
    };
  }
  return {
    from: "stellar",
    to: "arc",
    amount: input.amount,
    recipient: input.recipient,
    speed: input.speed,
    network,
    signer: stellar,
    options: { destinationSigner: arc },
  };
}

function authenticate(
  request: IncomingMessage,
  jwt: JwtVerifier,
  scope?: string,
): void {
  const authorization = headerValue(request.headers.authorization);
  if (!authorization?.startsWith("Bearer ")) {
    throw new ServiceHttpError(401, "Missing bearer token");
  }
  const token = authorization.slice("Bearer ".length).trim();
  if (token === "") {
    throw new ServiceHttpError(401, "Missing bearer token");
  }
  const caller = jwt.verify(token);
  if (
    scope !== undefined &&
    !caller.scopes.includes(scope) &&
    !caller.scopes.includes("*")
  ) {
    throw new ServiceHttpError(403, `Missing required scope ${scope}`);
  }
}

async function publish(
  dispatcher: WebhookDispatcher,
  record: TransferRecord,
): Promise<void> {
  await dispatcher.enqueue(
    transferWebhookEvent(record, { id: eventIdFor(record) }),
  );
  await dispatcher.dispatchDue();
}

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "Method not allowed" });
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: ServiceApiOptions,
): Promise<void> {
  const path = requestPath(request);
  const method = request.method ?? "GET";
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  if (path === "/health") {
    if (method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (path === "/metrics") {
    if (method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    const body = options.metrics.render();
    response.writeHead(200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "content-length": Buffer.byteLength(body),
    });
    response.end(body);
    return;
  }

  if (path === "/transfers") {
    if (method === "GET") {
      authenticate(request, options.jwt, "transfers:read");
      sendJson(response, 200, { transfers: await options.store.list() });
      return;
    }
    if (method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    authenticate(request, options.jwt, "transfers:write");
    const body = await readJsonObject(request, maxBodyBytes);
    const input = parseTransferRequest(request, body, options.network);
    const params = await buildTransferParams(
      input,
      options.signers,
      options.network,
    );
    try {
      const outcome = await options.runtime.execute(params, {
        idempotencyKey: input.idempotencyKey,
      });
      await publish(options.dispatcher, outcome.record);
      options.metrics.counter("parabola_service_transfers_total", 1, {
        outcome: outcome.record.phase,
      });
      sendJson(response, 200, {
        transfer: outcome.record,
        result: outcome.result,
      });
    } catch (error) {
      const record = await options.store
        .get(input.idempotencyKey)
        .catch(() => undefined);
      if (record) {
        await publish(options.dispatcher, record);
      }
      options.metrics.counter("parabola_service_transfers_total", 1, {
        outcome: record?.phase ?? "error",
      });
      if (error instanceof TransferError) {
        sendJson(response, 502, {
          error: error.message,
          burnTxHash: error.burnTxHash,
          retryable: error.code === "ATTESTATION_NOT_READY",
        });
        options.logger?.log({
          level: "error",
          component: "service",
          event: "transfer.failed",
          message: "Transfer failed after the burn",
          ...transferLogFields(
            record ?? { idempotencyKey: input.idempotencyKey },
          ),
          context: { burnTxHash: error.burnTxHash },
        });
        return;
      }
      throw error;
    }
    return;
  }

  const transferMatch = /^\/transfers\/([^/]+)$/.exec(path);
  if (transferMatch) {
    if (method !== "GET") {
      methodNotAllowed(response);
      return;
    }
    authenticate(request, options.jwt, "transfers:read");
    const idempotencyKey = decodeSegment(transferMatch[1] as string);
    const record = await options.store.get(idempotencyKey);
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    sendJson(response, 200, { transfer: record });
    return;
  }

  const reconcileMatch = /^\/transfers\/([^/]+)\/reconcile$/.exec(path);
  if (reconcileMatch) {
    if (method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    authenticate(request, options.jwt, "transfers:write");
    const idempotencyKey = decodeSegment(reconcileMatch[1] as string);
    const body = await readJsonObject(request, maxBodyBytes);
    const outcome = await options.runtime.reconcile({
      idempotencyKey,
      evidence: {
        burnTxHash: optionalString(body, "burnTxHash"),
        attestationHash: optionalString(body, "attestationHash"),
        mintTxHash: optionalString(body, "mintTxHash"),
      },
    });
    await publish(options.dispatcher, outcome.record);
    sendJson(response, 200, outcome);
    return;
  }

  if (path === "/webhooks/endpoints") {
    authenticate(request, options.jwt, "webhooks:manage");
    if (method === "GET") {
      sendJson(response, 200, { endpoints: await options.endpoints.list() });
      return;
    }
    if (method !== "POST") {
      methodNotAllowed(response);
      return;
    }
    const body = await readJsonObject(request, maxBodyBytes);
    const events = body.events;
    if (
      events !== undefined &&
      (!Array.isArray(events) ||
        !events.every((entry) => typeof entry === "string"))
    ) {
      throw new ServiceHttpError(400, "events must be an array of strings");
    }
    const enabled = body.enabled;
    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw new ServiceHttpError(400, "enabled must be a boolean");
    }
    const created = await options.endpoints.create({
      id: requiredString(body, "id"),
      url: requiredString(body, "url"),
      secret: requiredString(body, "secret"),
      events: events as string[] | undefined,
      enabled: enabled as boolean | undefined,
    });
    sendJson(response, 201, { endpoint: created });
    return;
  }

  const endpointMatch = /^\/webhooks\/endpoints\/([^/]+)$/.exec(path);
  if (endpointMatch) {
    if (method !== "DELETE") {
      methodNotAllowed(response);
      return;
    }
    authenticate(request, options.jwt, "webhooks:manage");
    const id = decodeSegment(endpointMatch[1] as string);
    await options.endpoints.remove(id);
    sendJson(response, 204);
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

export function createServiceApi(options: ServiceApiOptions): ServiceApi {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const server = createServer((request, response) => {
    const startedAt = Date.now();
    const method = request.method ?? "GET";
    const route = routeFor(requestPath(request));
    const observe = () => {
      const status = response.statusCode;
      const durationMs = Date.now() - startedAt;
      options.metrics.counter("parabola_api_requests_total", 1, {
        method,
        route,
        status: String(status),
      });
      options.metrics.histogram(
        "parabola_api_request_duration_ms",
        durationMs,
        {
          method,
          route,
          status: String(status),
        },
      );
    };
    void handle(request, response, options).then(observe, (error) => {
      if (response.headersSent) {
        response.destroy();
        observe();
        return;
      }
      const status = statusFor(error);
      if (status === 401) {
        response.setHeader("www-authenticate", "Bearer");
      }
      sendJson(response, status, { error: messageFor(error) });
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
            reject(new Error("Service API did not expose a TCP address"));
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
