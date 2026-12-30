import { createWriteStream } from "node:fs";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import {
  createDirectoryArchiveSink,
  importArchivedTransfers,
  pruneTransfers,
} from "./execution/prune.js";
import {
  createApiOpenApiDocument,
  createApiServer,
  createStoreOpenApiDocument,
  type RateLimitOptions,
} from "./api.js";
import {
  CLI_COMMANDS,
  DEFAULT_API_KEYS_FILE,
  DEFAULT_ARC_CONFIRMATIONS,
  DEFAULT_AUDIT_DIR,
  DEFAULT_CURSOR_DIR,
  DEFAULT_DRAIN_DEADLINE_MS,
  DEFAULT_INBOX_DIR,
  DEFAULT_INTERVAL_MS,
  DEFAULT_STORE_DIR,
  DEFAULT_WEBHOOK_DIR,
} from "./cli-commands.js";
import { loadCliConfig, maskResolvedConfig } from "./cli-config.js";
import {
  COMPLETION_SHELLS,
  type CompletionShell,
  renderCliUsage,
  renderCommandHelp,
  renderCompletion,
} from "./cli-reference.js";
import { migrateWebhookDelivery } from "./webhooks/attempt-history.js";
import { FileWebhookDeliveryStore } from "./webhooks/file-store.js";
import {
  API_KEY_SCOPES,
  apiKeyInfo,
  createApiKey,
  FileApiKeyStore,
  revokeApiKey,
  rotateApiKey,
} from "./api-keys.js";
import {
  evaluateTransferPolicy,
  loadTransferPolicyFile,
  storeUsage,
} from "./execution/policy.js";
import {
  approveTransfer,
  listPendingApprovals,
  rejectTransfer,
} from "./execution/approvals.js";
import { DEFAULT_GENERATED_TOKEN_BYTES, generateAuthToken } from "./auth.js";
import { parseRpcUrls } from "./rpc-pool.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import {
  CLI_EXIT_CODES,
  type CliErrorPayload,
  type CliExitCode,
  type CliOutputFormat,
  CliUsageError,
  classifyCliError,
  formatCliError,
  formatOutput,
} from "./cli-format.js";
import type { TransferStore } from "./execution/contracts.js";
import { type AuditOutcome, defaultCliActor } from "./execution/audit.js";
import { FileAuditLog } from "./execution/audit-file.js";
import { FileTransferStore } from "./execution/file-store.js";
import { findStuckTransfers, unquarantineTransfer } from "./execution/stuck.js";
import { RemoteTransferStore } from "./execution/remote-store.js";
import { reconcileStale } from "./execution/stale-reconciler.js";
import {
  parseTransferQueryParams,
  queryTransferStore,
} from "./execution/query.js";
import {
  migrateFileStoreDirectory,
  type MigrateDirectoryResult,
  type VersionedRecordKind,
} from "./execution/schema-version.js";
import { MemoryTransferStore } from "./execution/memory-store.js";
import {
  buildSettlementReport,
  formatSettlementReportCsv,
  settlementReportPeriod,
} from "./execution/report.js";
import {
  FileIndexerCursorStore,
  type IndexerCursorStore,
} from "./indexer/cursor.js";
import {
  attachInboxEvent,
  type EventInboxStore,
  FileEventInboxStore,
  serializeInboxEvent,
} from "./indexer/inbox.js";
import { RemoteEventInboxStore } from "./indexer/remote-inbox-store.js";
import { RemoteIndexerCursorStore } from "./indexer/remote-cursor-store.js";
import { InboxEventNotFoundError } from "./indexer/errors.js";
import type {
  IndexerKind,
  IndexerLagThresholds,
  IndexerStreamConfig,
} from "./indexer/status.js";
import { exportTransfers, parseExportFormat } from "./export/index.js";
import { createSettlementRuntime } from "./runtime.js";
import { createStoreServer } from "./store-server.js";
import { loadWatchSnapshot, runWatch } from "./watch.js";
import type {
  ChainId,
  Network,
  SimulateTransferReport,
  TransferSpeed,
} from "./types.js";
import {
  type ArcWorkerStreamOptions,
  createIndexerWorker,
  type IndexerWorker,
  type StellarWorkerStreamOptions,
  type WorkerCycleResult,
} from "./worker.js";

export {
  CLI_EXIT_CODES,
  type CliErrorPayload,
  type CliExitCode,
  type CliOutputFormat,
  CliUsageError,
};

export interface CliIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

export interface CliDependencies {
  createRuntime?: typeof createSettlementRuntime;
  createWorker?: typeof createIndexerWorker;
}

type FlagValue = string | true | false | string[];

function setFlag(
  values: Map<string, FlagValue>,
  name: string,
  value: FlagValue,
): void {
  const existing = values.get(name);
  if (existing === undefined) {
    values.set(name, value);
  } else if (Array.isArray(existing)) {
    existing.push(value as string);
  } else {
    values.set(name, [existing as string, value as string]);
  }
}

interface ParsedArgs {
  values: Map<string, FlagValue>;
  positionals: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const values = new Map<string, FlagValue>();
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    const raw = arg.slice(2);
    if (raw === "") {
      throw new CliUsageError("Invalid empty option");
    }
    const equals = raw.indexOf("=");
    const name = equals === -1 ? raw : raw.slice(0, equals);
    const inline = equals === -1 ? undefined : raw.slice(equals + 1);

    if (name.startsWith("no-")) {
      values.set(name.slice(3), false);
      continue;
    }
    if (inline !== undefined) {
      setFlag(values, name, inline);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      setFlag(values, name, next);
      index += 1;
      continue;
    }
    values.set(name, true);
  }

  return { values, positionals };
}

function bestEffortOutputFormat(argv: string[]): CliOutputFormat {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--json" || arg === "--json=true") {
      return "json";
    }
    if (arg === "--output") {
      const next = argv[index + 1];
      if (next === "table" || next === "json" || next === "ndjson") {
        return next;
      }
    }
    if (arg.startsWith("--output=")) {
      const value = arg.slice("--output=".length);
      if (value === "table" || value === "json" || value === "ndjson") {
        return value;
      }
    }
  }
  return "table";
}

function assertKnownFlags(parsed: ParsedArgs, commandName: string): void {
  const known = new Set(
    CLI_COMMANDS.find((command) => command.name === commandName)?.flags.map(
      (flag) => flag.name,
    ),
  );
  for (const name of parsed.values.keys()) {
    if (!known.has(name)) {
      throw new CliUsageError(`Unknown option: --${name}`, { option: name });
    }
  }
}

function stringFlag(
  parsed: ParsedArgs,
  name: string,
  fallback?: string,
): string | undefined {
  const value = parsed.values.get(name);
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliUsageError(`Option --${name} requires a value`, {
      option: name,
    });
  }
  return value;
}

function repeatedStringFlag(parsed: ParsedArgs, name: string): string[] {
  const value = parsed.values.get(name);
  if (value === undefined) {
    return [];
  }
  const entries = Array.isArray(value) ? value : [value];
  return entries.map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`Option --${name} requires a value`);
    }
    return entry;
  });
}

function requiredStringFlag(parsed: ParsedArgs, name: string): string {
  const value = stringFlag(parsed, name);
  if (value === undefined) {
    throw new CliUsageError(`Missing required option --${name}`, {
      option: name,
    });
  }
  return value;
}

function booleanFlag(
  parsed: ParsedArgs,
  name: string,
  fallback = false,
): boolean {
  const value = parsed.values.get(name);
  if (value === undefined) {
    return fallback;
  }
  if (value === true || value === "true") {
    return true;
  }
  if (value === false || value === "false") {
    return false;
  }
  if (Array.isArray(value)) {
    throw new CliUsageError(`Option --${name} may only be given once`, {
      option: name,
    });
  }
  throw new CliUsageError(`Option --${name} must be true or false`, {
    option: name,
  });
}

function outputFormatFlag(parsed: ParsedArgs): CliOutputFormat {
  const rawOutput = stringFlag(parsed, "output");
  const asJson = booleanFlag(parsed, "json", false);

  if (rawOutput !== undefined) {
    if (
      rawOutput !== "table" &&
      rawOutput !== "json" &&
      rawOutput !== "ndjson"
    ) {
      throw new CliUsageError("--output must be table, json, or ndjson", {
        option: "output",
        value: rawOutput,
      });
    }
    if (asJson && rawOutput !== "json") {
      throw new CliUsageError(
        `Cannot combine --json with --output ${rawOutput}`,
        { option: "output", value: rawOutput },
      );
    }
    return rawOutput;
  }

  return asJson ? "json" : "table";
}

