import type { WebhookEvent } from "./contracts.js";
import {
  type WebhookReplayGuard,
  verifyWebhookSignature,
} from "./signature.js";

export const DEFAULT_SIGNATURE_HEADER = "x-parabola-signature";
export const DEFAULT_DELIVERY_ID_HEADER = "x-parabola-delivery-id";

export interface WebhookReceiverContext {
  deliveryId?: string;
  rawBody: string;
}

export type WebhookEventHandler = (
  event: WebhookEvent,
  context: WebhookReceiverContext,
) => Promise<void> | void;

export interface WebhookReceiverOptions {
  /** One secret or an ordered list of secrets (for secret rotation). */
  secret: string | readonly string[];
  /** Application callback invoked for each verified, non-duplicate event. */
  onEvent: WebhookEventHandler;
  /** Signature header name. Default: "x-parabola-signature". */
  signatureHeader?: string;
  /** Delivery ID header name used for replay deduplication. Default: "x-parabola-delivery-id". */
  deliveryIdHeader?: string;
  /** Timestamp tolerance in seconds. Default: 300. */
  toleranceSeconds?: number;
  /** Optional replay guard for deduplicating deliveries. */
  replayGuard?: WebhookReplayGuard;
  /** HTTP status returned for duplicate deliveries. Default: 409. */
  duplicateStatus?: 200 | 409;
  /** Clock override (Unix seconds) for deterministic testing. */
  now?: () => number;
}

export interface WebhookReceiverResult {
  status: number;
  body: Record<string, unknown>;
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

function extractRawBody(body: unknown, rawBody?: unknown): string | undefined {
  if (typeof rawBody === "string") {
    return rawBody;
  }
  if (Buffer.isBuffer(rawBody)) {
    return rawBody.toString("utf8");
  }
  if (typeof body === "string") {
    return body;
  }
  if (Buffer.isBuffer(body)) {
    return body.toString("utf8");
  }
  return undefined;
}

/**
 * Core framework-agnostic webhook receiver pipeline:
 * 1. Verifies raw body presence (400 if missing)
 * 2. Verifies HMAC-SHA256 signature against one or more secrets (401 on failure)
 * 3. Parses JSON event payload (400 on malformed JSON or missing id/type)
 * 4. Checks replay guard if configured (duplicateStatus: 409 or 200)
 * 5. Calls onEvent handler (200 on success, 500 on handler error)
 */
export async function handleWebhookDelivery(
  input: {
    rawBody: string | undefined;
    signatureHeader: string | undefined;
    deliveryId?: string;
  },
  options: WebhookReceiverOptions,
): Promise<WebhookReceiverResult> {
  if (input.rawBody === undefined) {
    return {
      status: 400,
      body: {
        error:
          "Raw request body is required for webhook signature verification",
      },
    };
  }

  const secrets = Array.isArray(options.secret)
    ? options.secret
    : [options.secret];
  const nowSeconds = options.now?.();

  const verified = secrets.some((secret) =>
    verifyWebhookSignature({
      secret,
      header: input.signatureHeader,
      body: input.rawBody as string,
      toleranceSeconds: options.toleranceSeconds,
      now: nowSeconds,
    }),
  );

  if (!verified) {
    return {
      status: 401,
      body: { error: "Invalid webhook signature" },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input.rawBody);
  } catch {
    return {
      status: 400,
      body: { error: "Webhook body is not valid JSON" },
    };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { id?: unknown }).id !== "string" ||
    typeof (parsed as { type?: unknown }).type !== "string"
  ) {
    return {
      status: 400,
      body: { error: "Webhook event must include string id and type fields" },
    };
  }

  const event = parsed as WebhookEvent;
  const dedupeKey = input.deliveryId ?? event.id;

  if (options.replayGuard) {
    const nowMs = nowSeconds !== undefined ? nowSeconds * 1000 : Date.now();
    if (!options.replayGuard.accept(dedupeKey, nowMs)) {
      return {
        status: options.duplicateStatus ?? 409,
        body: { ok: false, duplicate: true, id: dedupeKey },
      };
    }
  }

