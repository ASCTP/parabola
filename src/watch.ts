import type { TransferRecord, TransferStore } from "./execution/contracts.js";
import type { TransferPhase } from "./kernel/state.js";

export const ENTER_ALT_SCREEN = "\x1b[?1049h\x1b[?25l";
export const EXIT_ALT_SCREEN = "\x1b[?25h\x1b[?1049l";
export const CLEAR_HOME = "\x1b[2J\x1b[H";

export interface IndexerStreamLag {
  stream: string;
  position: string;
  lagMs: number;
}

export interface WatchSnapshot {
  now: number;
  transfers: TransferRecord[];
  streams: IndexerStreamLag[];
}

export interface WatchUiState {
  selectedIndex: number;
  detailOpen: boolean;
  allowReconcile: boolean;
  statusMessage?: string;
}

export interface WatchRenderOptions {
  width?: number;
  maxRows?: number;
}

export interface WatchTerminalInput {
  isTTY?: boolean;
  setRawMode?(mode: boolean): void;
  resume?(): void;
  pause?(): void;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface WatchTerminalOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(chunk: string): unknown;
}

export interface RunWatchOptions {
  loadSnapshot: () => Promise<WatchSnapshot>;
  onReconcile?: (record: TransferRecord) => Promise<string>;
  intervalMs?: number;
  allowReconcile?: boolean;
  stdin?: WatchTerminalInput;
  stdout?: WatchTerminalOutput;
  signal?: AbortSignal;
}

const ALL_PHASES: readonly TransferPhase[] = [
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
];