function networkFlag(parsed: ParsedArgs): Network {
  const value = stringFlag(parsed, "network", "mainnet");
  if (value !== "mainnet" && value !== "testnet") {
    throw new CliUsageError("--network must be mainnet or testnet", {
      option: "network",
      value,
    });
  }
  return value;
}

function integerFlag(
  parsed: ParsedArgs,
  name: string,
  fallback?: number,
): number | undefined {
  const value = stringFlag(parsed, name);
  if (value === undefined) {
    return fallback;
  }
  const parsedValue = Number(value);
  if (!Number.isInteger(parsedValue) || parsedValue < 0) {
    throw new CliUsageError(`--${name} must be a non-negative integer`, {
      option: name,
      value,
    });
  }
  return parsedValue;
}

function bigintFlag(parsed: ParsedArgs, name: string): bigint | undefined {
  const value = stringFlag(parsed, name);
  if (value === undefined) {
    return undefined;
  }
  try {
    const parsedValue = BigInt(value);
    if (parsedValue < 0n) {
      throw new Error("negative");
    }
    return parsedValue;
  } catch {
    throw new CliUsageError(`--${name} must be a non-negative integer`, {
      option: name,
      value,
    });
  }
}

function chainFlag(parsed: ParsedArgs): ChainId {
  const value = requiredStringFlag(parsed, "from");
  if (value !== "arc" && value !== "stellar") {
    throw new CliUsageError("--from must be arc or stellar", {
      option: "from",
      value,
    });
  }
  return value;
}

function write(io: CliIo, line: string): void {
  io.stdout.write(`${line}\n`);
}