  try {
    await options.onEvent(event, {
      deliveryId: input.deliveryId,
      rawBody: input.rawBody,
    });
    return { status: 200, body: { ok: true } };
  } catch {
    return { status: 500, body: { error: "Webhook handler failed" } };
  }
}

/** Standard Fetch API webhook handler `(request: Request) => Promise<Response>`. */
export function createFetchWebhookHandler(
  options: WebhookReceiverOptions,
): (request: Request) => Promise<Response> {
  const sigHeader = options.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const idHeader = options.deliveryIdHeader ?? DEFAULT_DELIVERY_ID_HEADER;

  return async (request: Request): Promise<Response> => {
    const rawBody = await request.text();
    const result = await handleWebhookDelivery(
      {
        rawBody,
        signatureHeader: request.headers.get(sigHeader) ?? undefined,
        deliveryId: request.headers.get(idHeader) ?? undefined,
      },
      options,
    );
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  };
}

export interface ExpressLikeRequest {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  rawBody?: string | Buffer;
}

export interface ExpressLikeResponse {
  status(code: number): ExpressLikeResponse;
  json(body: unknown): unknown;
}

/** Express-compatible middleware `(req, res) => Promise<void>`. Requires raw body (`express.raw({ type: "application/json" })` or `req.rawBody`). */
export function createExpressWebhookHandler(
  options: WebhookReceiverOptions,
): (req: ExpressLikeRequest, res: ExpressLikeResponse) => Promise<void> {
  const sigHeader = options.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const idHeader = options.deliveryIdHeader ?? DEFAULT_DELIVERY_ID_HEADER;

  return async (req, res) => {
    const result = await handleWebhookDelivery(
      {
        rawBody: extractRawBody(req.body, req.rawBody),
        signatureHeader: readHeader(req.headers, sigHeader),
        deliveryId: readHeader(req.headers, idHeader),
      },
      options,
    );
    res.status(result.status).json(result.body);
  };
}

export interface FastifyLikeRequest {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  rawBody?: string | Buffer;
}

export interface FastifyLikeReply {
  code(statusCode: number): FastifyLikeReply;
  send(payload: unknown): unknown;
}

/** Fastify-compatible route handler `(request, reply) => Promise<void>`. Requires raw body (`request.rawBody` or raw content-type parser). */
export function createFastifyWebhookHandler(
  options: WebhookReceiverOptions,
): (request: FastifyLikeRequest, reply: FastifyLikeReply) => Promise<void> {
  const sigHeader = options.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const idHeader = options.deliveryIdHeader ?? DEFAULT_DELIVERY_ID_HEADER;

  return async (request, reply) => {
    const result = await handleWebhookDelivery(
      {
        rawBody: extractRawBody(request.body, request.rawBody),
        signatureHeader: readHeader(request.headers, sigHeader),
        deliveryId: readHeader(request.headers, idHeader),
      },
      options,
    );
    reply.code(result.status).send(result.body);
  };
}

export interface HonoLikeContext {
  req: {
    text(): Promise<string>;
    header(name: string): string | undefined;
  };
  json(data: unknown, status?: number): Response;
}

/** Hono-compatible route handler `(c) => Promise<Response>`. */
export function createHonoWebhookHandler(
  options: WebhookReceiverOptions,
): (c: HonoLikeContext) => Promise<Response> {
  const sigHeader = options.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const idHeader = options.deliveryIdHeader ?? DEFAULT_DELIVERY_ID_HEADER;

  return async (c) => {
    const rawBody = await c.req.text();
    const result = await handleWebhookDelivery(
      {
        rawBody,
        signatureHeader: c.req.header(sigHeader),
        deliveryId: c.req.header(idHeader),
      },
      options,
    );
    return c.json(result.body, result.status);
  };
}
