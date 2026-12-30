import {
  redactErrorForReport,
  scrubErrorContext,
  type ErrorReporter,
} from "./error-reporting.js";
import type { TransferRecord } from "./execution/contracts.js";
import type { SettlementLogger } from "./observability.js";
import type { TransferWebhookEvent } from "./webhooks/contracts.js";
import { transferWebhookEvent } from "./webhooks/transfer-event.js";

const DEFAULT_HANDLER_TIMEOUT_MS = 5_000;

export interface TransferEventMap {
  "transfer.updated": TransferWebhookEvent;
  "transfer.minted": TransferWebhookEvent;
  "transfer.pending": TransferWebhookEvent;
  "transfer.recoverable": TransferWebhookEvent;
  "transfer.failed": TransferWebhookEvent;
}

export type {
  TransferWebhookEvent,
  TransferWebhookEventType,
} from "./webhooks/contracts.js";

export type TransferEventName = keyof TransferEventMap;

export type TransferEventHandler<
  K extends TransferEventName = TransferEventName,
> = (event: TransferEventMap[K]) => void | Promise<void>;

export type TransferEventSink = (record: TransferRecord) => Promise<void>;

export interface TransferEventEmitter {
  on<K extends TransferEventName>(
    name: K,
    handler: TransferEventHandler<K>,
  ): void;
  once<K extends TransferEventName>(
    name: K,
    handler: TransferEventHandler<K>,
  ): void;
  off<K extends TransferEventName>(
    name: K,
    handler: TransferEventHandler<K>,
  ): void;
}

export interface TransferEventBusOptions {
  logger?: SettlementLogger;
  errorReporter?: ErrorReporter;
  handlerTimeoutMs?: number;
}

interface Listener {
  handler: (event: TransferWebhookEvent) => void | Promise<void>;
  once: boolean;
}

export interface TransferEventBus {
  emitter: TransferEventEmitter;
  emit: TransferEventSink;
}

export function createTransferEventBus(
  options: TransferEventBusOptions = {},
): TransferEventBus {
  const timeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("handlerTimeoutMs must be a positive integer");
  }

  const listeners = new Map<TransferEventName, Listener[]>();
  const queues = new Map<string, Promise<void>>();

  function add<K extends TransferEventName>(
    name: K,
    handler: TransferEventHandler<K>,
    once: boolean,
  ): void {
    const list = listeners.get(name) ?? [];
    list.push({
      handler: handler as (event: TransferWebhookEvent) => void | Promise<void>,
      once,
    });
    listeners.set(name, list);
  }

  function removeEntry(name: TransferEventName, entry: Listener): void {
    const list = listeners.get(name);
    if (!list) {
      return;
    }
    const index = list.indexOf(entry);
    if (index !== -1) {
      list.splice(index, 1);
    }
    if (list.length === 0) {
      listeners.delete(name);
    }
  }

  const emitter: TransferEventEmitter = {
    on(name, handler) {
      add(name, handler, false);
    },
    once(name, handler) {
      add(name, handler, true);
    },
    off(name, handler) {
      const list = listeners.get(name);
      if (!list) {
        return;
      }
      const entry = list.find((candidate) => candidate.handler === handler);
      if (entry) {
        removeEntry(name, entry);
      }
    },
  };

  async function invoke(
    handler: (event: TransferWebhookEvent) => void | Promise<void>,
    event: TransferWebhookEvent,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`Transfer event handler timed out after ${timeoutMs}ms`),
          );
        }, timeoutMs);
      });
      await Promise.race([
        Promise.resolve().then(() => handler(event)),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  function reportHandlerFailure(
    error: unknown,
    event: TransferWebhookEvent,
  ): void {
    const timestamp = Date.now();
    const fields = {
      eventId: event.id,
      eventType: event.type,
      idempotencyKey: event.data.idempotencyKey,
      error: error instanceof Error ? error.message : String(error),
    };
    options.logger?.log({
      level: "error",
      event: "transfer.event.handler_failed",
      timestamp,
      fields,
    });
    try {
      const context = scrubErrorContext({
        component: "events",
        phase: event.type,
        transferKey: event.data.idempotencyKey,
        extra: fields,
      });
      const result = options.errorReporter?.captureException(
        redactErrorForReport(error),
        context,
      );
      if (result && typeof result.then === "function") {
        void result.then(undefined, (reportError: unknown) => {
          options.logger?.log({
            level: "error",
            event: "transfer.event.reporter_failed",
            timestamp: Date.now(),
            fields: {
              ...fields,
              error:
                reportError instanceof Error
                  ? reportError.message
                  : String(reportError),
            },
          });
        });
      }
    } catch (reportError) {
      options.logger?.log({
        level: "error",
        event: "transfer.event.reporter_failed",
        timestamp: Date.now(),
        fields: {
          ...fields,
          error:
            reportError instanceof Error
              ? reportError.message
              : String(reportError),
        },
      });
    }
  }

  async function dispatch(event: TransferWebhookEvent): Promise<void> {
    // Types outside the map have no listeners, since only mapped names register.
    const name = event.type as TransferEventName;
    const list = listeners.get(name);
    if (!list || list.length === 0) {
      return;
    }
    for (const entry of [...list]) {
      if (entry.once) {
        removeEntry(name, entry);
      }
      try {
        await invoke(entry.handler, event);
      } catch (error) {
        reportHandlerFailure(error, event);
      }
    }
  }

  function emit(record: TransferRecord): Promise<void> {
    const event = transferWebhookEvent(record);
    const key = record.idempotencyKey;
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.then(() => dispatch(event));
    queues.set(key, next);
    void next.then(() => {
      if (queues.get(key) === next) {
        queues.delete(key);
      }
    });
    return next;
  }

  return { emitter, emit };
}