function writeError(io: CliIo, line: string): void {
  io.stderr.write(`${line}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeCycle(cycle: WorkerCycleResult): string {
  return cycle.tasks
    .map((task) => {
      if (task.ok) {
        return `${task.task}: ok`;
      }
      return `${task.task}: failed (${errorMessage(task.error)})`;
    })
    .join("\n");
}

function cycleExitCode(cycle: WorkerCycleResult): CliExitCode {
  const okCount = cycle.tasks.filter((task) => task.ok).length;
  if (okCount === cycle.tasks.length) {
    return CLI_EXIT_CODES.OK;
  }
  if (okCount > 0) {
    return CLI_EXIT_CODES.PARTIAL;
  }
  return CLI_EXIT_CODES.ERROR;
}

interface StoreHandles {
  store: TransferStore;
  cursorStore: IndexerCursorStore;
  inboxStore: EventInboxStore;
}

function auditLogFor(parsed: ParsedArgs): FileAuditLog {
  return new FileAuditLog(
    stringFlag(parsed, "audit-dir", DEFAULT_AUDIT_DIR) as string,
  );
}

function openStores(
  parsed: ParsedArgs,
  defaultStoreDir: string = DEFAULT_STORE_DIR,
): StoreHandles {
  const storeUrl = stringFlag(
    parsed,
    "store-url",
    process.env.PARABOLA_STORE_URL,
  );
  if (storeUrl !== undefined) {
    const token = stringFlag(
      parsed,
      "store-token",
      process.env.PARABOLA_STORE_TOKEN,
    );
    return {
      store: new RemoteTransferStore({ url: storeUrl, token }),
      cursorStore: new RemoteIndexerCursorStore({ url: storeUrl, token }),
      inboxStore: new RemoteEventInboxStore({ url: storeUrl, token }),
    };
  }
  return {
    store: new FileTransferStore(
      stringFlag(parsed, "store-dir", defaultStoreDir) as string,
    ),
    cursorStore: new FileIndexerCursorStore(
      stringFlag(parsed, "cursor-dir", DEFAULT_CURSOR_DIR) as string,
    ),
    inboxStore: new FileEventInboxStore(
      stringFlag(parsed, "inbox-dir", DEFAULT_INBOX_DIR) as string,
    ),
  };
}

async function configCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  const subcommand = parsed.positionals[0];
  if (subcommand !== "show" || parsed.positionals.length > 1) {
    throw new Error(
      "Usage: parabola config show [--config <path>] [--profile <name>] [--json]",
    );
  }
  assertKnownFlags(parsed, "config show");
  const resolved = await loadCliConfig({
    configPath: stringFlag(parsed, "config"),
    profile: stringFlag(parsed, "profile"),
  });
  const masked = maskResolvedConfig(resolved);
  if (format === "json") {
    write(io, json(masked));
    return CLI_EXIT_CODES.OK;
  }
  write(io, `network: ${masked.network} (${masked.sources.network})`);
  write(io, `store.dir: ${masked.store.dir} (${masked.sources["store.dir"]})`);
  write(
    io,
    `store.cursorDir: ${masked.store.cursorDir} (${masked.sources["store.cursorDir"]})`,
  );
  write(io, `api.host: ${masked.api.host} (${masked.sources["api.host"]})`);
  write(io, `api.port: ${masked.api.port} (${masked.sources["api.port"]})`);
  if (masked.api.token !== undefined) {
    write(
      io,
      `api.token: ${masked.api.token} (${masked.sources["api.token"]})`,
    );
  }
  if (masked.store.token !== undefined) {
    write(
      io,
      `store.token: ${masked.store.token} (${masked.sources["store.token"]})`,
    );
  }
  return CLI_EXIT_CODES.OK;
}

/** An export time bound from a flag: epoch milliseconds or an ISO 8601 time. */
function exportBound(value: string | undefined): number | string | undefined {
  if (value === undefined) return undefined;
  return /^\d+$/.test(value) ? Number(value) : value;
}

/**
 * `parabola export`: streams the transfers created in [--from, --to] as
 * settlement export rows (NDJSON or CSV) to --out or stdout, a store page at
 * a time. The row count goes to stderr so stdout carries only the data.
 */
async function exportCommand(
  parsed: ParsedArgs,
  io: CliIo,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "export");
  const config = await loadCliConfig({
    configPath: stringFlag(parsed, "config"),
    profile: stringFlag(parsed, "profile"),
  });
  const { store } = openStores(parsed, config.store.dir);
  const exportFormat = parseExportFormat(stringFlag(parsed, "format"));
  const from = exportBound(stringFlag(parsed, "from"));
  const to = exportBound(stringFlag(parsed, "to"));
  const out = stringFlag(parsed, "out");

  const output =
    out === undefined
      ? new Writable({
          write(chunk: Buffer | string, _encoding, callback) {
            io.stdout.write(chunk.toString());
            callback();
          },
        })
      : createWriteStream(out, { encoding: "utf8" });

  let result: Awaited<ReturnType<typeof exportTransfers>>;
  try {
    result = await exportTransfers(store, {
      format: exportFormat,
      output,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
  } catch (error) {
    output.destroy();
    throw error;
  }
  output.end();
  await finished(output);
  writeError(
    io,
    `Exported ${result.rowCount} ${result.rowCount === 1 ? "transfer" : "transfers"} (${result.format}, schema ${result.schemaVersion})${out === undefined ? "" : ` to ${out}`}`,
  );
  return CLI_EXIT_CODES.OK;
}

async function listCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "list");
  const config = await loadCliConfig({
    configPath: stringFlag(parsed, "config"),
    profile: stringFlag(parsed, "profile"),
  });
  const { store } = openStores(parsed, config.store.dir);
  const showRaw = parsed.values.get("show");
  const showTimeline = showRaw !== undefined && showRaw !== false;
  const showKey = typeof showRaw === "string" ? showRaw : undefined;

  const flagToParam: ReadonlyArray<readonly [string, string]> = [
    ["phase", "phase"],
    ["from", "from"],
    ["to", "to"],
    ["network", "network"],
    ["recipient", "recipient"],
    ["source-address", "sourceAddress"],
    ["burn-tx", "burnTxHash"],
    ["attestation", "attestationHash"],
    ["mint-tx", "mintTxHash"],
    ["created-after", "createdAfter"],
    ["created-before", "createdBefore"],
    ["limit", "limit"],
    ["order", "order"],
    ["cursor", "cursor"],
  ];

  const params = new URLSearchParams();
  for (const [flag, param] of flagToParam) {
    const val = stringFlag(parsed, flag);
    if (val !== undefined) {
      params.set(param, val);
    }
  }

  const metadata: Record<string, string> = {};
  for (const entry of repeatedStringFlag(parsed, "metadata")) {
    const equals = entry.indexOf("=");
    if (equals <= 0) {
      throw new CliUsageError("Option --metadata must be key=value", {
        option: "metadata",
        value: entry,
      });
    }
    metadata[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  const tags = repeatedStringFlag(parsed, "tag");
  const search = stringFlag(parsed, "search");
  const listQuery = {
    ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
    ...(tags.length === 0 ? {} : { tags }),
    ...(search === undefined ? {} : { search }),
  };

  const query = parseTransferQueryParams(params);
  if (query.hasQuery && Object.keys(listQuery).length > 0) {
    throw new CliUsageError(
      "--metadata, --tag, and --search cannot be combined with paging or field filters",
      { option: "search" },
    );
  }
  let records: Awaited<ReturnType<typeof store.list>>;
  let nextCursor: string | undefined;

  if (showKey !== undefined) {
    if (query.hasQuery || Object.keys(listQuery).length > 0) {
      throw new CliUsageError(
        "A show key lookup cannot be combined with paging or field filters",
        { option: "show" },
      );
    }
    const single = await store.get(showKey);
    records = single ? [single] : [];
  } else if (query.hasQuery) {
    const page = await queryTransferStore(store, query.filter, query.page);
    records = page.transfers;
    nextCursor = page.nextCursor;
  } else {
    records = await store.list(listQuery);
  }

  const payload = query.hasQuery
    ? {
        transfers: records,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      }
    : records;
  const rendered = formatOutput(format, payload, () => {
    if (records.length === 0) {
      return "No transfers.";
    }
    const lines = [
      "KEY\tPHASE\tROUTE\tAMOUNT\tNETWORK\tUPDATED\tTAGS\tMETADATA",
    ];
    for (const record of records) {
      lines.push(
        [
          record.idempotencyKey,
          record.phase,
          `${record.from}->${record.to}`,
          record.amount,
          record.network,
          new Date(record.updatedAt).toISOString(),
          (record.tags ?? []).join(","),
          Object.entries(record.metadata ?? {})
            .map(([key, value]) => `${key}=${value}`)
            .join(","),
        ].join("\t"),
      );
      if (showTimeline) {
        const entries = record.timeline ?? [];
        if (entries.length === 0) {
          lines.push("  timeline: (none)");
        } else {
          lines.push("  timeline:");
          for (const entry of entries) {
            const transition =
              entry.from !== undefined
                ? `${entry.from}->${entry.to}`
                : entry.to;
            const parts = [
              new Date(entry.timestamp).toISOString(),
              transition,
              `source=${entry.source}`,
            ];
            if (entry.evidence?.burnTxHash) {
              parts.push(`burn=${entry.evidence.burnTxHash}`);
            }
            if (entry.evidence?.attestationHash) {
              parts.push(`attestation=${entry.evidence.attestationHash}`);
            }
            if (entry.evidence?.mintTxHash) {
              parts.push(`mint=${entry.evidence.mintTxHash}`);
            }
            if (entry.note) {
              parts.push(`note=${entry.note}`);
            }
            lines.push(`    ${parts.join("  ")}`);
          }
          if (record.timelineTruncated && record.timelineTruncationNote) {
            lines.push(`    note: ${record.timelineTruncationNote}`);
          }
        }
      }
    }
    if (nextCursor !== undefined) {
      lines.push(`nextCursor: ${nextCursor}`);
    }
    return lines.join("\n");
  });

  if (rendered !== "") {
    write(io, rendered);
  }
  return CLI_EXIT_CODES.OK;
}

async function reportCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "report");
  const reportFormat =
    stringFlag(parsed, "format") ?? (format === "table" ? "table" : "json");
  if (
    reportFormat !== "table" &&
    reportFormat !== "json" &&
    reportFormat !== "csv"
  ) {
    throw new CliUsageError("--format must be table, json, or csv", {
      option: "format",
      value: reportFormat,
    });
  }
  let period: ReturnType<typeof settlementReportPeriod>;
  try {
    period = settlementReportPeriod(
      requiredStringFlag(parsed, "from"),
      requiredStringFlag(parsed, "to"),
      stringFlag(parsed, "tz") ?? "UTC",
    );
  } catch (error) {
    if (error instanceof RangeError) {
      const option = error.message.startsWith("Unknown time zone")
        ? "tz"
        : error.message.startsWith("to")
          ? "to"
          : "from";
      throw new CliUsageError(error.message, { option });
    }
    throw error;
  }
  const { store } = openStores(parsed);
  const report = await buildSettlementReport(store, period);

  if (reportFormat === "csv") {
    io.stdout.write(formatSettlementReportCsv(report));
    return CLI_EXIT_CODES.OK;
  }
  const rendered = formatOutput(reportFormat, report, () => {
    const { totals } = report;
    const lines = [
      `Period: ${report.period.start} to ${report.period.end} (${report.period.timeZone})`,
      `Transfers: ${totals.count}, settled ${totals.settled}, failed ${totals.failed}, in flight ${totals.inFlight}`,
      `Amount: ${totals.amount} USDC, quoted fees: ${totals.fee} USDC`,
    ];
    if (report.routes.length > 0) {
      lines.push(
        "",
        "ROUTE\tNETWORK\tSPEED\tCOUNT\tAMOUNT\tFEE\tSUCCESS\tP50_MS\tP90_MS",
        ...report.routes.map((route) =>
          [
            `${route.from}->${route.to}`,
            route.network,
            route.speed,
            route.count,
            route.amount,
            route.fee,
            route.successRatio === null
              ? "-"
              : `${(route.successRatio * 100).toFixed(1)}%`,
            route.durationMs?.p50 ?? "-",
            route.durationMs?.p90 ?? "-",
          ].join("\t"),
        ),
      );
    }
    const stuck = report.inFlight.filter((transfer) => transfer.stuck);
    if (stuck.length > 0) {
      lines.push(
        "",
        "STUCK\tPHASE\tROUTE\tAMOUNT\tUPDATED",
        ...stuck.map((transfer) =>
          [
            transfer.idempotencyKey,
            transfer.phase,
            `${transfer.from}->${transfer.to}`,
            transfer.amount,
            transfer.updatedAt,
          ].join("\t"),
        ),
      );
    }
    return lines.join("\n");
  });
  write(io, rendered);
  return CLI_EXIT_CODES.OK;
}

async function stuckCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "stuck");
  const { store } = openStores(parsed);
  const stuck = await findStuckTransfers(store);

  write(
    io,
    formatOutput(format, stuck, () => {
      if (stuck.length === 0) {
        return "No stuck transfers.";
      }
      const rows = stuck.map((entry) =>
        [
          entry.record.idempotencyKey,
          entry.record.phase,
          String(entry.ageMs),
          String(entry.thresholdMs),
          String(entry.attempts),
          entry.reason,
        ].join("\t"),
      );
      return [
        "KEY\tPHASE\tAGE_MS\tTHRESHOLD_MS\tATTEMPTS\tREASON",
        ...rows,
      ].join("\n");
    }),
  );
  return CLI_EXIT_CODES.OK;
}

async function unquarantineCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "unquarantine");
  const idempotencyKey = requiredStringFlag(parsed, "key");
  const { store } = openStores(parsed);
  const outcome = await unquarantineTransfer(store, idempotencyKey);

  write(
    io,
    formatOutput(format, outcome, () => {
      return `${outcome.record.idempotencyKey}: ${outcome.cleared ? "unquarantined" : "not quarantined"} (${outcome.record.phase})`;
    }),
  );
  return CLI_EXIT_CODES.OK;
}

async function watchCommand(
  parsed: ParsedArgs,
  io: CliIo,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "watch");
  const store = new FileTransferStore(
    stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
  );
  const runtime = createSettlementRuntime(store);

  if (booleanFlag(parsed, "json")) {
    const snapshot = await loadWatchSnapshot(store);
    write(io, json(snapshot));
    return CLI_EXIT_CODES.OK;
  }

  return (await runWatch({
    loadSnapshot: () => loadWatchSnapshot(store),
    intervalMs: integerFlag(parsed, "interval", 2_000),
    allowReconcile: booleanFlag(parsed, "allow-reconcile"),
    stdout: io.stdout,
    onReconcile: async (record) => {
      const outcome = await runtime.reconcile({
        idempotencyKey: record.idempotencyKey,
        evidence: {
          burnTxHash: record.burnTxHash,
          attestationHash: record.attestationHash,
          mintTxHash: record.mintTxHash,
        },
      });
      return `${outcome.record.idempotencyKey}: ${outcome.record.phase} (${outcome.changed ? "changed" : "unchanged"})`;
    },
  })) as CliExitCode;
}

async function reconcileCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
  deps: CliDependencies,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "reconcile");
  const { store } = openStores(parsed);
  if (booleanFlag(parsed, "stale")) {
    const summary = await reconcileStale(store, {
      staleAfterMs: integerFlag(parsed, "stale-after"),
      concurrency: integerFlag(parsed, "concurrency"),
      rateLimitPerSecond: integerFlag(parsed, "rate-limit"),
      limit: integerFlag(parsed, "limit"),
    });
    write(
      io,
      formatOutput(format, summary, () => {
        return `scanned: ${summary.scanned}, repaired: ${summary.repaired}, unchanged: ${summary.unchanged}, skipped: ${summary.skipped}, failed: ${summary.failed}`;
      }),
    );
    return summary.failed > 0 ? CLI_EXIT_CODES.ERROR : CLI_EXIT_CODES.OK;
  }
  const idempotencyKey = requiredStringFlag(parsed, "key");
  const evidence = {
    burnTxHash: stringFlag(parsed, "burn-tx"),
    attestationHash: stringFlag(parsed, "attestation"),
    mintTxHash: stringFlag(parsed, "mint-tx"),
  };
  if (
    evidence.burnTxHash === undefined &&
    evidence.attestationHash === undefined &&
    evidence.mintTxHash === undefined
  ) {
    throw new CliUsageError(
      "At least one of --burn-tx, --attestation, or --mint-tx is required",
    );
  }

  const runtime = (deps.createRuntime ?? createSettlementRuntime)(store, {
    auditLog: auditLogFor(parsed),
    actor: defaultCliActor(),
  });
  const outcome = await runtime.reconcile({ idempotencyKey, evidence });

  write(
    io,
    formatOutput(format, outcome, () => {
      const lines = [
        `${outcome.record.idempotencyKey}: ${outcome.record.phase} (${outcome.changed ? "changed" : "unchanged"})`,
      ];
      if (outcome.result) {
        lines.push(`status: ${outcome.result.status}`);
        if (outcome.result.mintTxHash) {
          lines.push(`mint: ${outcome.result.mintTxHash}`);
        }
      }
      return lines.join("\n");
    }),
  );
  return CLI_EXIT_CODES.OK;
}

async function resolveCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
  deps: CliDependencies,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "resolve");
  const from = chainFlag(parsed);
  const burnTxHash = requiredStringFlag(parsed, "burn-tx");
  const network = networkFlag(parsed);
  const { store } = openStores(parsed);
  const runtime = (deps.createRuntime ?? createSettlementRuntime)(store);
  const resolved = await runtime.resolveBurn({ from, burnTxHash, network });

  write(
    io,
    formatOutput(format, resolved, () => {
      const lines = [
        `source domain: ${resolved.sourceDomain}`,
        `destination domain: ${resolved.destinationDomain}`,
        `amount raw: ${resolved.amountRaw}`,
      ];
      if (resolved.forwardRecipient) {
        lines.push(`forward recipient: ${resolved.forwardRecipient}`);
      }
      lines.push(`attestation: ${resolved.attestation ? "ready" : "pending"}`);
      return lines.join("\n");
    }),
  );
  return CLI_EXIT_CODES.OK;
}

function speedFlag(parsed: ParsedArgs): TransferSpeed {
  const value = stringFlag(parsed, "speed", "standard");
  if (value !== "standard" && value !== "fast") {
    throw new Error("--speed must be standard or fast");
  }
  return value;
}

function formatSimulationTable(report: SimulateTransferReport): string {
  const lines: string[] = [];
  const verdict = report.ok ? "OK" : "FAILED";
  lines.push(
    `Result: ${verdict} (${report.from} -> ${report.to} on ${report.network}, ${report.amount} USDC)`,
  );
  const mode =
    report.transferMode !== null && report.minFinalityThreshold !== null
      ? `${report.transferMode} (finality ${report.minFinalityThreshold})`
      : "unknown";
  const fee = report.fee !== null ? `${report.fee} USDC` : "unknown";
  const approval =
    report.approvalNeeded === null
      ? "unknown"
      : report.approvalNeeded
        ? "yes"
        : "no";
  const singleCall = report.singleCallCompletion ? "yes" : "no";
  lines.push(
    `Mode: ${mode} | Fee: ${fee} | Approval needed: ${approval} | Single-call: ${singleCall}`,
  );
  lines.push("");

  const nameWidth = Math.max(
    "CHECK".length,
    ...report.checks.map((check) => check.name.length),
  );
  const statusWidth = Math.max(
    "STATUS".length,
    ...report.checks.map((check) => check.status.length),
  );
  lines.push(
    `${"CHECK".padEnd(nameWidth)}  ${"STATUS".padEnd(statusWidth)}  REASON`,
  );
  for (const check of report.checks) {
    lines.push(
      `${check.name.padEnd(nameWidth)}  ${check.status.padEnd(statusWidth)}  ${check.reason}`,
    );
  }
  return lines.join("\n");
}

async function simulateCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "simulate");
  const from = requiredStringFlag(parsed, "from") as ChainId;
  const to = requiredStringFlag(parsed, "to") as ChainId;
  const amount = requiredStringFlag(parsed, "amount");
  const recipient = requiredStringFlag(parsed, "recipient");
  const speed = speedFlag(parsed);
  const network = networkFlag(parsed);
  const sourceAddress = stringFlag(parsed, "source-address");
  const maxFee = stringFlag(parsed, "max-fee");
  const maxWait = integerFlag(parsed, "max-wait");
  const arcRpcUrl = stringFlag(parsed, "arc-rpc-url");
  const stellarRpcUrl = stringFlag(parsed, "stellar-rpc-url");

  const options =
    maxFee !== undefined ||
    maxWait !== undefined ||
    arcRpcUrl !== undefined ||
    stellarRpcUrl !== undefined
      ? { maxFee, maxWait, arcRpcUrl, stellarRpcUrl }
      : undefined;

  const runtime = createSettlementRuntime(new MemoryTransferStore());
  const report = await runtime.simulateTransfer({
    from,
    to,
    amount,
    recipient,
    speed,
    network,
    sourceAddress,
    options,
  });

  write(
    io,
    formatOutput(format, report, () => formatSimulationTable(report)),
  );
  return report.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
}

function arcModeFlag(parsed: ParsedArgs): "poll" | "stream" | undefined {
  const value = stringFlag(parsed, "arc-mode");
  if (value === undefined) {
    return undefined;
  }
  if (value !== "poll" && value !== "stream") {
    throw new Error("--arc-mode must be poll or stream");
  }
  return value;
}

function rpcUrlListFlag(
  parsed: ParsedArgs,
  name: string,
): string | string[] | undefined {
  const raw = stringFlag(parsed, name);
  if (raw === undefined) {
    return undefined;
  }
  const urls = parseRpcUrls(raw);
  if (urls.length === 0) {
    throw new Error(`--${name} must contain at least one URL`);
  }
  return urls.length === 1 ? urls[0] : urls;
}

function arcOptions(
  parsed: ParsedArgs,
  network: Network,
): ArcWorkerStreamOptions | undefined {
  const startBlock = bigintFlag(parsed, "arc-start-block");
  if (startBlock === undefined) {
    return undefined;
  }
  return {
    network,
    startBlock,
    confirmations: integerFlag(
      parsed,
      "arc-confirmations",
      DEFAULT_ARC_CONFIRMATIONS,
    ) as number,
    reorgWindow: bigintFlag(parsed, "arc-reorg-window"),
    rpcUrl: rpcUrlListFlag(parsed, "arc-rpc-url"),
    mode: arcModeFlag(parsed),
    wsUrl: stringFlag(parsed, "arc-ws-url"),
    burns: booleanFlag(parsed, "arc-burns", true),
    mints: booleanFlag(parsed, "arc-mints", true),
  };
}

function stellarOptions(
  parsed: ParsedArgs,
  network: Network,
): StellarWorkerStreamOptions | undefined {
  const startLedger = integerFlag(parsed, "stellar-start-ledger");
  if (startLedger === undefined) {
    return undefined;
  }
  return {
    network,
    startLedger,
    rpcUrl: rpcUrlListFlag(parsed, "stellar-rpc-url"),
    burns: booleanFlag(parsed, "stellar-burns", true),
    mints: booleanFlag(parsed, "stellar-mints", true),
  };
}

export async function watchWorkerUntilSignal(
  worker: Pick<IndexerWorker, "start" | "drain">,
  drainDeadlineMs: number,
  io: CliIo,
  signalTarget: {
    once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
    off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  } = process,
): Promise<CliExitCode> {
  return await new Promise<CliExitCode>((resolve, reject) => {
    let settled = false;
    let draining = false;
    const cleanup = () => {
      signalTarget.off("SIGINT", shutdown);
      signalTarget.off("SIGTERM", shutdown);
    };
    const shutdown = () => {
      if (settled || draining) {
        return;
      }
      draining = true;
      cleanup();
      void worker.drain(drainDeadlineMs).then(
        (result) => {
          if (settled) {
            return;
          }
          settled = true;
          if (!result.drained || result.abandoned.length > 0) {
            writeError(
              io,
              `Shutdown drain deadline (${drainDeadlineMs}ms) exceeded; abandoned streams: ${result.abandoned.join(", ")}`,
            );
            resolve(CLI_EXIT_CODES.ERROR);
            return;
          }
          resolve(CLI_EXIT_CODES.OK);
        },
        (error) => {
          if (settled) {
            return;
          }
          settled = true;
          reject(error);
        },
      );
    };

    signalTarget.once("SIGINT", shutdown);
    signalTarget.once("SIGTERM", shutdown);

    void worker.start().then(
      () => {
        if (settled || draining) {
          return;
        }
        settled = true;
        cleanup();
        resolve(CLI_EXIT_CODES.OK);
      },
      (error) => {
        if (settled || draining) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry),
    2,
  );
}

async function inboxCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  const [subcommand, ...args] = parsed.positionals;
  if (!subcommand) {
    throw new Error("inbox requires a subcommand: list, show, or attach");
  }

  const { inboxStore } = openStores(parsed);

  if (subcommand === "list") {
    assertKnownFlags(parsed, "inbox list");
    if (args.length > 0) {
      throw new Error(`Unexpected argument: ${args[0]}`);
    }
    const entries = await inboxStore.list();
    const rendered = formatOutput(
      format,
      entries.map((entry) => serializeInboxEvent(entry)),
      () => {
        if (entries.length === 0) {
          return "No inbox events.";
        }
        const rows = entries.map((entry) =>
          [
            entry.id,
            entry.chain,
            entry.kind,
            entry.network,
            entry.position.toString(),
            entry.reason,
            entry.transactionHash,
          ].join("\t"),
        );
        return ["ID\tCHAIN\tKIND\tNETWORK\tPOSITION\tREASON\tTX", ...rows].join(
          "\n",
        );
      },
    );
    write(io, rendered);
    return CLI_EXIT_CODES.OK;
  }

  if (subcommand === "show") {
    assertKnownFlags(parsed, "inbox show");
    const [eventId, extra] = args;
    if (!eventId) {
      throw new Error("inbox show requires an event id");
    }
    if (extra !== undefined) {
      throw new Error(`Unexpected argument: ${extra}`);
    }
    const entry = await inboxStore.get(eventId);
    if (!entry) {
      throw new InboxEventNotFoundError(eventId);
    }
    const rendered = formatOutput(format, serializeInboxEvent(entry), () =>
      [
        `id: ${entry.id}`,
        `chain: ${entry.chain}`,
        `kind: ${entry.kind}`,
        `network: ${entry.network}`,
        `position: ${entry.position}`,
        `reason: ${entry.reason}`,
        `tx: ${entry.transactionHash}`,
        `event: ${json(serializeInboxEvent(entry).event)}`,
      ].join("\n"),
    );
    write(io, rendered);
    return CLI_EXIT_CODES.OK;
  }

  if (subcommand === "attach") {
    assertKnownFlags(parsed, "inbox attach");
    const [eventId, idempotencyKey, extra] = args;
    if (!eventId || !idempotencyKey) {
      throw new Error("inbox attach requires <eventId> <idempotencyKey>");
    }
    if (extra !== undefined) {
      throw new Error(`Unexpected argument: ${extra}`);
    }
    const { store } = openStores(parsed);
    const attached = await attachInboxEvent({
      store,
      inboxStore,
      eventId,
      idempotencyKey,
    });
    const rendered = formatOutput(
      format,
      {
        event: serializeInboxEvent(attached.event),
        outcome: attached.outcome,
      },
      () =>
        `attached ${attached.event.id} to ${attached.outcome.record.idempotencyKey}: ${attached.outcome.record.phase} (${attached.outcome.changed ? "changed" : "unchanged"})`,
    );
    write(io, rendered);
    return CLI_EXIT_CODES.OK;
  }

  throw new Error(`Unknown inbox subcommand: ${subcommand}`);
}

async function syncCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
  deps: CliDependencies,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "sync");

  const network = networkFlag(parsed);
  const arc = arcOptions(parsed, network);
  const stellar = stellarOptions(parsed, network);
  if (arc === undefined && stellar === undefined) {
    throw new CliUsageError(
      "At least one of --arc-start-block or --stellar-start-ledger is required",
    );
  }

  const intervalMs = integerFlag(parsed, "interval", DEFAULT_INTERVAL_MS);
  if (intervalMs !== undefined && intervalMs <= 0) {
    throw new CliUsageError("--interval must be a positive integer", {
      option: "interval",
      value: intervalMs,
    });
  }

  const hasEnabledStream =
    (arc !== undefined && (arc.burns !== false || arc.mints !== false)) ||
    (stellar !== undefined &&
      (stellar.burns !== false || stellar.mints !== false));
  if (!hasEnabledStream) {
    throw new CliUsageError("At least one indexer stream must be configured");
  }

  const { store, cursorStore, inboxStore } = openStores(parsed);
  const runtime = (deps.createRuntime ?? createSettlementRuntime)(store, {
    auditLog: auditLogFor(parsed),
    actor: defaultCliActor(),
  });
  const watch = booleanFlag(parsed, "watch");
  const drainDeadlineMs = integerFlag(
    parsed,
    "drain-timeout",
    DEFAULT_DRAIN_DEADLINE_MS,
  ) as number;

  const worker = (deps.createWorker ?? createIndexerWorker)({
    runtime,
    cursorStore,
    inboxStore,
    arc,
    stellar,
    intervalMs,
    onCycle: (cycle) => {
      write(
        io,
        formatOutput(format, cycle, () => summarizeCycle(cycle)),
      );
    },
  });

  if (!watch) {
    const cycle = await worker.runOnce();
    return cycleExitCode(cycle);
  }

  writeError(
    io,
    `Watching ${[arc ? "arc" : undefined, stellar ? "stellar" : undefined]
      .filter(Boolean)
      .join(" and ")} on ${network}. Press Ctrl+C to stop.`,
  );

  return await watchWorkerUntilSignal(worker, drainDeadlineMs, io);
}

export function parseHealthStreamsFlag(
  raw: string | undefined,
  network: Network,
): IndexerStreamConfig[] | undefined {
  if (!raw) {
    return undefined;
  }
  const streams: IndexerStreamConfig[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const [chain, kind] = trimmed.split(":");
    if (
      (chain !== "arc" && chain !== "stellar") ||
      (kind !== "burns" && kind !== "mints")
    ) {
      throw new Error(
        `Invalid --health-streams entry "${trimmed}": expected <arc|stellar>:<burns|mints>`,
      );
    }
    streams.push({ chain, kind: kind as IndexerKind, network });
  }
  return streams.length > 0 ? streams : undefined;
}

export function parseIndexerThresholdsFlags(
  parsed: ParsedArgs,
): IndexerLagThresholds | undefined {
  const maxArcBlockLag = bigintFlag(parsed, "arc-max-lag");
  const maxStellarLedgerLag = bigintFlag(parsed, "stellar-max-lag");
  const maxStalenessSeconds = integerFlag(parsed, "indexer-max-staleness");
  if (
    maxArcBlockLag === undefined &&
    maxStellarLedgerLag === undefined &&
    maxStalenessSeconds === undefined
  ) {
    return undefined;
  }
  return {
    ...(maxArcBlockLag !== undefined ? { maxArcBlockLag } : {}),
    ...(maxStellarLedgerLag !== undefined ? { maxStellarLedgerLag } : {}),
    ...(maxStalenessSeconds !== undefined ? { maxStalenessSeconds } : {}),
  };
}

const DEFAULT_RATE_LIMIT_INTERVAL_MS = 60_000;

function rateLimitOptionsFromArgs(
  parsed: ParsedArgs,
): RateLimitOptions | undefined {
  const readRequests = integerFlag(parsed, "rate-limit-read");
  const readBurst = integerFlag(parsed, "rate-limit-read-burst");
  const operateRequests = integerFlag(parsed, "rate-limit-operate");
  const operateBurst = integerFlag(parsed, "rate-limit-operate-burst");
  const intervalMs = integerFlag(
    parsed,
    "rate-limit-interval",
    DEFAULT_RATE_LIMIT_INTERVAL_MS,
  ) as number;
  const maxIdentities = integerFlag(parsed, "rate-limit-max-identities");

  if (readRequests === undefined && operateRequests === undefined) {
    if (readBurst !== undefined || operateBurst !== undefined) {
      throw new Error(
        "Rate limit burst flags require --rate-limit-read or --rate-limit-operate",
      );
    }
    return undefined;
  }

  return {
    ...(readRequests !== undefined
      ? { read: { requests: readRequests, intervalMs, burst: readBurst } }
      : {}),
    ...(operateRequests !== undefined
      ? {
          operate: {
            requests: operateRequests,
            intervalMs,
            burst: operateBurst,
          },
        }
      : {}),
    ...(maxIdentities !== undefined ? { maxIdentities } : {}),
  };
}

async function serveCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "serve");

  const network = networkFlag(parsed);
  const indexerStreams = parseHealthStreamsFlag(
    stringFlag(parsed, "health-streams"),
    network,
  );
  const webhookDir = stringFlag(parsed, "webhook-dir");
  const webhookDeliveryStore = webhookDir
    ? new FileWebhookDeliveryStore(webhookDir)
    : undefined;
  const indexerThresholds = parseIndexerThresholdsFlags(parsed);

  const { store, cursorStore, inboxStore } = openStores(parsed);
  const apiKeysFile = stringFlag(parsed, "api-keys-file");
  const api = createApiServer({
    store,
    cursorStore,
    auditLog: auditLogFor(parsed),
    inboxStore,
    webhookDeliveryStore,
    host: stringFlag(parsed, "host", "127.0.0.1"),
    port: integerFlag(parsed, "port", 8787) as number,
    token: stringFlag(parsed, "token", process.env.PARABOLA_API_TOKEN),
    rateLimit: rateLimitOptionsFromArgs(parsed),
    ...(apiKeysFile ? { apiKeys: new FileApiKeyStore(apiKeysFile) } : {}),
    ...(indexerStreams ? { indexerStreams } : {}),
    ...(indexerThresholds ? { indexerThresholds } : {}),
  });

  return await runUntilSignal(api, io, format);
}

async function storePruneCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "store prune");
  const olderThanDays = integerFlag(parsed, "older-than");
  if (olderThanDays === undefined) {
    throw new CliUsageError("Missing required option --older-than", {
      option: "older-than",
    });
  }
  const store = new FileTransferStore(
    stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
  );
  const archiveDir = stringFlag(parsed, "archive-dir");
  const dryRun = !booleanFlag(parsed, "yes");

  const summary = await pruneTransfers(store, {
    olderThanDays,
    archive: archiveDir ? createDirectoryArchiveSink(archiveDir) : undefined,
    dryRun,
  });

  const rendered = formatOutput(
    format,
    summary,
    () =>
      `${summary.dryRun ? "[dry-run] " : ""}scanned: ${summary.scanned}, eligible: ${summary.eligible}, archived: ${summary.archived}, deleted: ${summary.deleted}, skipped (non-terminal: ${summary.skippedNonTerminal}, too-new: ${summary.skippedTooNew}, leased: ${summary.skippedLeased})`,
  );
  write(io, rendered);
  return CLI_EXIT_CODES.OK;
}

async function storeImportCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "store import");
  const from = requiredStringFlag(parsed, "from");
  const store = new FileTransferStore(
    stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
  );
  const summary = await importArchivedTransfers(store, from);
  const rendered = formatOutput(
    format,
    summary,
    () => `imported: ${summary.imported}, skipped: ${summary.skipped}`,
  );
  write(io, rendered);
  return CLI_EXIT_CODES.OK;
}

async function webhooksCommand(
  subcommand: string | undefined,
  parsed: ParsedArgs,
  io: CliIo,
): Promise<number> {
  if (subcommand !== "failed") {
    throw new Error(
      subcommand
        ? `Unknown webhooks subcommand: ${subcommand}`
        : "Missing webhooks subcommand (expected: failed)",
    );
  }
  assertKnownFlags(parsed, "webhooks failed");

  const store = new FileWebhookDeliveryStore(
    stringFlag(parsed, "webhook-dir", DEFAULT_WEBHOOK_DIR) as string,
  );
  const limit = integerFlag(parsed, "limit");
  const show = booleanFlag(parsed, "show");
  const failed = (await store.listFailed(limit)).map(migrateWebhookDelivery);

  if (booleanFlag(parsed, "json")) {
    write(io, json(failed));
    return 0;
  }

  if (failed.length === 0) {
    write(io, "No failed webhook deliveries.");
    return 0;
  }

  write(io, "ID\tENDPOINT\tEVENT\tATTEMPTS\tSTATUS\tERROR\tUPDATED");
  for (const delivery of failed) {
    write(
      io,
      [
        delivery.id,
        delivery.endpointId,
        delivery.eventId,
        `${delivery.attempts}/${delivery.maxAttempts}`,
        delivery.responseStatus !== undefined
          ? `HTTP ${delivery.responseStatus}`
          : "error",
        delivery.lastError ?? "",
        new Date(delivery.updatedAt).toISOString(),
      ].join("\t"),
    );

    if (show) {
      const history = delivery.attemptLog ?? [];
      if (history.length === 0) {
        write(io, "  attempts: (none recorded)");
      } else {
        for (const entry of history) {
          const status =
            entry.responseStatus !== undefined
              ? `HTTP ${entry.responseStatus}`
              : "network-error";
          const detailParts = [
            `  attempt #${entry.attempt}`,
            new Date(entry.startedAt).toISOString(),
            `${entry.durationMs}ms`,
            entry.outcome,
            status,
          ];
          if (entry.error) {
            detailParts.push(`error=${entry.error}`);
          }
          if (entry.responseBody) {
            detailParts.push(`body=${entry.responseBody}`);
          }
          write(io, detailParts.join(" | "));
        }
      }
    }
  }

  return 0;
}

