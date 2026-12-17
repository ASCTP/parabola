import type { TransferRecord } from "./execution/contracts.js";
import type {
  ReconcileTransferOutcome,
  TransferEvidence,
} from "./execution/reconciler.js";
import type { ArcSyncResult } from "./indexer/arc-sync.js";
import type { IndexerSummary } from "./indexer/contracts.js";
import type { IndexerCursor } from "./indexer/cursor.js";
import type { StellarSyncResult } from "./indexer/stellar-sync.js";
import type { Network } from "./types.js";

export type ApiTokenProvider = string | (() => string | Promise<string>);

export interface ApiClientOptions {
  /** Base URL of the Parabola operations API (e.g. "http://127.0.0.1:8787"). */
  baseUrl: string;
  /** Static bearer token or async token provider. */
  token?: ApiTokenProvider;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Default request timeout in milliseconds. */
  timeoutMs?: number;
  /** Automatically retry HTTP 429 responses respecting Retry-After (default: false). */
  retryOn429?: boolean;
  /** Maximum number of automatic retries on HTTP 429 (default: 3). */
  maxRetries?: number;
  /** Custom sleep function for retry delays (useful for tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface ApiCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "bad_request"
  | "rate_limited"
  | "method_not_allowed"
  | "server_error"
  | "timeout"
  | "network_error";

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;
  readonly body?: unknown;

  constructor(
    message: string,
    details: {
      status: number;
      code: ApiErrorCode;
      requestId?: string;
      retryAfterSeconds?: number;
      body?: unknown;
      cause?: unknown;
    },
  ) {
    super(
      message,
      details.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = new.target.name;
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.body = details.body;
  }
}

export interface HealthResponse {
  status: string;
}

export interface ListTransfersOptions extends ApiCallOptions {
  cursor?: string;
  limit?: number;
}

export interface ListTransfersPage {
  transfers: TransferRecord[];
  nextCursor?: string;
}

export interface IndexArcRequest {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
}

export interface IndexStellarRequest {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: string;
}

export interface SyncArcRequest {
  network: Network;
  startBlock: bigint;
  confirmations: number;
  reorgWindow?: bigint;
  rpcUrl?: string;
  stream?: string;
}

export interface SyncStellarRequest {
  network: Network;
  startLedger: number;
  rpcUrl?: string;
  stream?: string;
}

export interface ApiStreamEvent<T = unknown> {
  id?: string;
  event: string;
  data: T;
}

export interface StreamEventsOptions extends ApiCallOptions {
  /** Path to the event stream endpoint (default: "/events"). */
  path?: string;
  /** Optional Last-Event-ID header for resuming SSE streams. */
  lastEventId?: string;
}

export interface ApiClient {
  health(options?: ApiCallOptions): Promise<HealthResponse>;
  listTransfers(options?: ListTransfersOptions): Promise<TransferRecord[]>;
  listTransfersPage(options?: ListTransfersOptions): Promise<ListTransfersPage>;
  iterateTransfers(
    options?: ListTransfersOptions,
  ): AsyncGenerator<TransferRecord, void, undefined>;
  getTransfer(
    idempotencyKey: string,
    options?: ApiCallOptions,
  ): Promise<TransferRecord>;
  reconcileTransfer(
    idempotencyKey: string,
    evidence: TransferEvidence,
    options?: ApiCallOptions,
  ): Promise<ReconcileTransferOutcome>;
  indexArcBurns(
    request: IndexArcRequest,
    options?: ApiCallOptions,
  ): Promise<IndexerSummary>;
  indexArcMints(
    request: IndexArcRequest,
    options?: ApiCallOptions,
  ): Promise<IndexerSummary>;
  indexStellarBurns(
    request: IndexStellarRequest,
    options?: ApiCallOptions,
  ): Promise<IndexerSummary>;
  indexStellarMints(
    request: IndexStellarRequest,
    options?: ApiCallOptions,
  ): Promise<IndexerSummary>;
  syncArcBurns(
    request: SyncArcRequest,
    options?: ApiCallOptions,
  ): Promise<ArcSyncResult>;
  syncArcMints(
    request: SyncArcRequest,
    options?: ApiCallOptions,
  ): Promise<ArcSyncResult>;
  syncStellarBurns(
    request: SyncStellarRequest,
    options?: ApiCallOptions,
  ): Promise<StellarSyncResult>;
  syncStellarMints(
    request: SyncStellarRequest,
    options?: ApiCallOptions,
  ): Promise<StellarSyncResult>;
  streamEvents<T = unknown>(
    options?: StreamEventsOptions,
  ): AsyncGenerator<ApiStreamEvent<T>, void, undefined>;
}

