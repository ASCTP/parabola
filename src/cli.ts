import { migrateWebhookDelivery } from "./webhooks/attempt-history.js";
import { FileWebhookDeliveryStore } from "./webhooks/file-store.js";
import {
  createApiOpenApiDocument,
  createApiServer,
  createStoreOpenApiDocument,
} from "./api.js";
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
import { FileTransferStore } from "./execution/file-store.js";
import { findStuckTransfers, unquarantineTransfer } from "./execution/stuck.js";
import { RemoteTransferStore } from "./execution/remote-store.js";
import {
  MAX_TRANSFER_PAGE_LIMIT,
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
import { createSettlementRuntime } from "./runtime.js";
import { createStoreServer } from "./store-server.js";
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

const DEFAULT_STORE_DIR = ".parabola/transfers";
const DEFAULT_CURSOR_DIR = ".parabola/cursors";
const DEFAULT_INBOX_DIR = ".parabola/inbox";
const DEFAULT_API_KEYS_FILE = ".parabola/api-keys.json";
const DEFAULT_WEBHOOK_DIR = ".parabola/webhooks/deliveries";
const DEFAULT_ARC_CONFIRMATIONS = 12;
const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_DRAIN_DEADLINE_MS = 10_000;

const USAGE = `Usage: parabola <command> [options]

Commands:
  list       List stored transfer records (--tag, --metadata key=value, --search)
  report     Summarize transfers created in a period by route, speed and phase
  stuck      List stuck or quarantined transfer records
  unquarantine  Clear quarantine on a transfer record
  reconcile  Apply burn, attestation, or mint evidence to a record
  resolve    Read what a burn has already committed to
  inbox      Inspect and attach unmatched or ambiguous indexed events
  simulate   Run pre-flight checks for a transfer without signing
  sync       Advance indexer cursors once or continuously
  serve      Start the HTTP operations API
  store      Start the HTTP store and lease server
  token      Generate strong bearer tokens
  approvals  List, approve, or reject transfers held for approval
  keys       Create, list, revoke, and rotate API keys
  policy     Test a transfer policy against a hypothetical transfer
  openapi    Print the OpenAPI 3.1 JSON description
  doctor     Check deployment prerequisites (RPCs, Iris, store, ports, signers)
  webhooks   Inspect webhook delivery history

Common options:
  --store-dir <path>            Transfer store directory (default: ${DEFAULT_STORE_DIR})
  --store-url <url>             Remote store server URL, or set PARABOLA_STORE_URL
  --store-token <value>         Remote store bearer token, or set PARABOLA_STORE_TOKEN
  --network <name>              mainnet or testnet (default: mainnet)
  --output <table|json|ndjson>  Output format (default: table)
  --json                        Alias for --output json
  --structured-exit-codes       Use the structured exit codes (0 ok, 2 usage, 3 not found, 4 conflict, 5 upstream, 6 partial)

list:
  --phase <list>          Comma-separated transfer phases
  --from <arc|stellar>    Filter by source chain
  --to <arc|stellar>      Filter by destination chain
  --network <name>        Filter by network (mainnet or testnet)
  --recipient <addr>      Filter by recipient address
  --source-address <addr> Filter by source burn address
  --burn-tx <hash>        Filter by burn transaction hash
  --attestation <hash>    Filter by attestation hash
  --mint-tx <hash>        Filter by mint transaction hash
  --created-after <time>  Filter by createdAt >= epoch ms or ISO timestamp
  --created-before <time> Filter by createdAt <= epoch ms or ISO timestamp
  --limit <n>             Page size (1..${MAX_TRANSFER_PAGE_LIMIT})
  --order <asc|desc>      Sort order by creation time (default: asc)
  --cursor <token>        Opaque pagination cursor from a previous page
  --show [key]            Include phase-transition timelines (optionally for one key)

report:
  --from <YYYY-MM-DD>     Required. First day of the period
  --to <YYYY-MM-DD>       Required. Last day of the period, inclusive
  --tz <zone>             IANA time zone the days are in (default: UTC)
  --format <table|json|csv>  Output format (default: table, or json with --json)
unquarantine:
  --key <idempotencyKey>  Required

reconcile:
  --key <idempotencyKey>  Required
  --burn-tx <hash>
  --attestation <hash>
  --mint-tx <hash>

resolve:
  --from <arc|stellar>    Required
  --burn-tx <hash>        Required

inbox:
  list                              List unmatched and ambiguous inbox events
  show <eventId>                    Show details for an inbox event
  attach <eventId> <idempotencyKey> Verify and attach an inbox event to a transfer
  --inbox-dir <path>                Inbox store directory (default: ${DEFAULT_INBOX_DIR})

simulate:
  --from <arc|stellar>    Required
  --to <arc|stellar>      Required
  --amount <usdc>         Required
  --recipient <address>   Required
  --speed <standard|fast> Default: standard
  --source-address <addr> Source address for balance and allowance checks
  --max-fee <usdc>        Max fast fee tolerated before falling back to standard
  --max-wait <seconds>    Max fast wait seconds before falling back to standard
  --arc-rpc-url <url>     Override Arc RPC URL
  --stellar-rpc-url <url> Override Stellar Soroban RPC URL

sync:
  --cursor-dir <path>     Cursor store directory (default: ${DEFAULT_CURSOR_DIR})
  --inbox-dir <path>      Inbox store directory (default: ${DEFAULT_INBOX_DIR})
  --arc-start-block <n>
  --arc-confirmations <n> Default: ${DEFAULT_ARC_CONFIRMATIONS}
  --arc-reorg-window <n>
  --arc-mode <poll|stream> Arc sync mode (default: poll)
  --arc-ws-url <url>      WebSocket endpoint override for Arc streaming
  --stellar-start-ledger <n>
  --no-arc-burns          Disable Arc burn indexing
  --no-arc-mints          Disable Arc mint indexing
  --no-stellar-burns      Disable Stellar burn indexing
  --no-stellar-mints      Disable Stellar mint indexing
  --watch                 Keep running
  --interval <ms>         Watch interval (default: ${DEFAULT_INTERVAL_MS})
  --drain-timeout <ms>    Graceful shutdown drain deadline in ms (default: ${DEFAULT_DRAIN_DEADLINE_MS})

serve:
  --cursor-dir <path>              Cursor store directory (default: ${DEFAULT_CURSOR_DIR})
  --inbox-dir <path>               Inbox store directory (default: ${DEFAULT_INBOX_DIR})
  --webhook-dir <path>             Webhook delivery store directory (optional)
  --host <name>                    Bind address (default: 127.0.0.1)
  --port <n>                       Bind port (default: 8787)
  --token <value>                  Bearer token, or set PARABOLA_API_TOKEN
  --api-keys-file <path>           Also accept API keys from this file (see parabola keys)
  --health-streams <list>          Comma-separated streams for /health (e.g. arc:burns,stellar:mints)
  --arc-max-lag <blocks>           Max Arc block lag before /health reports degraded (default: 50)
  --stellar-max-lag <ledgers>      Max Stellar ledger lag before /health reports degraded (default: 30)
  --indexer-max-staleness <secs>   Max seconds since cursor update before degraded (default: 300)

webhooks failed:
  --webhook-dir <path>            Webhook delivery store directory (default: ${DEFAULT_WEBHOOK_DIR})
  --limit <n>                     Maximum failed deliveries to return
  --show                          Include per-attempt delivery history
  --json                          Print machine-readable JSON

store:
  --store-dir <path>              Transfer store directory (default: ${DEFAULT_STORE_DIR})
  --cursor-dir <path>             Cursor store directory (default: ${DEFAULT_CURSOR_DIR})
  --inbox-dir <path>              Inbox store directory (default: ${DEFAULT_INBOX_DIR})
  --host <name>                   Bind address (default: 127.0.0.1)
  --port <n>                      Bind port (default: 8788)
  --token <value>                 Bearer token, or set PARABOLA_STORE_TOKEN

store migrate:
  --store-dir <path>              Transfer store directory (default: ${DEFAULT_STORE_DIR})
  --cursor-dir <path>             Cursor store directory (default: ${DEFAULT_CURSOR_DIR})
  --webhook-endpoints-dir <path>  Optional webhook endpoints file store directory
  --webhook-deliveries-dir <path> Optional webhook deliveries file store directory
  --backup-dir <path>             Optional base backup directory
  --json                          Print machine-readable JSON

approvals list | approve <key> | reject <key>:
  --approver <id>         Required for approve and reject. Must differ from the requester
  --reason <text>         Reason recorded with the decision
  The approver identity is what the operator passes. The API will check it against
  an approver role once scoped tokens land.
keys create | list | revoke <id> | rotate <id> | usage:
  --keys-file <path>      API key file (default: ${DEFAULT_API_KEYS_FILE})
  --owner <name>          Required for create. Who the key belongs to
  --scope <scope>         Required for create, repeatable: ${API_KEY_SCOPES.join(", ")}
  --name <text>           Label for create
  --expires-in <secs>     Expiry for create
  --overlap <secs>        For rotate: how long the old key keeps working (default: 0)
  The full key is printed once, by create and rotate. Only a salted hash is stored.

policy check:
  --policy <file>         Required. Policy JSON file
  --from <arc|stellar>    Required
  --to <arc|stellar>      Required
  --amount <usdc>         Required
  --recipient <address>   Required
  --source-address <addr> Source address, for source allowlists and per-source limits
  --network <name>        mainnet or testnet (default: mainnet)
  --at <time>             Evaluate as of epoch ms or ISO time (default: now)
  Rolling limits count transfers in the store selected by --store-dir or --store-url.
  Exits 0 when allowed and 4 when denied.

token generate:
  --bytes <n>             Random byte length (default: ${DEFAULT_GENERATED_TOKEN_BYTES}, minimum: 24)
  --json                  Print machine-readable JSON

openapi:
  --server <api|store>    Which OpenAPI 3.1 document to print (default: api)

Exit codes:
  0  Success
  1  General runtime failure (or all tasks failed in a batch)
  2  Invalid usage, unknown command/option, or invalid arguments
  3  Requested resource not found
  4  State, lease, cursor, or evidence conflict
  5  Upstream, network, or retryable service failure
  6  Partial success (some tasks in a batch succeeded, others failed)
`;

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

function assertKnownFlags(parsed: ParsedArgs, allowed: string[]): void {
  const known = new Set(allowed);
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

function openStores(parsed: ParsedArgs): StoreHandles {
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
      stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
    ),
    cursorStore: new FileIndexerCursorStore(
      stringFlag(parsed, "cursor-dir", DEFAULT_CURSOR_DIR) as string,
    ),
    inboxStore: new FileEventInboxStore(
      stringFlag(parsed, "inbox-dir", DEFAULT_INBOX_DIR) as string,
    ),
  };
}

