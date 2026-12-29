import type {
  TransferWebhookEvent,
  TransferWebhookEventType,
} from "./contracts.js";

export const WEBHOOK_EVENT_SCHEMA_VERSION = 1 as const;

export const TRANSFER_WEBHOOK_EVENT_TYPES: readonly TransferWebhookEventType[] =
  [
    "transfer.updated",
    "transfer.minted",
    "transfer.pending",
    "transfer.recoverable",
    "transfer.failed",
  ] as const;

const VALID_PHASES = new Set([
  "created",
  "burning",
  "burned",
  "attesting",
  "attested",
  "minting",
  "minted",
  "pending",
  "recoverable",
  "failed",
]);

const VALID_CHAINS = new Set(["arc", "stellar"]);
const VALID_NETWORKS = new Set(["mainnet", "testnet"]);
const VALID_EVENT_TYPES = new Set<string>(TRANSFER_WEBHOOK_EVENT_TYPES);

export interface WebhookSchemaValidationError {
  readonly path: string;
  readonly message: string;
}

export type WebhookSchemaValidationResult<T> =
  | { readonly ok: true; readonly value: T; readonly errors: readonly [] }
  | {
      readonly ok: false;
      readonly errors: readonly WebhookSchemaValidationError[];
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildTransferEventJsonSchema(
  eventType: TransferWebhookEventType,
): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://useparabola.vercel.app/schemas/webhooks/v${WEBHOOK_EVENT_SCHEMA_VERSION}/${eventType}.v${WEBHOOK_EVENT_SCHEMA_VERSION}.schema.json`,
    title: `Parabola Webhook Event: ${eventType} (v${WEBHOOK_EVENT_SCHEMA_VERSION})`,
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "id", "type", "createdAt", "data"],
    properties: {
      schemaVersion: {
        type: "integer",
        const: WEBHOOK_EVENT_SCHEMA_VERSION,
        description: "Payload schema version.",
      },
      id: {
        type: "string",
        minLength: 1,
        description: "Unique webhook event identifier.",
      },
      type: {
        type: "string",
        const: eventType,
        description: "Webhook event type.",
      },
      createdAt: {
        type: "number",
        description: "Event creation timestamp in Unix milliseconds.",
      },
      data: {
        type: "object",
        required: [
          "idempotencyKey",
          "phase",
          "from",
          "to",
          "network",
          "amount",
          "recipient",
          "createdAt",
          "updatedAt",
        ],
        properties: {
          idempotencyKey: { type: "string", minLength: 1 },
          phase: { type: "string", enum: [...VALID_PHASES] },
          from: { type: "string", enum: [...VALID_CHAINS] },
          to: { type: "string", enum: [...VALID_CHAINS] },
          network: { type: "string", enum: [...VALID_NETWORKS] },
          amount: { type: "string", minLength: 1 },
          recipient: { type: "string", minLength: 1 },
          speed: { type: "string", enum: ["fast", "standard"] },
          burnTxHash: { type: "string" },
          attestationHash: { type: "string" },
          mintTxHash: { type: "string" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
          error: { type: "string" },
          result: { type: "object" },
        },
      },
    },
  };
}

export function buildAllWebhookJsonSchemas(): Record<
  string,
  Record<string, unknown>
> {
  const schemas: Record<string, Record<string, unknown>> = {};
  for (const eventType of TRANSFER_WEBHOOK_EVENT_TYPES) {
    schemas[`${eventType}.v${WEBHOOK_EVENT_SCHEMA_VERSION}.schema.json`] =
      buildTransferEventJsonSchema(eventType);
  }
  return schemas;
}

export function validateTransferWebhookEvent(
  input: unknown,
  expectedType?: TransferWebhookEventType,
): WebhookSchemaValidationResult<TransferWebhookEvent> {
  const errors: WebhookSchemaValidationError[] = [];

  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [{ path: "$", message: "Event payload must be a JSON object" }],
    };
  }

  if (input.schemaVersion !== WEBHOOK_EVENT_SCHEMA_VERSION) {
    errors.push({
      path: "schemaVersion",
      message: `Expected schemaVersion ${WEBHOOK_EVENT_SCHEMA_VERSION}, got ${JSON.stringify(input.schemaVersion)}`,
    });
  }

  if (typeof input.id !== "string" || input.id.trim() === "") {
    errors.push({
      path: "id",
      message: "Expected non-empty string",
    });
  }

  if (typeof input.type !== "string" || !VALID_EVENT_TYPES.has(input.type)) {
    errors.push({
      path: "type",
      message: `Expected one of ${TRANSFER_WEBHOOK_EVENT_TYPES.join(", ")}`,
    });
  } else if (expectedType !== undefined && input.type !== expectedType) {
    errors.push({
      path: "type",
      message: `Expected event type "${expectedType}", got "${input.type}"`,
    });
  }

  if (
    typeof input.createdAt !== "number" ||
    !Number.isFinite(input.createdAt)
  ) {
    errors.push({
      path: "createdAt",
      message: "Expected finite Unix millisecond timestamp",
    });
  }

  if (!isRecord(input.data)) {
    errors.push({
      path: "data",
      message: "Expected TransferRecord object",
    });
  } else {
    const data = input.data;
    if (
      typeof data.idempotencyKey !== "string" ||
      data.idempotencyKey.trim() === ""
    ) {
      errors.push({
        path: "data.idempotencyKey",
        message: "Expected non-empty string",
      });
    }
    if (typeof data.phase !== "string" || !VALID_PHASES.has(data.phase)) {
      errors.push({
        path: "data.phase",
        message: `Expected valid transfer phase, got ${JSON.stringify(data.phase)}`,
      });
    }
    if (typeof data.from !== "string" || !VALID_CHAINS.has(data.from)) {
      errors.push({
        path: "data.from",
        message: 'Expected "arc" or "stellar"',
      });
    }
    if (typeof data.to !== "string" || !VALID_CHAINS.has(data.to)) {
      errors.push({
        path: "data.to",
        message: 'Expected "arc" or "stellar"',
      });
    }
    if (typeof data.network !== "string" || !VALID_NETWORKS.has(data.network)) {
      errors.push({
        path: "data.network",
        message: 'Expected "mainnet" or "testnet"',
      });
    }
    if (typeof data.amount !== "string" || data.amount.trim() === "") {
      errors.push({
        path: "data.amount",
        message: "Expected non-empty string",
      });
    }
    if (typeof data.recipient !== "string" || data.recipient.trim() === "") {
      errors.push({
        path: "data.recipient",
        message: "Expected non-empty string",
      });
    }
    if (
      typeof data.createdAt !== "number" ||
      !Number.isFinite(data.createdAt)
    ) {
      errors.push({
        path: "data.createdAt",
        message: "Expected finite number",
      });
    }
    if (
      typeof data.updatedAt !== "number" ||
      !Number.isFinite(data.updatedAt)
    ) {
      errors.push({
        path: "data.updatedAt",
        message: "Expected finite number",
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: input as unknown as TransferWebhookEvent,
    errors: [],
  };
}

export function validateWebhookEvent(
  input: unknown,
): WebhookSchemaValidationResult<TransferWebhookEvent> {
  return validateTransferWebhookEvent(input);
}