async function storeMigrateCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "store migrate");

  const backupBase = stringFlag(parsed, "backup-dir");
  const targets: Array<{ kind: VersionedRecordKind; directory: string }> = [
    {
      kind: "transfer",
      directory: stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
    },
    {
      kind: "cursor",
      directory: stringFlag(parsed, "cursor-dir", DEFAULT_CURSOR_DIR) as string,
    },
  ];
  const endpointsDir = stringFlag(parsed, "webhook-endpoints-dir");
  if (endpointsDir) {
    targets.push({ kind: "webhookEndpoint", directory: endpointsDir });
  }
  const deliveriesDir = stringFlag(parsed, "webhook-deliveries-dir");
  if (deliveriesDir) {
    targets.push({ kind: "webhookDelivery", directory: deliveriesDir });
  }

  const results: MigrateDirectoryResult[] = [];
  for (const target of targets) {
    const result = await migrateFileStoreDirectory({
      directory: target.directory,
      kind: target.kind,
      backupDir: backupBase ? `${backupBase}/${target.kind}` : undefined,
    });
    results.push(result);
  }

  const rendered = formatOutput(format, { results }, () =>
    results
      .map((result) => {
        const backup = result.backupDir ? ` (backup: ${result.backupDir})` : "";
        return `${result.kind} (${result.directory}): migrated=${result.migratedFiles}, alreadyCurrent=${result.alreadyCurrentFiles}, total=${result.totalFiles}${backup}`;
      })
      .join("\n"),
  );
  write(io, rendered);
  return CLI_EXIT_CODES.OK;
}