const DEFAULT_MAX_RETRIES = 3;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorCodeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 405:
      return "method_not_allowed";
    case 409:
      return "conflict";
    case 429:
      return "rate_limited";
    default:
      return "server_error";
  }
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const numeric = Number(header.trim());
  if (Number.isFinite(numeric) && numeric >= 0) {
    return numeric;
  }
  const parsedDate = Date.parse(header);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, Math.ceil((parsedDate - Date.now()) / 1_000));
  }
  return undefined;
}

function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry) =>
    typeof entry === "bigint" ? entry.toString() : entry,
  );
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    return BigInt(value);
  }
  throw new TypeError(`Expected bigint-compatible value, got ${typeof value}`);
}

function normalizeTimestamp(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) {
      return asNumber;
    }
  }
  return 0;
}

function normalizeRecord(raw: TransferRecord): TransferRecord {
  return {
    ...raw,
    createdAt: normalizeTimestamp(raw.createdAt),
    updatedAt: normalizeTimestamp(raw.updatedAt),
  };
}

function normalizeCursor(
  raw: Record<string, unknown> | undefined,
): IndexerCursor | undefined {
  if (!raw) {
    return undefined;
  }
  return {
    ...(raw as unknown as IndexerCursor),
    blockNumber: toBigInt(raw.blockNumber),
    updatedAt: normalizeTimestamp(raw.updatedAt),
  };
}

function normalizeArcSyncResult(raw: Record<string, unknown>): ArcSyncResult {
  return {
    ...(raw as unknown as ArcSyncResult),
    fromBlock: toBigInt(raw.fromBlock),
    toBlock: toBigInt(raw.toBlock),
    cursor: normalizeCursor(raw.cursor as Record<string, unknown> | undefined),
  };
}

function normalizeStellarSyncResult(
  raw: Record<string, unknown>,
): StellarSyncResult {
  return {
    ...(raw as unknown as StellarSyncResult),
    cursor: normalizeCursor(raw.cursor as Record<string, unknown> | undefined),
  };
}

