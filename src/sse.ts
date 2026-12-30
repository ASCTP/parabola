import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  TransferChangeUnsubscribe,
  TransferRecordChange,
  TransferStore,
} from "./execution/contracts.js";
import { HttpRequestError } from "./http-json.js";
import type { TransferPhase } from "./kernel/state.js";
import type { SettlementMetrics } from "./observability.js";
import type { TransferWebhookEvent } from "./webhooks/contracts.js";
import { transferWebhookEvent } from "./webhooks/transfer-event.js";

const DEFAULT_REPLAY_BUFFER_SIZE = 1_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_CONNECTIONS_PER_TOKEN = 10;

export type TransferEventRoute = "arc->stellar" | "stellar->arc";

const VALID_PHASES: ReadonlySet<TransferPhase> = new Set<TransferPhase>([
  "awaiting_approval",
  "planned",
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

const VALID_ROUTES: ReadonlySet<TransferEventRoute> =
  new Set<TransferEventRoute>(["arc->stellar", "stellar->arc"]);

export interface ApiEventsOptions {
  /** Maximum number of recent transfer phase events retained in memory for Last-Event-ID resumption. Default: 1000. */
  replayBufferSize?: number;
  /** Interval in milliseconds between SSE keepalive comments. Default: 15000. */
  keepaliveMs?: number;
  /** Close a stream after this many milliseconds without a delivered transfer event. Default: 300000. */
  idleTimeoutMs?: number;
  /** Maximum concurrent SSE streams allowed per bearer token (or anonymous bucket when unauthenticated). Default: 10. */
  maxConnectionsPerToken?: number;
}

interface TransferEventFilter {
  readonly idempotencyKeys?: ReadonlySet<string>;
  readonly phases?: ReadonlySet<TransferPhase>;
  readonly routes?: ReadonlySet<TransferEventRoute>;
}

interface BufferedEvent {
  readonly seq: number;
  readonly event: TransferWebhookEvent;
  readonly frame: string;
}

interface ActiveSseClient {
  readonly response: ServerResponse;
  readonly tokenBucket: string;
  readonly filter: TransferEventFilter;
  lastEventAt: number;
  lastKeepaliveAt: number;
  closed: boolean;
  detach: () => void;
}

type SseCloseOutcome = "closed_client" | "closed_idle" | "closed_server";

class BoundedReplayBuffer {
  private readonly items: (BufferedEvent | undefined)[];
  private writeIndex = 0;
  private count = 0;

  constructor(private readonly capacity: number) {
    this.items = new Array<BufferedEvent | undefined>(capacity);
  }

  push(entry: BufferedEvent): void {
    if (this.capacity === 0) {
      return;
    }
    this.items[this.writeIndex] = entry;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count += 1;
    }
  }

  after(lastSeq: number): BufferedEvent[] {
    if (this.count === 0) {
      return [];
    }
    const result: BufferedEvent[] = [];
    const start = this.count < this.capacity ? 0 : this.writeIndex;
    for (let index = 0; index < this.count; index += 1) {
      const entry = this.items[(start + index) % this.capacity];
      if (entry !== undefined && entry.seq > lastSeq) {
        result.push(entry);
      }
    }
    return result;
  }

  clear(): void {
    this.items.fill(undefined);
    this.writeIndex = 0;
    this.count = 0;
  }
}

function validateNonNegativeInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return value;
}

function validatePositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