async function storeCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "store");

  const server = createStoreServer({
    transferStore: new FileTransferStore(
      stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
    ),
    auditLog: auditLogFor(parsed),
    cursorStore: new FileIndexerCursorStore(
      stringFlag(parsed, "cursor-dir", DEFAULT_CURSOR_DIR) as string,
    ),
    inboxStore: new FileEventInboxStore(
      stringFlag(parsed, "inbox-dir", DEFAULT_INBOX_DIR) as string,
    ),
    host: stringFlag(parsed, "host", "127.0.0.1"),
    port: integerFlag(parsed, "port", 8788) as number,
    token: stringFlag(parsed, "token", process.env.PARABOLA_STORE_TOKEN),
    rateLimit: rateLimitOptionsFromArgs(parsed),
  });
  return await runUntilSignal(server, io, format);
}

async function approvalsCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  const [action, key, ...extra] = parsed.positionals;
  const usage = () =>
    new CliUsageError(
      "Usage: parabola approvals list | approve <key> --approver <id> | reject <key> --approver <id>",
      { command: "approvals" },
    );
  if (action === "list") {
    if (key !== undefined) {
      throw usage();
    }
    assertKnownFlags(parsed, "approvals list");
    const { store } = openStores(parsed);
    const pending = await listPendingApprovals(store);
    write(
      io,
      formatOutput(format, pending, () =>
        pending.length === 0
          ? "no transfers awaiting approval"
          : pending
              .map((record) => {
                const approval = record.approval;
                const approved = (approval?.approvals ?? []).length;
                return `${record.idempotencyKey}  ${record.amount} ${record.from}->${record.to}  ${approved}/${approval?.required ?? 0} approvals  requested by ${approval?.requestedBy ?? "unknown"}`;
              })
              .join("\n"),
      ),
    );
    return CLI_EXIT_CODES.OK;
  }
  if ((action !== "approve" && action !== "reject") || !key || extra.length) {
    throw usage();
  }
  assertKnownFlags(parsed, `approvals ${action}`);
  const input = {
    approver: requiredStringFlag(parsed, "approver"),
    reason: stringFlag(parsed, "reason"),
  };
  const { store } = openStores(parsed);
  const record =
    action === "approve"
      ? await approveTransfer(store, key, input)
      : await rejectTransfer(store, key, input);
  write(
    io,
    formatOutput(
      format,
      record,
      () =>
        `${record.idempotencyKey}: ${record.phase} (${record.approval?.status})`,
    ),
  );
  return CLI_EXIT_CODES.OK;
}

