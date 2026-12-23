import type {
  IrisFeeEntry,
  IrisFeesResponse,
  IrisMessage,
  IrisMessagesResponse,
} from "./types.js";

export interface IrisSchemaViolation {
  readonly path: string;
  readonly expected: string;
  readonly received: string;
}

export class IrisSchemaError extends Error {
  readonly endpoint: string;
  readonly violations: readonly IrisSchemaViolation[];

  constructor(endpoint: string, violations: readonly IrisSchemaViolation[]) {
    const details = violations
      .map(
        (violation) =>
          `  - ${violation.path}: expected ${violation.expected}, received ${violation.received}`,
      )
      .join("\n");
    super(`Iris schema validation failed for ${endpoint}:\n${details}`);
    this.name = "IrisSchemaError";
    this.endpoint = endpoint;
    this.violations = [...violations];
  }
}

export interface IrisErrorResponse {
  error?: string;
  code?: number;
  message?: string;
}

const HEX_PATTERN = /^0x[0-9a-f]+$/i;

function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "undefined";
  }
  if (Array.isArray(value)) {
    return `array(length=${value.length})`;
  }
  if (typeof value === "string") {
    const preview = value.length > 40 ? `${value.slice(0, 37)}...` : value;
    return JSON.stringify(preview);
  }
  if (typeof value === "object") {
    return "object";
  }
  return `${typeof value}(${String(value)})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateIrisFeesResponse(
  payload: unknown,
): IrisSchemaViolation[] {
  const violations: IrisSchemaViolation[] = [];
  if (!Array.isArray(payload)) {
    violations.push({
      path: "$",
      expected: "array of fee tier entries",
      received: describeValue(payload),
    });
    return violations;
  }

  for (let index = 0; index < payload.length; index += 1) {
    const entry = payload[index];
    const base = `[${index}]`;
    if (!isRecord(entry)) {
      violations.push({
        path: base,
        expected: "object",
        received: describeValue(entry),
      });
      continue;
    }

    if (
      typeof entry.finalityThreshold !== "number" ||
      !Number.isInteger(entry.finalityThreshold) ||
      entry.finalityThreshold < 0
    ) {
      violations.push({
        path: `${base}.finalityThreshold`,
        expected: "non-negative integer",
        received: describeValue(entry.finalityThreshold),
      });
    }

    if (
      typeof entry.minimumFee !== "number" ||
      !Number.isFinite(entry.minimumFee) ||
      entry.minimumFee < 0
    ) {
      violations.push({
        path: `${base}.minimumFee`,
        expected: "non-negative finite number",
        received: describeValue(entry.minimumFee),
      });
    }
  }

  return violations;
}

export function assertIrisFeesResponse(payload: unknown): IrisFeesResponse {
  const violations = validateIrisFeesResponse(payload);
  if (violations.length > 0) {
    throw new IrisSchemaError("burn/USDC/fees", violations);
  }
  return payload as IrisFeeEntry[];
}

const DECODED_MESSAGE_STRING_FIELDS = [
  "sourceDomain",
  "destinationDomain",
  "nonce",
  "sender",
  "recipient",
  "destinationCaller",
] as const;

export function validateIrisMessagesResponse(
  payload: unknown,
): IrisSchemaViolation[] {
  const violations: IrisSchemaViolation[] = [];
  if (!isRecord(payload)) {
    violations.push({
      path: "$",
      expected: "object with messages array",
      received: describeValue(payload),
    });
    return violations;
  }

  if (!Array.isArray(payload.messages)) {
    violations.push({
      path: "messages",
      expected: "array",
      received: describeValue(payload.messages),
    });
    return violations;
  }

  for (let index = 0; index < payload.messages.length; index += 1) {
    const entry = payload.messages[index];
    const base = `messages[${index}]`;
    if (!isRecord(entry)) {
      violations.push({
        path: base,
        expected: "object",
        received: describeValue(entry),
      });
      continue;
    }

    if (
      entry.status !== "pending_confirmations" &&
      entry.status !== "complete"
    ) {
      violations.push({
        path: `${base}.status`,
        expected: '"pending_confirmations" | "complete"',
        received: describeValue(entry.status),
      });
    }

    if (entry.status === "complete") {
      if (
        typeof entry.attestation !== "string" ||
        !HEX_PATTERN.test(entry.attestation)
      ) {
        violations.push({
          path: `${base}.attestation`,
          expected: "0x-prefixed hex string when status is complete",
          received: describeValue(entry.attestation),
        });
      }
    } else if (
      entry.attestation !== null &&
      typeof entry.attestation !== "string"
    ) {
      violations.push({
        path: `${base}.attestation`,
        expected: "string | null",
        received: describeValue(entry.attestation),
      });
    }

    if (
      entry.message !== null &&
      (typeof entry.message !== "string" || !HEX_PATTERN.test(entry.message))
    ) {
      violations.push({
        path: `${base}.message`,
        expected: "0x-prefixed hex string | null",
        received: describeValue(entry.message),
      });
    }

    if (typeof entry.eventNonce !== "string" || entry.eventNonce.length === 0) {
      violations.push({
        path: `${base}.eventNonce`,
        expected: "non-empty string",
        received: describeValue(entry.eventNonce),
      });
    }

    if (
      typeof entry.cctpVersion !== "number" ||
      !Number.isInteger(entry.cctpVersion) ||
      entry.cctpVersion < 1
    ) {
      violations.push({
        path: `${base}.cctpVersion`,
        expected: "positive integer",
        received: describeValue(entry.cctpVersion),
      });
    }

    if (entry.decodedMessage !== undefined && entry.decodedMessage !== null) {
      if (!isRecord(entry.decodedMessage)) {
        violations.push({
          path: `${base}.decodedMessage`,
          expected: "object",
          received: describeValue(entry.decodedMessage),
        });
      } else {
        for (const field of DECODED_MESSAGE_STRING_FIELDS) {
          const fieldValue = entry.decodedMessage[field];
          if (typeof fieldValue !== "string") {
            violations.push({
              path: `${base}.decodedMessage.${field}`,
              expected: "string",
              received: describeValue(fieldValue),
            });
          }
        }
      }
    }
  }

  return violations;
}

export function assertIrisMessagesResponse(
  payload: unknown,
): IrisMessagesResponse {
  const violations = validateIrisMessagesResponse(payload);
  if (violations.length > 0) {
    throw new IrisSchemaError("messages", violations);
  }
  return payload as { messages: IrisMessage[] };
}

export function validateIrisErrorResponse(
  payload: unknown,
): IrisSchemaViolation[] {
  const violations: IrisSchemaViolation[] = [];
  if (!isRecord(payload)) {
    violations.push({
      path: "$",
      expected: "object with error or message string",
      received: describeValue(payload),
    });
    return violations;
  }

  const hasError =
    typeof payload.error === "string" && payload.error.length > 0;
  const hasMessage =
    typeof payload.message === "string" && payload.message.length > 0;

  if (!hasError && !hasMessage) {
    violations.push({
      path: "error",
      expected: "non-empty string (or message string)",
      received: describeValue(payload.error),
    });
  }

  if (
    payload.code !== undefined &&
    (typeof payload.code !== "number" || !Number.isInteger(payload.code))
  ) {
    violations.push({
      path: "code",
      expected: "integer",
      received: describeValue(payload.code),
    });
  }

  return violations;
}

export function assertIrisErrorResponse(payload: unknown): IrisErrorResponse {
  const violations = validateIrisErrorResponse(payload);
  if (violations.length > 0) {
    throw new IrisSchemaError("error", violations);
  }
  return payload as IrisErrorResponse;
}