function combineSignals(
  external: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal?: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  if (!external && timeoutMs === undefined) {
    return { signal: undefined, cleanup: () => {}, didTimeout: () => false };
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(external?.reason);
  };

  if (external) {
    if (external.aborted) {
      controller.abort(external.reason);
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  if (!options.baseUrl || options.baseUrl.trim() === "") {
    throw new RangeError("baseUrl must be a non-empty URL");
  }
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const retryOn429 = options.retryOn429 ?? false;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const sleep = options.sleep ?? defaultSleep;

  async function resolveHeaders(
    extra?: Record<string, string>,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...extra,
    };
    if (options.token !== undefined) {
      const token =
        typeof options.token === "function"
          ? await options.token()
          : options.token;
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }

  async function requestRaw(
    method: string,
    path: string,
    body?: unknown,
    callOptions: ApiCallOptions = {},
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const url = `${baseUrl}${path}`;
    const timeoutMs = callOptions.timeoutMs ?? options.timeoutMs;
    const headers = await resolveHeaders(
      body !== undefined
        ? { "content-type": "application/json", ...extraHeaders }
        : extraHeaders,
    );
    const serializedBody = body !== undefined ? serializeJson(body) : undefined;

    for (let attempt = 0; ; attempt += 1) {
      const { signal, cleanup, didTimeout } = combineSignals(
        callOptions.signal,
        timeoutMs,
      );
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          body: serializedBody,
          signal,
        });
      } catch (err) {
        cleanup();
        if (didTimeout()) {
          throw new ApiClientError(`Request timed out after ${timeoutMs}ms`, {
            status: 0,
            code: "timeout",
            cause: err,
          });
        }
        throw new ApiClientError(
          err instanceof Error ? err.message : String(err),
          { status: 0, code: "network_error", cause: err },
        );
      }
      cleanup();

      const retryAfterSeconds = parseRetryAfterSeconds(
        response.headers.get("retry-after"),
      );
      if (response.status === 429 && retryOn429 && attempt < maxRetries) {
        const delayMs = (retryAfterSeconds ?? 1) * 1_000;
        await sleep(delayMs);
        continue;
      }

      if (!response.ok) {
        const requestId = response.headers.get("x-request-id") ?? undefined;
        let parsedBody: unknown;
        let message = `HTTP ${response.status}`;
        try {
          parsedBody = await response.json();
          if (
            parsedBody &&
            typeof parsedBody === "object" &&
            "error" in parsedBody &&
            typeof (parsedBody as { error?: unknown }).error === "string"
          ) {
            message = (parsedBody as { error: string }).error;
          }
        } catch {
          // Non-JSON error body
        }
        throw new ApiClientError(message, {
          status: response.status,
          code: errorCodeForStatus(response.status),
          requestId,
          retryAfterSeconds,
          body: parsedBody,
        });
      }

      return response;
    }
  }

  async function requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    callOptions?: ApiCallOptions,
  ): Promise<T> {
    const response = await requestRaw(method, path, body, callOptions);
    return (await response.json()) as T;
  }

  async function listTransfersPage(
    listOptions: ListTransfersOptions = {},
  ): Promise<ListTransfersPage> {
    const query = new URLSearchParams();
    if (listOptions.cursor !== undefined) {
      query.set("cursor", listOptions.cursor);
    }
    if (listOptions.limit !== undefined) {
      query.set("limit", String(listOptions.limit));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const payload = await requestJson<{
      transfers: TransferRecord[];
      nextCursor?: string;
    }>("GET", `/transfers${suffix}`, undefined, listOptions);
    return {
      transfers: payload.transfers.map(normalizeRecord),
      ...(payload.nextCursor !== undefined
        ? { nextCursor: payload.nextCursor }
        : {}),
    };
  }

  async function* iterateTransfers(
    listOptions: ListTransfersOptions = {},
  ): AsyncGenerator<TransferRecord, void, undefined> {
    let cursor = listOptions.cursor;
    while (true) {
      const page = await listTransfersPage({ ...listOptions, cursor });
      for (const record of page.transfers) {
        yield record;
      }
      if (!page.nextCursor) {
        return;
      }
      cursor = page.nextCursor;
    }
  }

  async function* streamEvents<T = unknown>(
    streamOptions: StreamEventsOptions = {},
  ): AsyncGenerator<ApiStreamEvent<T>, void, undefined> {
    const path = streamOptions.path ?? "/events";
    const extraHeaders: Record<string, string> = {
      accept: "text/event-stream, application/x-ndjson, application/json",
    };
    if (streamOptions.lastEventId) {
      extraHeaders["last-event-id"] = streamOptions.lastEventId;
    }
    const response = await requestRaw(
      "GET",
      path,
      undefined,
      streamOptions,
      extraHeaders,
    );
    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let eventId: string | undefined;
    let dataLines: string[] = [];

    const flushEvent = (): ApiStreamEvent<T> | undefined => {
      if (dataLines.length === 0) {
        eventName = "message";
        eventId = undefined;
        return undefined;
      }
      const rawData = dataLines.join("\n");
      let parsed: unknown = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        // Keep raw string when not JSON
      }
      const emitted: ApiStreamEvent<T> = {
        ...(eventId !== undefined ? { id: eventId } : {}),
        event: eventName,
        data: parsed as T,
      };
      eventName = "message";
      eventId = undefined;
      dataLines = [];
      return emitted;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (line === "") {
            const evt = flushEvent();
            if (evt) {
              yield evt;
            }
            continue;
          }
          if (line.startsWith(":")) {
            continue;
          }
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim() || "message";
            continue;
          }
          if (line.startsWith("id:")) {
            eventId = line.slice(3).trim();
            continue;
          }
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
            continue;
          }
          // Fallback: treat standalone JSON line (NDJSON) as a message event
          dataLines.push(line);
          const evt = flushEvent();
          if (evt) {
            yield evt;
          }
        }
      }
      if (buffer.trim() !== "") {
        dataLines.push(buffer.trim());
      }
      const trailing = flushEvent();
      if (trailing) {
        yield trailing;
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    health(callOptions) {
      return requestJson<HealthResponse>(
        "GET",
        "/health",
        undefined,
        callOptions,
      );
    },
    async listTransfers(listOptions) {
      const page = await listTransfersPage(listOptions);
      return page.transfers;
    },
    listTransfersPage,
    iterateTransfers,
    async getTransfer(idempotencyKey, callOptions) {
      const payload = await requestJson<{ transfer: TransferRecord }>(
        "GET",
        `/transfers/${encodeURIComponent(idempotencyKey)}`,
        undefined,
        callOptions,
      );
      return normalizeRecord(payload.transfer);
    },
    async reconcileTransfer(idempotencyKey, evidence, callOptions) {
      const outcome = await requestJson<ReconcileTransferOutcome>(
        "POST",
        `/transfers/${encodeURIComponent(idempotencyKey)}/reconcile`,
        evidence,
        callOptions,
      );
      return {
        ...outcome,
        record: normalizeRecord(outcome.record),
      };
    },
    async indexArcBurns(request, callOptions) {
      const payload = await requestJson<{ summary: IndexerSummary }>(
        "POST",
        "/index/arc/burns",
        request,
        callOptions,
      );
      return payload.summary;
    },
    async indexArcMints(request, callOptions) {
      const payload = await requestJson<{ summary: IndexerSummary }>(
        "POST",
        "/index/arc/mints",
        request,
        callOptions,
      );
      return payload.summary;
    },
    async indexStellarBurns(request, callOptions) {
      const payload = await requestJson<{ summary: IndexerSummary }>(
        "POST",
        "/index/stellar/burns",
        request,
        callOptions,
      );
      return payload.summary;
    },
    async indexStellarMints(request, callOptions) {
      const payload = await requestJson<{ summary: IndexerSummary }>(
        "POST",
        "/index/stellar/mints",
        request,
        callOptions,
      );
      return payload.summary;
    },
    async syncArcBurns(request, callOptions) {
      const payload = await requestJson<{ result: Record<string, unknown> }>(
        "POST",
        "/sync/arc/burns",
        request,
        callOptions,
      );
      return normalizeArcSyncResult(payload.result);
    },
    async syncArcMints(request, callOptions) {
      const payload = await requestJson<{ result: Record<string, unknown> }>(
        "POST",
        "/sync/arc/mints",
        request,
        callOptions,
      );
      return normalizeArcSyncResult(payload.result);
    },
    async syncStellarBurns(request, callOptions) {
      const payload = await requestJson<{ result: Record<string, unknown> }>(
        "POST",
        "/sync/stellar/burns",
        request,
        callOptions,
      );
      return normalizeStellarSyncResult(payload.result);
    },
    async syncStellarMints(request, callOptions) {
      const payload = await requestJson<{ result: Record<string, unknown> }>(
        "POST",
        "/sync/stellar/mints",
        request,
        callOptions,
      );
      return normalizeStellarSyncResult(payload.result);
    },
    streamEvents,
  };
}