async function keysCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  const [action, id, ...extra] = parsed.positionals;
  const needsId = action === "revoke" || action === "rotate";
  if (
    !["create", "list", "revoke", "rotate", "usage"].includes(action ?? "") ||
    (needsId ? id === undefined : id !== undefined) ||
    extra.length > 0
  ) {
    throw new CliUsageError(
      "Usage: parabola keys create --owner <name> --scope <scope> | list | revoke <id> | rotate <id> | usage",
      { command: "keys" },
    );
  }
  assertKnownFlags(parsed, "keys");
  const store = new FileApiKeyStore(
    stringFlag(parsed, "keys-file", DEFAULT_API_KEYS_FILE) as string,
  );
  const seconds = (name: string) => {
    const value = integerFlag(parsed, name);
    return value === undefined ? undefined : value * 1000;
  };
  const created = (key: string, record: { id: string; owner: string }) =>
    `${key}\nkey id ${record.id} for ${record.owner}. Store the key now: it is not shown again.`;

  if (action === "create") {
    const expiresIn = seconds("expires-in");
    const name = stringFlag(parsed, "name");
    const result = await createApiKey(store, {
      owner: requiredStringFlag(parsed, "owner"),
      scopes: repeatedStringFlag(parsed, "scope"),
      ...(name === undefined ? {} : { name }),
      ...(expiresIn === undefined ? {} : { expiresAt: Date.now() + expiresIn }),
    });
    write(
      io,
      formatOutput(format, result, () => created(result.key, result.record)),
    );
    return CLI_EXIT_CODES.OK;
  }
  if (action === "rotate") {
    const overlapMs = seconds("overlap");
    const result = await rotateApiKey(store, id as string, {
      ...(overlapMs === undefined ? {} : { overlapMs }),
    });
    write(
      io,
      formatOutput(format, result, () => created(result.key, result.record)),
    );
    return CLI_EXIT_CODES.OK;
  }
  if (action === "revoke") {
    const record = await revokeApiKey(store, id as string);
    write(
      io,
      formatOutput(format, record, () => `revoked ${record.id}`),
    );
    return CLI_EXIT_CODES.OK;
  }
  if (action === "usage") {
    const usage = await store.usage();
    write(
      io,
      formatOutput(format, usage, () =>
        usage
          .map((entry) => `${entry.keyId}  ${entry.routeGroup}  ${entry.count}`)
          .join("\n"),
      ),
    );
    return CLI_EXIT_CODES.OK;
  }
  const keys = (await store.list()).map(apiKeyInfo);
  const now = Date.now();
  write(
    io,
    formatOutput(format, keys, () =>
      keys
        .map((key) => {
          const state =
            key.revokedAt !== undefined && key.revokedAt <= now
              ? "revoked"
              : key.expiresAt !== undefined && key.expiresAt <= now
                ? "expired"
                : "active";
          return `${key.id}  ${key.owner}  ${key.scopes.join(",")}  ${state}`;
        })
        .join("\n"),
    ),
  );
  return CLI_EXIT_CODES.OK;
}

