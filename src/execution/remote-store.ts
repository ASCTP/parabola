import {
  ensureOk,
  RemoteStoreClient,
  type RemoteStoreOptions,
} from "../store-http.js";
import type {
  TransferChangeListener,
  TransferChangeUnsubscribe,
  TransferClaim,
  TransferRecord,
  TransferRecordChange,
  TransferStore,
} from "./contracts.js";

const DEFAULT_RECONNECT_DELAY_MS = 250;

export interface RemoteTransferStoreOptions extends RemoteStoreOptions {
  /** Delay in milliseconds before reconnecting a dropped remote change stream. Default: 250. */
  reconnectDelayMs?: number;
}

function pathFor(idempotencyKey: string): string {
  return `/transfers/${encodeURIComponent(idempotencyKey)}`;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseSseData(frame: string): string | undefined {
  const dataLines: string[] = [];
  for (const rawLine of frame.split(/\r?\n/)) {
    if (rawLine.startsWith(":") || rawLine === "") {
      continue;
    }
    if (rawLine.startsWith("data:")) {
      const value = rawLine.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) {
    return undefined;
  }
  return dataLines.join("\n");
}

function isTransferRecordChange(value: unknown): value is TransferRecordChange {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.record === "object" &&
    candidate.record !== null &&
    typeof (candidate.record as Record<string, unknown>).idempotencyKey ===
      "string"
  );
}

export class RemoteTransferStore implements TransferStore {
  private readonly client: RemoteStoreClient;
  private readonly reconnectDelayMs: number;
  private readonly listeners = new Set<TransferChangeListener>();
  private streamController: AbortController | undefined;

  constructor(options: RemoteTransferStoreOptions) {
    this.client = new RemoteStoreClient(options);
    const reconnectDelayMs =
      options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    if (!Number.isInteger(reconnectDelayMs) || reconnectDelayMs <= 0) {
      throw new RangeError("reconnectDelayMs must be a positive integer");
    }
    this.reconnectDelayMs = reconnectDelayMs;
  }

  subscribe(listener: TransferChangeListener): TransferChangeUnsubscribe {
    this.listeners.add(listener);
    if (this.streamController === undefined) {
      const controller = new AbortController();
      this.streamController = controller;
      void this.consumeStream(controller);
    }
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.streamController !== undefined) {
        this.streamController.abort();
        this.streamController = undefined;
      }
    };
  }

  private emit(change: TransferRecordChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener({
          record: structuredClone(change.record),
          previousPhase: change.previousPhase,
        });
      } catch {
        // Isolate subscriber failures from the stream reader.
      }
    }
  }

  private async consumeStream(controller: AbortController): Promise<void> {
    const { signal } = controller;
    while (!signal.aborted && this.listeners.size > 0) {
      try {
        const response = await this.client.openEventStream("/events", signal);
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          if (signal.aborted) {
            return;
          }
          await abortableDelay(this.reconnectDelayMs, signal);
          continue;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              const payload = parseSseData(frame);
              if (payload === undefined) {
                continue;
              }
              try {
                const parsed: unknown = JSON.parse(payload);
                if (isTransferRecordChange(parsed)) {
                  this.emit(parsed);
                }
              } catch {
                // Ignore malformed frames on the wire.
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      } catch {
        if (signal.aborted) {
          return;
        }
      }

      if (!signal.aborted && this.listeners.size > 0) {
        await abortableDelay(this.reconnectDelayMs, signal);
      }
    }
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const response = await this.client.request("GET", pathFor(idempotencyKey));
    if (response.status === 404) {
      return undefined;
    }
    const body = ensureOk(response) as { transfer: TransferRecord };
    return body.transfer;
  }

  async list(): Promise<TransferRecord[]> {
    const response = await this.client.request("GET", "/transfers");
    const body = ensureOk(response) as {
      transfers: TransferRecord[];
    };
    return body.transfers;
  }

  async create(record: TransferRecord): Promise<boolean> {
    const response = await this.client.request("POST", "/transfers", record);
    const body = ensureOk(response) as { created: boolean };
    return body.created;
  }

  async put(record: TransferRecord): Promise<void> {
    const response = await this.client.request(
      "PUT",
      pathFor(record.idempotencyKey),
      record,
    );
    ensureOk(response);
  }

  async delete(idempotencyKey: string): Promise<void> {
    const response = await this.client.request(
      "DELETE",
      pathFor(idempotencyKey),
    );
    ensureOk(response);
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const response = await this.client.request(
      "POST",
      `${pathFor(idempotencyKey)}/claim`,
      { owner, leaseMs },
    );
    return ensureOk(response) as TransferClaim;
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const response = await this.client.request(
      "POST",
      `${pathFor(idempotencyKey)}/renew`,
      { owner, leaseMs },
    );
    const body = ensureOk(response) as { renewed: boolean };
    return body.renewed;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    const response = await this.client.request(
      "POST",
      `${pathFor(idempotencyKey)}/release`,
      { owner },
    );
    ensureOk(response);
  }
}