function formatSseFrame(event: TransferWebhookEvent): string {
  const payload = JSON.stringify(event, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${payload}\n\n`;
}

function parseEventFilter(searchParams: URLSearchParams): TransferEventFilter {
  let idempotencyKeys: Set<string> | undefined;
  const rawKeys = searchParams.getAll("idempotencyKey");
  if (rawKeys.length > 0) {
    idempotencyKeys = new Set<string>();
    for (const raw of rawKeys) {
      if (raw.trim() === "") {
        throw new HttpRequestError(
          400,
          "idempotencyKey filter must not be empty",
        );
      }
      idempotencyKeys.add(raw);
    }
  }

  let phases: Set<TransferPhase> | undefined;
  const rawPhases = searchParams.getAll("phase");
  if (rawPhases.length > 0) {
    phases = new Set<TransferPhase>();
    for (const raw of rawPhases) {
      const parts = raw.split(",");
      for (const part of parts) {
        const candidate = part.trim() as TransferPhase;
        if (!VALID_PHASES.has(candidate)) {
          throw new HttpRequestError(
            400,
            `Invalid phase filter: ${part.trim() || "(empty)"}`,
          );
        }
        phases.add(candidate);
      }
    }
  }

  let routes: Set<TransferEventRoute> | undefined;
  const rawRoutes = searchParams.getAll("route");
  if (rawRoutes.length > 0) {
    routes = new Set<TransferEventRoute>();
    for (const raw of rawRoutes) {
      const parts = raw.split(",");
      for (const part of parts) {
        const candidate = part.trim() as TransferEventRoute;
        if (!VALID_ROUTES.has(candidate)) {
          throw new HttpRequestError(
            400,
            "route must be arc->stellar or stellar->arc",
          );
        }
        routes.add(candidate);
      }
    }
  }

  return { idempotencyKeys, phases, routes };
}

function matchesFilter(
  event: TransferWebhookEvent,
  filter: TransferEventFilter,
): boolean {
  if (
    filter.idempotencyKeys !== undefined &&
    !filter.idempotencyKeys.has(event.data.idempotencyKey)
  ) {
    return false;
  }
  if (filter.phases !== undefined && !filter.phases.has(event.data.phase)) {
    return false;
  }
  if (filter.routes !== undefined) {
    const route = `${event.data.from}->${event.data.to}` as TransferEventRoute;
    if (!filter.routes.has(route)) {
      return false;
    }
  }
  return true;
}

function parseLastEventId(
  header: string | string[] | undefined,
): number | undefined {
  if (header === undefined) {
    return undefined;
  }
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export class TransferEventHub {
  private readonly store: TransferStore;
  private readonly metrics: SettlementMetrics | undefined;
  private readonly keepaliveMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxConnectionsPerToken: number;
  private readonly sweepIntervalMs: number;
  private readonly replayBuffer: BoundedReplayBuffer;
  private readonly clients = new Set<ActiveSseClient>();
  private readonly connectionsByToken = new Map<string, Set<ActiveSseClient>>();
  private unsubscribeStore: TransferChangeUnsubscribe | undefined;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private sequence = 0;

  constructor(
    store: TransferStore,
    options: ApiEventsOptions = {},
    metrics?: SettlementMetrics,
  ) {
    const replayBufferSize = validateNonNegativeInt(
      "replayBufferSize",
      options.replayBufferSize ?? DEFAULT_REPLAY_BUFFER_SIZE,
    );
    this.keepaliveMs = validatePositiveInt(
      "keepaliveMs",
      options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS,
    );
    this.idleTimeoutMs = validatePositiveInt(
      "idleTimeoutMs",
      options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    );
    this.maxConnectionsPerToken = validatePositiveInt(
      "maxConnectionsPerToken",
      options.maxConnectionsPerToken ?? DEFAULT_MAX_CONNECTIONS_PER_TOKEN,
    );
    this.sweepIntervalMs = Math.max(
      5,
      Math.min(
        Math.floor(Math.min(this.keepaliveMs, this.idleTimeoutMs) / 2),
        1_000,
      ),
    );
    this.store = store;
    this.metrics = metrics;
    this.replayBuffer = new BoundedReplayBuffer(replayBufferSize);
  }

  start(): void {
    if (this.unsubscribeStore !== undefined || !this.store.subscribe) {
      return;
    }
    this.unsubscribeStore = this.store.subscribe((change) => {
      this.handleStoreChange(change);
    });
  }

  activeConnections(): number {
    return this.clients.size;
  }

  connect(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    tokenBucket: string,
  ): void {
    this.start();
    const filter = parseEventFilter(url.searchParams);

    const bucket = this.connectionsByToken.get(tokenBucket);
    if (bucket !== undefined && bucket.size >= this.maxConnectionsPerToken) {
      this.metrics?.counter("parabola_api_sse_connections_total", 1, {
        outcome: "rejected",
      });
      throw new HttpRequestError(429, "Too many concurrent event streams");
    }

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    response.flushHeaders();
    response.write(": connected\n\n");

    const now = Date.now();
    const client: ActiveSseClient = {
      response,
      tokenBucket,
      filter,
      lastEventAt: now,
      lastKeepaliveAt: now,
      closed: false,
      detach: () => undefined,
    };

    const onDisconnect = () => {
      this.closeClient(client, "closed_client", false);
    };
    client.detach = () => {
      response.off("close", onDisconnect);
      response.off("error", onDisconnect);
    };
    response.on("close", onDisconnect);
    response.on("error", onDisconnect);

    this.clients.add(client);
    if (bucket !== undefined) {
      bucket.add(client);
    } else {
      this.connectionsByToken.set(tokenBucket, new Set([client]));
    }
    this.metrics?.counter("parabola_api_sse_connections_total", 1, {
      outcome: "opened",
    });
    this.metrics?.gauge(
      "parabola_api_sse_connections_active",
      this.clients.size,
    );
    this.ensureSweepTimer();

    const lastSeq = parseLastEventId(request.headers["last-event-id"]);
    if (lastSeq !== undefined && lastSeq <= this.sequence) {
      for (const entry of this.replayBuffer.after(lastSeq)) {
        if (client.closed) {
          return;
        }
        if (matchesFilter(entry.event, client.filter)) {
          this.deliverToClient(client, entry, now);
        }
      }
    }
  }

  close(): void {
    this.stopSweepTimer();
    if (this.unsubscribeStore !== undefined) {
      this.unsubscribeStore();
      this.unsubscribeStore = undefined;
    }
    for (const client of [...this.clients]) {
      this.closeClient(client, "closed_server", true);
    }
    this.replayBuffer.clear();
  }

  private handleStoreChange(change: TransferRecordChange): void {
    if (change.previousPhase === change.record.phase) {
      return;
    }
    this.sequence += 1;
    const event = transferWebhookEvent(change.record, {
      id: String(this.sequence),
    });
    const entry: BufferedEvent = {
      seq: this.sequence,
      event,
      frame: formatSseFrame(event),
    };
    this.replayBuffer.push(entry);

    if (this.clients.size === 0) {
      return;
    }
    const now = Date.now();
    for (const client of [...this.clients]) {
      if (matchesFilter(event, client.filter)) {
        this.deliverToClient(client, entry, now);
      }
    }
  }

  private deliverToClient(
    client: ActiveSseClient,
    entry: BufferedEvent,
    now: number,
  ): void {
    if (
      client.closed ||
      client.response.writableEnded ||
      client.response.destroyed
    ) {
      this.closeClient(client, "closed_client", false);
      return;
    }
    try {
      client.response.write(entry.frame);
      client.lastEventAt = now;
      this.metrics?.counter("parabola_api_sse_events_sent_total", 1, {
        event_type: entry.event.type,
      });
    } catch {
      this.closeClient(client, "closed_client", false);
      client.response.destroy();
    }
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer !== undefined) {
      return;
    }
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  private stopSweepTimer(): void {
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const client of [...this.clients]) {
      if (
        client.closed ||
        client.response.writableEnded ||
        client.response.destroyed
      ) {
        this.closeClient(client, "closed_client", false);
        continue;
      }
      if (now - client.lastEventAt >= this.idleTimeoutMs) {
        this.closeClient(client, "closed_idle", true);
        continue;
      }
      if (now - client.lastKeepaliveAt >= this.keepaliveMs) {
        try {
          client.response.write(": keepalive\n\n");
          client.lastKeepaliveAt = now;
        } catch {
          this.closeClient(client, "closed_client", false);
          client.response.destroy();
        }
      }
    }
    if (this.clients.size === 0) {
      this.stopSweepTimer();
    }
  }

  private closeClient(
    client: ActiveSseClient,
    outcome: SseCloseOutcome,
    endResponse: boolean,
  ): void {
    if (client.closed) {
      return;
    }
    client.closed = true;
    client.detach();
    this.clients.delete(client);

    const bucket = this.connectionsByToken.get(client.tokenBucket);
    if (bucket !== undefined) {
      bucket.delete(client);
      if (bucket.size === 0) {
        this.connectionsByToken.delete(client.tokenBucket);
      }
    }
    if (this.clients.size === 0) {
      this.stopSweepTimer();
    }

    this.metrics?.counter("parabola_api_sse_connections_total", 1, {
      outcome,
    });
    this.metrics?.gauge(
      "parabola_api_sse_connections_active",
      this.clients.size,
    );

    if (
      endResponse &&
      !client.response.writableEnded &&
      !client.response.destroyed
    ) {
      client.response.end();
    }
  }
}