async function policyCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== "check") {
    throw new CliUsageError(
      "Usage: parabola policy check --policy <file> --from <chain> --to <chain> --amount <usdc> --recipient <address>",
      { command: "policy" },
    );
  }
  assertKnownFlags(parsed, "policy check");
  const chain = (name: "from" | "to"): ChainId => {
    const value = requiredStringFlag(parsed, name);
    if (value !== "arc" && value !== "stellar") {
      throw new CliUsageError(`--${name} must be arc or stellar`, {
        option: name,
        value,
      });
    }
    return value;
  };
  const at = stringFlag(parsed, "at");
  const now =
    at === undefined
      ? Date.now()
      : /^\d+$/.test(at)
        ? Number(at)
        : Date.parse(at);
  if (Number.isNaN(now)) {
    throw new CliUsageError("--at must be epoch ms or an ISO time", {
      option: "at",
      value: at,
    });
  }
  const file = requiredStringFlag(parsed, "policy");
  const policy = await loadTransferPolicyFile(file);
  const transfer = {
    from: chain("from"),
    to: chain("to"),
    network: networkFlag(parsed),
    amount: requiredStringFlag(parsed, "amount"),
    recipient: requiredStringFlag(parsed, "recipient"),
    sourceAddress: stringFlag(parsed, "source-address"),
  };
  const { store } = openStores(parsed);
  const decision = await evaluateTransferPolicy(policy, transfer, {
    now,
    usage: storeUsage(store, policy.id),
  });
  write(
    io,
    formatOutput(format, decision, () =>
      decision.allowed
        ? `allowed by policy ${policy.id}`
        : `denied by policy ${policy.id}, rule ${decision.ruleId} (${decision.ruleType}): ${decision.reason}`,
    ),
  );
  return decision.allowed ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.CONFLICT;
}

async function tokenCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== "generate") {
    throw new CliUsageError(
      "Usage: parabola token generate [--bytes <n>] [--json]",
      { command: "token" },
    );
  }
  assertKnownFlags(parsed, "token generate");
  const bytes = integerFlag(
    parsed,
    "bytes",
    DEFAULT_GENERATED_TOKEN_BYTES,
  ) as number;
  const token = generateAuthToken(bytes);
  write(
    io,
    formatOutput(format, { token, bytes }, () => token),
  );
  return CLI_EXIT_CODES.OK;
}

async function openapiCommand(
  parsed: ParsedArgs,
  io: CliIo,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "openapi");
  const target = stringFlag(parsed, "server", "api");
  if (target !== "api" && target !== "store") {
    throw new Error("--server must be api or store");
  }
  const document =
    target === "api"
      ? createApiOpenApiDocument()
      : createStoreOpenApiDocument();
  write(
    io,
    formatOutput("json", document, () => ""),
  );
  return CLI_EXIT_CODES.OK;
}

async function auditListCommand(
  parsed: ParsedArgs,
  io: CliIo,
): Promise<number> {
  assertKnownFlags(parsed, "audit list");
  const outcomeRaw = stringFlag(parsed, "outcome");
  if (
    outcomeRaw !== undefined &&
    outcomeRaw !== "ok" &&
    outcomeRaw !== "error"
  ) {
    throw new Error("--outcome must be ok or error");
  }
  const auditLog = new FileAuditLog(
    stringFlag(parsed, "audit-dir", DEFAULT_AUDIT_DIR) as string,
  );
  const result = await auditLog.list(
    {
      action: stringFlag(parsed, "action"),
      actor: stringFlag(parsed, "actor"),
      target: stringFlag(parsed, "target"),
      outcome: outcomeRaw as AuditOutcome | undefined,
    },
    {
      limit: integerFlag(parsed, "limit"),
      offset: integerFlag(parsed, "offset"),
    },
  );

  if (booleanFlag(parsed, "json")) {
    write(io, json(result));
    return 0;
  }
  if (result.entries.length === 0) {
    write(io, "No audit entries.");
    return 0;
  }
  write(io, "SEQ\tTIME\tACTOR\tACTION\tTARGET\tOUTCOME");
  for (const entry of result.entries) {
    write(
      io,
      [
        String(entry.sequence),
        new Date(entry.timestamp).toISOString(),
        entry.actor,
        entry.action,
        entry.target ?? "-",
        entry.outcome,
      ].join("\t"),
    );
  }
  return 0;
}