const STORE_OPTIONS = ["store-dir", "store-url", "store-token"];

async function listCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "output",
    "json",
    "show",
    "phase",
    "from",
    "to",
    "network",
    "recipient",
    "source-address",
    "burn-tx",
    "attestation",
    "mint-tx",
    "created-after",
    "created-before",
    "limit",
    "order",
    "cursor",
    "tag",
    "metadata",
    "search",
  ]);
  const { store } = openStores(parsed);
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
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "output",
    "json",
    "from",
    "to",
    "tz",
    "format",
  ]);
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
  assertKnownFlags(parsed, [...STORE_OPTIONS, "output", "json"]);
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
  assertKnownFlags(parsed, [...STORE_OPTIONS, "output", "json", "key"]);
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

async function reconcileCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
  deps: CliDependencies,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "key",
    "burn-tx",
    "attestation",
    "mint-tx",
    "output",
    "json",
  ]);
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

  const { store } = openStores(parsed);
  const runtime = (deps.createRuntime ?? createSettlementRuntime)(store);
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
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "from",
    "burn-tx",
    "network",
    "output",
    "json",
  ]);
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
  assertKnownFlags(parsed, [
    "from",
    "to",
    "amount",
    "recipient",
    "speed",
    "network",
    "source-address",
    "max-fee",
    "max-wait",
    "arc-rpc-url",
    "stellar-rpc-url",
    "output",
    "json",
  ]);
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
    assertKnownFlags(parsed, [...STORE_OPTIONS, "inbox-dir", "output", "json"]);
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
    assertKnownFlags(parsed, [...STORE_OPTIONS, "inbox-dir", "output", "json"]);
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
    assertKnownFlags(parsed, [...STORE_OPTIONS, "inbox-dir", "output", "json"]);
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
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "cursor-dir",
    "inbox-dir",
    "network",
    "arc-start-block",
    "arc-confirmations",
    "arc-reorg-window",
    "arc-mode",
    "arc-ws-url",
    "arc-burns",
    "arc-mints",
    "stellar-start-ledger",
    "stellar-burns",
    "stellar-mints",
    "watch",
    "interval",
    "drain-timeout",
    "output",
    "json",
  ]);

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
  const runtime = (deps.createRuntime ?? createSettlementRuntime)(store);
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

