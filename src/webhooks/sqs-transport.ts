import type {
  WebhookTransport,
  WebhookTransportMessage,
  WebhookTransportResult,
} from "./contracts.js";
import { assertSqsQueueUrl } from "./endpoint-validation.js";
import { WebhookConfigurationError } from "./errors.js";

export interface SqsMessageAttributeValue {
  DataType: "String";
  StringValue: string;
}

export interface SqsSendMessageInput {
  QueueUrl: string;
  MessageBody: string;
  MessageAttributes: Record<string, SqsMessageAttributeValue>;
  MessageDeduplicationId?: string;
  MessageGroupId?: string;
}

export interface SqsSendMessageOutput {
  MessageId?: string;
}

/**
 * Minimal SQS client contract satisfied by AWS SDK v3 via a 3-line adapter:
 * `{ sendMessage: (input) => sqsClient.send(new SendMessageCommand(input)) }`.
 */
export interface SqsClientLike {
  sendMessage(
    input: SqsSendMessageInput,
  ): Promise<SqsSendMessageOutput | undefined>;
}

export interface SqsWebhookTransportOptions {
  client: SqsClientLike;
  defaultQueueUrl?: string;
  defaultKeyId?: string;
}

export interface SqsErrorClassification {
  retryable: boolean;
  statusCode?: number;
  reason: string;
}

const TERMINAL_SQS_CODES = new Set([
  "QueueDoesNotExist",
  "AWS.SimpleQueueService.NonExistentQueue",
  "AccessDenied",
  "AccessDeniedException",
  "InvalidClientTokenId",
  "UnrecognizedClientException",
  "SignatureDoesNotMatch",
  "InvalidAttributeValue",
  "InvalidMessageContents",
]);

const RETRYABLE_SQS_CODES = new Set([
  "Throttling",
  "ThrottlingException",
  "RequestThrottled",
  "OverLimit",
  "ServiceUnavailable",
  "InternalError",
  "InternalFailure",
]);

export function isFifoQueueUrl(queueUrl: string): boolean {
  return queueUrl.endsWith(".fifo");
}

function stringAttr(value: string): SqsMessageAttributeValue {
  return { DataType: "String", StringValue: value };
}

export function classifySqsError(error: unknown): SqsErrorClassification {
  const reason = error instanceof Error ? error.message : String(error);
  const record =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const name = typeof record.name === "string" ? record.name : undefined;
  const code =
    typeof record.Code === "string"
      ? record.Code
      : typeof record.code === "string"
        ? record.code
        : undefined;
  const metadata =
    typeof record.$metadata === "object" && record.$metadata !== null
      ? (record.$metadata as Record<string, unknown>)
      : undefined;
  const statusCode =
    typeof metadata?.httpStatusCode === "number"
      ? metadata.httpStatusCode
      : typeof record.statusCode === "number"
        ? record.statusCode
        : undefined;

  if (
    (name && TERMINAL_SQS_CODES.has(name)) ||
    (code && TERMINAL_SQS_CODES.has(code))
  ) {
    return { retryable: false, statusCode, reason };
  }
  if (
    (name && RETRYABLE_SQS_CODES.has(name)) ||
    (code && RETRYABLE_SQS_CODES.has(code))
  ) {
    return { retryable: true, statusCode, reason };
  }

  if (statusCode !== undefined) {
    if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
      return { retryable: true, statusCode, reason };
    }
    if (statusCode >= 400 && statusCode < 500) {
      return { retryable: false, statusCode, reason };
    }
  }

  const lower = reason.toLowerCase();
  if (
    lower.includes("does not exist") ||
    lower.includes("nonexistent") ||
    lower.includes("access denied") ||
    lower.includes("unauthorized")
  ) {
    return { retryable: false, statusCode, reason };
  }

  return { retryable: true, statusCode, reason };
}

export class SqsWebhookTransport implements WebhookTransport {
  readonly name = "sqs";
  private readonly client: SqsClientLike;
  private readonly defaultQueueUrl?: string;
  private readonly defaultKeyId?: string;

  constructor(options: SqsWebhookTransportOptions) {
    if (options.defaultQueueUrl !== undefined) {
      assertSqsQueueUrl(options.defaultQueueUrl);
    }
    this.client = options.client;
    this.defaultQueueUrl = options.defaultQueueUrl;
    this.defaultKeyId = options.defaultKeyId;
  }

  async send(
    message: WebhookTransportMessage,
  ): Promise<WebhookTransportResult> {
    const queueUrl =
      message.endpoint.queueUrl ?? this.defaultQueueUrl ?? message.endpoint.url;
    if (!queueUrl) {
      throw new WebhookConfigurationError(
        "SQS webhook delivery requires a valid queueUrl",
        message.endpoint.id,
      );
    }
    assertSqsQueueUrl(queueUrl, message.endpoint.id);

    const keyId =
      message.keyId ?? message.endpoint.signingKeyId ?? this.defaultKeyId;

    const attributes: Record<string, SqsMessageAttributeValue> = {
      "x-parabola-signature": stringAttr(message.signature),
      "x-parabola-timestamp": stringAttr(String(message.timestamp)),
      "x-parabola-event-id": stringAttr(message.delivery.event.id),
      "x-parabola-event-type": stringAttr(message.delivery.event.type),
      "x-parabola-delivery-id": stringAttr(message.delivery.id),
      ...(keyId !== undefined
        ? { "x-parabola-key-id": stringAttr(keyId) }
        : {}),
    };

    const input: SqsSendMessageInput = {
      QueueUrl: queueUrl,
      MessageBody: message.payload,
      MessageAttributes: attributes,
      ...(isFifoQueueUrl(queueUrl)
        ? {
            MessageDeduplicationId: message.delivery.id,
            MessageGroupId: message.endpoint.id,
          }
        : {}),
    };

    try {
      const output = await this.client.sendMessage(input);
      return {
        ok: true,
        metadata: {
          queueUrl,
          ...(output?.MessageId ? { messageId: output.MessageId } : {}),
        },
      };
    } catch (err) {
      const classified = classifySqsError(err);
      return {
        ok: false,
        retryable: classified.retryable,
        ...(classified.statusCode !== undefined
          ? { statusCode: classified.statusCode }
          : {}),
        error: classified.reason,
      };
    }
  }
}