async function auditVerifyCommand(
  parsed: ParsedArgs,
  io: CliIo,
): Promise<number> {
  assertKnownFlags(parsed, "audit verify");
  const auditLog = new FileAuditLog(
    stringFlag(parsed, "audit-dir", DEFAULT_AUDIT_DIR) as string,
  );
  const result = await auditLog.verify();

  if (booleanFlag(parsed, "json")) {
    write(io, json(result));
    return result.valid ? 0 : 1;
  }
  if (result.valid) {
    write(
      io,
      `Audit log valid (${result.count} entries, last hash ${result.lastHash}).`,
    );
    return 0;
  }
  writeError(
    io,
    `Audit log invalid at sequence ${result.sequence} (index ${result.index}): ${result.reason}`,
  );
  return 1;
}

async function runUntilSignal(
  server: {
    listen(): Promise<{ url: string }>;
    close(): Promise<void>;
  },
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  const address = await server.listen();
  write(
    io,
    formatOutput(
      format,
      { status: "listening", url: address.url },
      () => `Listening on ${address.url}`,
    ),
  );

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void server.close().finally(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });

  return CLI_EXIT_CODES.OK;
}

function completionCommand(parsed: ParsedArgs, io: CliIo): CliExitCode {
  const [shell, ...extra] = parsed.positionals;
  assertKnownFlags(parsed, "completion");
  if (
    extra.length > 0 ||
    !COMPLETION_SHELLS.includes(shell as CompletionShell)
  ) {
    throw new CliUsageError(
      `Usage: parabola completion <${COMPLETION_SHELLS.join("|")}>`,
      { command: "completion" },
    );
  }
  write(io, renderCompletion(shell as CompletionShell));
  return CLI_EXIT_CODES.OK;
}

async function doctorCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, "doctor");
  const report = await runDoctor({
    network: networkFlag(parsed),
    storeDir: stringFlag(parsed, "store-dir"),
    storeUrl: stringFlag(parsed, "store-url"),
    storeToken: stringFlag(parsed, "store-token"),
    apiPort: integerFlag(parsed, "api-port"),
    storePort: integerFlag(parsed, "store-port"),
    timeoutMs: integerFlag(parsed, "timeout-ms"),
  });
  write(
    io,
    formatOutput(format, report, () => formatDoctorReport(report)),
  );
  return report.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
}

const STRUCTURED_EXIT_CODES_FLAG = "--structured-exit-codes";

export async function main(
  argv: string[],
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
  deps: CliDependencies = {},
): Promise<number> {
  const structured = argv.includes(STRUCTURED_EXIT_CODES_FLAG);
  const code = await runCli(
    argv.filter((arg) => arg !== STRUCTURED_EXIT_CODES_FLAG),
    io,
    deps,
  );
  if (structured || code === CLI_EXIT_CODES.OK) {
    return code;
  }
  return CLI_EXIT_CODES.ERROR;
}

async function runCli(
  argv: string[],
  io: CliIo,
  deps: CliDependencies,
): Promise<number> {
  const [command, ...rest] = argv;
  let format: CliOutputFormat = bestEffortOutputFormat(rest);

  try {
    if (command === undefined || command === "help" || command === "--help") {
      if (rest[0] === undefined) {
        write(io, renderCliUsage());
        return CLI_EXIT_CODES.OK;
      }
      const help = renderCommandHelp(rest);
      if (help === undefined) {
        throw new CliUsageError(`Unknown command: ${rest[0]}`, {
          command: rest[0],
        });
      }
      write(io, help);
      return CLI_EXIT_CODES.OK;
    }

    const parsed = parseArgs(rest);
    if (parsed.values.has("help")) {
      const help = renderCommandHelp([command, ...parsed.positionals]);
      if (help === undefined) {
        throw new CliUsageError(`Unknown command: ${command}`, { command });
      }
      write(io, help);
      return CLI_EXIT_CODES.OK;
    }
    if (command === "completion") {
      return completionCommand(parsed, io);
    }
    if (command === "token") {
      format = outputFormatFlag(parsed);
      return await tokenCommand(parsed, io, format);
    }
    if (command === "approvals") {
      format = outputFormatFlag(parsed);
      return await approvalsCommand(parsed, io, format);
    }
    if (command === "keys") {
      format = outputFormatFlag(parsed);
      return await keysCommand(parsed, io, format);
    }
    if (command === "policy") {
      format = outputFormatFlag(parsed);
      return await policyCommand(parsed, io, format);
    }
    if (command === "inbox") {
      format = outputFormatFlag(parsed);
      return await inboxCommand(parsed, io, format);
    }
    if (command === "store" && parsed.positionals[0] === "migrate") {
      if (parsed.positionals.length > 1) {
        throw new Error(`Unexpected argument: ${parsed.positionals[1]}`);
      }
      format = outputFormatFlag(parsed);
      return await storeMigrateCommand(parsed, io, format);
    }
    if (command === "store" && parsed.positionals[0] === "prune") {
      if (parsed.positionals.length > 1) {
        throw new Error(`Unexpected argument: ${parsed.positionals[1]}`);
      }
      format = outputFormatFlag(parsed);
      return await storePruneCommand(parsed, io, format);
    }
    if (command === "store" && parsed.positionals[0] === "import") {
      if (parsed.positionals.length > 1) {
        throw new Error(`Unexpected argument: ${parsed.positionals[1]}`);
      }
      format = outputFormatFlag(parsed);
      return await storeImportCommand(parsed, io, format);
    }
    if (command === "webhooks") {
      const [subcommand, ...extra] = parsed.positionals;
      if (extra.length > 0) {
        throw new Error(`Unexpected argument: ${extra[0]}`);
      }
      return await webhooksCommand(subcommand, parsed, io);
    }
    if (command === "audit") {
      const [subcommand, ...subRest] = rest;
      const subParsed = parseArgs(subRest);
      if (subParsed.positionals.length > 0) {
        throw new Error(`Unexpected argument: ${subParsed.positionals[0]}`);
      }
      if (subcommand === "list") {
        return await auditListCommand(subParsed, io);
      }
      if (subcommand === "verify") {
        return await auditVerifyCommand(subParsed, io);
      }
      throw new Error(
        subcommand
          ? `Unknown audit subcommand: ${subcommand}`
          : "Missing audit subcommand (list or verify)",
      );
    }

    if (command === "config") {
      format = outputFormatFlag(parsed);
      return await configCommand(parsed, io, format);
    }
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`Unexpected argument: ${parsed.positionals[0]}`, {
        argument: parsed.positionals[0],
      });
    }

    format = outputFormatFlag(parsed);

    switch (command) {
      case "doctor":
        return await doctorCommand(parsed, io, format);
      case "list":
        return await listCommand(parsed, io, format);
      case "export":
        return await exportCommand(parsed, io);
      case "watch":
        return await watchCommand(parsed, io);
      case "report":
        return await reportCommand(parsed, io, format);
      case "stuck":
        return await stuckCommand(parsed, io, format);
      case "unquarantine":
        return await unquarantineCommand(parsed, io, format);
      case "reconcile":
        return await reconcileCommand(parsed, io, format, deps);
      case "resolve":
        return await resolveCommand(parsed, io, format, deps);
      case "simulate":
        return await simulateCommand(parsed, io, format);
      case "sync":
        return await syncCommand(parsed, io, format, deps);
      case "serve":
        return await serveCommand(parsed, io, format);
      case "store":
        return await storeCommand(parsed, io, format);
      case "openapi":
        return await openapiCommand(parsed, io);
      default:
        throw new CliUsageError(`Unknown command: ${command}`, { command });
    }
  } catch (error) {
    const classified = classifyCliError(error);
    writeError(io, formatCliError(format, classified.payload));
    return classified.exitCode;
  }
}