async function serveCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "cursor-dir",
    "inbox-dir",
    "network",
    "webhook-dir",
    "host",
    "port",
    "token",
    "api-keys-file",
    "health-streams",
    "arc-max-lag",
    "stellar-max-lag",
    "indexer-max-staleness",
    "output",
    "json",
  ]);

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
    inboxStore,
    webhookDeliveryStore,
    host: stringFlag(parsed, "host", "127.0.0.1"),
    port: integerFlag(parsed, "port", 8787) as number,
    token: stringFlag(parsed, "token", process.env.PARABOLA_API_TOKEN),
    ...(apiKeysFile ? { apiKeys: new FileApiKeyStore(apiKeysFile) } : {}),
    ...(indexerStreams ? { indexerStreams } : {}),
    ...(indexerThresholds ? { indexerThresholds } : {}),
  });

  return await runUntilSignal(api, io, format);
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
  assertKnownFlags(parsed, ["webhook-dir", "limit", "show", "json"]);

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
  assertKnownFlags(parsed, [
    "store-dir",
    "cursor-dir",
    "webhook-endpoints-dir",
    "webhook-deliveries-dir",
    "backup-dir",
    "output",
    "json",
  ]);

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
  assertKnownFlags(parsed, [
    "store-dir",
    "cursor-dir",
    "inbox-dir",
    "host",
    "port",
    "token",
    "output",
    "json",
  ]);

  const server = createStoreServer({
    transferStore: new FileTransferStore(
      stringFlag(parsed, "store-dir", DEFAULT_STORE_DIR) as string,
    ),
    cursorStore: new FileIndexerCursorStore(
      stringFlag(parsed, "cursor-dir", DEFAULT_CURSOR_DIR) as string,
    ),
    inboxStore: new FileEventInboxStore(
      stringFlag(parsed, "inbox-dir", DEFAULT_INBOX_DIR) as string,
    ),
    host: stringFlag(parsed, "host", "127.0.0.1"),
    port: integerFlag(parsed, "port", 8788) as number,
    token: stringFlag(parsed, "token", process.env.PARABOLA_STORE_TOKEN),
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
    assertKnownFlags(parsed, [...STORE_OPTIONS, "output", "json"]);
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
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "approver",
    "reason",
    "output",
    "json",
  ]);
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
  assertKnownFlags(parsed, [
    "keys-file",
    "owner",
    "scope",
    "name",
    "expires-in",
    "overlap",
    "output",
    "json",
  ]);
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
  assertKnownFlags(parsed, [
    ...STORE_OPTIONS,
    "policy",
    "from",
    "to",
    "amount",
    "recipient",
    "source-address",
    "network",
    "at",
    "output",
    "json",
  ]);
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
  assertKnownFlags(parsed, ["bytes", "output", "json"]);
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
  assertKnownFlags(parsed, ["server"]);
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

async function doctorCommand(
  parsed: ParsedArgs,
  io: CliIo,
  format: CliOutputFormat,
): Promise<CliExitCode> {
  assertKnownFlags(parsed, [
    "network",
    "store-dir",
    "store-url",
    "store-token",
    "api-port",
    "store-port",
    "timeout-ms",
    "output",
    "json",
  ]);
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
      write(io, USAGE.trimEnd());
      return CLI_EXIT_CODES.OK;
    }

    const parsed = parseArgs(rest);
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
    if (command === "webhooks") {
      const [subcommand, ...extra] = parsed.positionals;
      if (extra.length > 0) {
        throw new Error(`Unexpected argument: ${extra[0]}`);
      }
      return await webhooksCommand(subcommand, parsed, io);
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