export function formatAge(ageMs: number): string {
  const safe = Math.max(0, Math.floor(ageMs / 1_000));
  if (safe < 60) {
    return `${safe}s`;
  }
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  if (minutes < 60) {
    return `${minutes}m${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) {
    return `${hours}h${remMin}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days}d${remHours}h`;
}

export function hashFragment(hash: string | undefined): string {
  if (!hash) {
    return "-";
  }
  if (hash.length <= 12) {
    return hash;
  }
  return `${hash.slice(0, 6)}..${hash.slice(-4)}`;
}

function fitLine(line: string, width: number): string {
  if (line.length <= width) {
    return line;
  }
  if (width <= 1) {
    return line.slice(0, width);
  }
  return `${line.slice(0, width - 1)}…`;
}

function pad(value: string, width: number): string {
  if (value.length >= width) {
    return value.slice(0, width);
  }
  return value.padEnd(width, " ");
}

export function sortTransfersByUpdated(
  transfers: readonly TransferRecord[],
): TransferRecord[] {
  return [...transfers].sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      a.idempotencyKey.localeCompare(b.idempotencyKey),
  );
}

function phaseSummaryLine(transfers: readonly TransferRecord[]): string {
  const counts = new Map<TransferPhase, number>();
  for (const record of transfers) {
    counts.set(record.phase, (counts.get(record.phase) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const phase of ALL_PHASES) {
    const count = counts.get(phase);
    if (count) {
      parts.push(`${phase}:${count}`);
    }
  }
  return parts.length > 0 ? parts.join(" ") : "none";
}

function streamLagLine(streams: readonly IndexerStreamLag[]): string {
  if (streams.length === 0) {
    return "streams: none";
  }
  return `streams: ${streams
    .map((s) => `${s.stream}@${s.position} (lag ${formatAge(s.lagMs)})`)
    .join(" | ")}`;
}

function renderTransferRow(
  record: TransferRecord,
  now: number,
  prefix: string,
): string {
  return [
    prefix + pad(record.idempotencyKey, 16),
    pad(record.phase, 11),
    pad(`${record.from}->${record.to}`, 12),
    pad(record.amount, 10),
    pad(formatAge(now - record.updatedAt), 7),
    pad(hashFragment(record.burnTxHash), 12),
    hashFragment(record.mintTxHash),
  ].join(" ");
}

function renderDetailPane(
  record: TransferRecord,
  now: number,
  width: number,
): string[] {
  const lines = [
    "-".repeat(width),
    `DETAIL: ${record.idempotencyKey}`,
    `  phase: ${record.phase}  route: ${record.from}->${record.to} (${record.network})  amount: ${record.amount}`,
    `  recipient: ${record.recipient}`,
    `  burnTx: ${record.burnTxHash ?? "-"}`,
    `  attestation: ${record.attestationHash ?? "-"}`,
    `  mintTx: ${record.mintTxHash ?? "-"}`,
    `  timeline: created ${new Date(record.createdAt).toISOString()} | updated ${new Date(record.updatedAt).toISOString()} (age ${formatAge(now - record.updatedAt)})`,
  ];
  if (record.error) {
    lines.push(`  error: ${record.error}`);
  }
  return lines;
}

export function renderWatchFrame(
  snapshot: WatchSnapshot,
  state: WatchUiState,
  options: WatchRenderOptions = {},
): string {
  const width = Math.max(40, options.width ?? 100);
  const maxRows = Math.max(1, options.maxRows ?? 15);
  const sorted = sortTransfersByUpdated(snapshot.transfers);
  const clampedIndex =
    sorted.length === 0
      ? 0
      : Math.max(0, Math.min(state.selectedIndex, sorted.length - 1));

  const lines: string[] = [];
  lines.push(
    `PARABOLA WATCH  total:${sorted.length}  phases:[${phaseSummaryLine(sorted)}]`,
  );
  lines.push(streamLagLine(snapshot.streams));
  lines.push("=".repeat(width));
  lines.push(
    [
      "  " + pad("KEY", 16),
      pad("PHASE", 11),
      pad("ROUTE", 12),
      pad("AMOUNT", 10),
      pad("AGE", 7),
      pad("BURN", 12),
      "MINT",
    ].join(" "),
  );

  if (sorted.length === 0) {
    lines.push("  No transfers.");
  } else {
    const visible = sorted.slice(0, maxRows);
    for (let i = 0; i < visible.length; i += 1) {
      const record = visible[i] as TransferRecord;
      const prefix = i === clampedIndex ? "> " : "  ";
      lines.push(renderTransferRow(record, snapshot.now, prefix));
    }
  }

  if (state.detailOpen && sorted[clampedIndex]) {
    lines.push(
      ...renderDetailPane(
        sorted[clampedIndex] as TransferRecord,
        snapshot.now,
        width,
      ),
    );
  }

  lines.push("-".repeat(width));
  const reconcileHint = state.allowReconcile ? "[r] reconcile  " : "";
  lines.push(`[j/k or arrows] move  [Enter] details  ${reconcileHint}[q] quit`);
  if (state.statusMessage) {
    lines.push(`status: ${state.statusMessage}`);
  }

  return lines.map((line) => fitLine(line, width)).join("\n");
}

export function renderPlainTable(
  snapshot: WatchSnapshot,
  options: WatchRenderOptions = {},
): string {
  const width = Math.max(40, options.width ?? 100);
  const sorted = sortTransfersByUpdated(snapshot.transfers);
  const lines: string[] = [];
  lines.push(
    `PARABOLA WATCH  total:${sorted.length}  phases:[${phaseSummaryLine(sorted)}]`,
  );
  lines.push(streamLagLine(snapshot.streams));
  lines.push(
    [
      pad("KEY", 16),
      pad("PHASE", 11),
      pad("ROUTE", 12),
      pad("AMOUNT", 10),
      pad("AGE", 7),
      pad("BURN", 12),
      "MINT",
    ].join(" "),
  );
  if (sorted.length === 0) {
    lines.push("No transfers.");
  } else {
    for (const record of sorted) {
      lines.push(renderTransferRow(record, snapshot.now, ""));
    }
  }
  return lines.map((line) => fitLine(line, width)).join("\n");
}

export async function loadWatchSnapshot(
  store: TransferStore,
  streams: readonly IndexerStreamLag[] = [],
  now: number = Date.now(),
): Promise<WatchSnapshot> {
  const transfers = await store.list();
  return {
    now,
    transfers,
    streams: [...streams],
  };
}

export async function runWatch(options: RunWatchOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stdin = options.stdin ?? process.stdin;
  const isTTY = Boolean(stdout.isTTY);

  if (!isTTY) {
    const snapshot = await options.loadSnapshot();
    stdout.write(
      `${renderPlainTable(snapshot, { width: stdout.columns ?? 100 })}\n`,
    );
    return 0;
  }

  const intervalMs = options.intervalMs ?? 2_000;
  const state: WatchUiState = {
    selectedIndex: 0,
    detailOpen: false,
    allowReconcile: Boolean(options.allowReconcile),
  };

  let latestSnapshot: WatchSnapshot = {
    now: Date.now(),
    transfers: [],
    streams: [],
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let resolveExit: (() => void) | undefined;
  let rejectExit: ((error: unknown) => void) | undefined;

  const render = () => {
    const frame = renderWatchFrame(latestSnapshot, state, {
      width: stdout.columns ?? 100,
    });
    stdout.write(`${CLEAR_HOME}${frame}\n`);
  };

  const refresh = async () => {
    latestSnapshot = await options.loadSnapshot();
    const sortedLength = latestSnapshot.transfers.length;
    if (sortedLength === 0) {
      state.selectedIndex = 0;
    } else if (state.selectedIndex >= sortedLength) {
      state.selectedIndex = sortedLength - 1;
    }
    render();
  };

  const stop = () => {
    if (closed) {
      return;
    }
    closed = true;
    resolveExit?.();
  };

  const onKey = (chunk: Buffer | string) => {
    const key = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const sorted = sortTransfersByUpdated(latestSnapshot.transfers);

    if (key === "q" || key === "Q" || key === "\u0003") {
      stop();
      return;
    }
    if (key === "j" || key === "\x1b[B") {
      if (sorted.length > 0) {
        state.selectedIndex = Math.min(
          sorted.length - 1,
          state.selectedIndex + 1,
        );
      }
      render();
      return;
    }
    if (key === "k" || key === "\x1b[A") {
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      render();
      return;
    }
    if (key === "\r" || key === "\n") {
      state.detailOpen = !state.detailOpen;
      render();
      return;
    }
    if (key === "\x1b") {
      state.detailOpen = false;
      render();
      return;
    }
    if (key === "r" || key === "R") {
      if (!state.allowReconcile) {
        state.statusMessage = "Reconcile disabled (pass --allow-reconcile)";
        render();
        return;
      }
      const selected = sorted[state.selectedIndex];
      if (!selected || !options.onReconcile) {
        state.statusMessage = "No transfer selected";
        render();
        return;
      }
      void options
        .onReconcile(selected)
        .then((msg) => {
          state.statusMessage = msg;
          return refresh();
        })
        .catch((err) => {
          state.statusMessage = `reconcile failed: ${err instanceof Error ? err.message : String(err)}`;
          render();
        });
    }
  };

  stdout.write(ENTER_ALT_SCREEN);
  stdin.setRawMode?.(true);
  stdin.resume?.();
  stdin.on("data", onKey);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  options.signal?.addEventListener("abort", stop, { once: true });

  try {
    await refresh();

    await new Promise<void>((resolve, reject) => {
      resolveExit = resolve;
      rejectExit = reject;
      if (closed || options.signal?.aborted) {
        resolve();
        return;
      }
      timer = setInterval(() => {
        void refresh().catch((err) => {
          closed = true;
          rejectExit?.(err);
        });
      }, intervalMs);
    });
  } finally {
    if (timer !== undefined) {
      clearInterval(timer);
    }
    stdin.off("data", onKey);
    stdin.setRawMode?.(false);
    stdin.pause?.();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    options.signal?.removeEventListener("abort", stop);
    stdout.write(EXIT_ALT_SCREEN);
  }

  return 0;
}
