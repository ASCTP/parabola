// The operator CLI's commands and flags, defined once. The parser's allowed flags, every
// help screen, the shell completions and the docs page are all read from this list, so a
// flag cannot be accepted by one and missing from another.

import { DEFAULT_GENERATED_TOKEN_BYTES } from "./auth.js";
import { API_KEY_SCOPES } from "./api-keys.js";
import { MAX_TRANSFER_PAGE_LIMIT } from "./execution/query.js";

export const DEFAULT_STORE_DIR = ".parabola/transfers";
export const DEFAULT_CURSOR_DIR = ".parabola/cursors";
export const DEFAULT_INBOX_DIR = ".parabola/inbox";
export const DEFAULT_AUDIT_DIR = ".parabola/audit";
export const DEFAULT_API_KEYS_FILE = ".parabola/api-keys.json";
export const DEFAULT_WEBHOOK_DIR = ".parabola/webhooks/deliveries";
export const DEFAULT_ARC_CONFIRMATIONS = 12;
export const DEFAULT_INTERVAL_MS = 15_000;
export const DEFAULT_DRAIN_DEADLINE_MS = 10_000;

export interface CliFlag {
  name: string;
  /** Placeholder for the value. A flag without one is a switch. */
  value?: string;
  description: string;
  default?: string | number;
  /** The values it accepts, which completion offers. */
  choices?: readonly string[];
  required?: boolean;
  repeatable?: boolean;
  /** Written as --no-<name>, which turns the default on behaviour off. */
  negated?: boolean;
}

export interface CliCommand {
  /** The words that select it, such as "list" or "store migrate". */
  name: string;
  /** Positional arguments after the name, for the usage line. */
  args?: string;
  summary: string;
  flags: readonly CliFlag[];
  examples: readonly string[];
}

const CHAINS = ["arc", "stellar"] as const;
const flag = (
  name: string,
  description: string,
  extra: Partial<CliFlag> = {},
): CliFlag => ({ name, description, ...extra });

const STORE: readonly CliFlag[] = [
  flag("store-dir", "Transfer store directory", {
    value: "path",
    default: DEFAULT_STORE_DIR,
  }),
  flag("store-url", "Remote store server URL, or set PARABOLA_STORE_URL", {
    value: "url",
  }),
  flag("store-token", "Remote store bearer token, or PARABOLA_STORE_TOKEN", {
    value: "value",
  }),
];
export const CLI_OUTPUT_FLAGS: readonly CliFlag[] = [
  flag("output", "Output format", {
    value: "format",
    choices: ["table", "json", "ndjson"],
    default: "table",
  }),
  flag("json", "Alias for --output json"),
];
const NETWORK = flag("network", "Network", {
  value: "name",
  choices: ["mainnet", "testnet"],
  default: "mainnet",
});
const CURSOR_DIR = flag("cursor-dir", "Cursor store directory", {
  value: "path",
  default: DEFAULT_CURSOR_DIR,
});
const INBOX_DIR = flag("inbox-dir", "Inbox store directory", {
  value: "path",
  default: DEFAULT_INBOX_DIR,
});
const AUDIT_DIR = flag("audit-dir", "Audit log directory", {
  value: "path",
  default: DEFAULT_AUDIT_DIR,
});
const HOST = flag("host", "Bind address", {
  value: "name",
  default: "127.0.0.1",
});
const chain = (name: string, description: string, required = false) =>
  flag(name, description, { value: "chain", choices: CHAINS, required });
const hash = (name: string, description: string, required = false) =>
  flag(name, description, { value: "hash", required });
const required = (name: string, value: string, description: string) =>
  flag(name, description, { value, required: true });
const optional = (name: string, value: string, description: string) =>
  flag(name, description, { value });
const inbox = (
  name: string,
  args: string | undefined,
  summary: string,
  example: string,
): CliCommand => ({
  name: `inbox ${name}`,
  ...(args === undefined ? {} : { args }),
  summary,
  flags: [...STORE, INBOX_DIR, ...CLI_OUTPUT_FLAGS],
  examples: [example],
});

const RATE_LIMIT: readonly CliFlag[] = [
  flag("rate-limit-read", "Read requests allowed per interval", {
    value: "n",
  }),
  flag(
    "rate-limit-read-burst",
    "Read burst capacity (default: --rate-limit-read)",
    {
      value: "n",
    },
  ),
  flag("rate-limit-operate", "Operate requests allowed per interval", {
    value: "n",
  }),
  flag(
    "rate-limit-operate-burst",
    "Operate burst capacity (default: --rate-limit-operate)",
    {
      value: "n",
    },
  ),
  flag("rate-limit-interval", "Rate limit refill interval in ms", {
    value: "ms",
    default: 60_000,
  }),
  flag("rate-limit-max-identities", "Max tracked caller identities", {
    value: "n",
    default: 10_000,
  }),
];

const CONFIG: readonly CliFlag[] = [
  flag(
    "config",
    "Path to JSON config file (auto-discovers parabola.config.json)",
    { value: "path" },
  ),
  flag("profile", "Named profile from config file, or set PARABOLA_PROFILE", {
    value: "name",
  }),
];

export const CLI_COMMANDS: readonly CliCommand[] = [
  {
    name: "list",
    summary: "List stored transfer records",
    flags: [
      ...CONFIG,
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      optional("phase", "list", "Comma-separated transfer phases"),
      chain("from", "Filter by source chain"),
      chain("to", "Filter by destination chain"),
      { ...NETWORK, description: "Filter by network", default: undefined },
      optional("recipient", "address", "Filter by recipient address"),
      optional("source-address", "address", "Filter by source burn address"),
      hash("burn-tx", "Filter by burn transaction hash"),
      hash("attestation", "Filter by attestation hash"),
      hash("mint-tx", "Filter by mint transaction hash"),
      optional("created-after", "time", "Created at or after (ms or ISO)"),
      optional("created-before", "time", "Created at or before (ms or ISO)"),
      optional("limit", "n", `Page size (1..${MAX_TRANSFER_PAGE_LIMIT})`),
      flag("order", "Sort order by creation time", {
        value: "order",
        choices: ["asc", "desc"],
        default: "asc",
      }),
      optional("cursor", "token", "Pagination cursor from a previous page"),
      flag("tag", "Only records with this tag", {
        value: "tag",
        repeatable: true,
      }),
      flag("metadata", "Only records with this metadata entry", {
        value: "key=value",
        repeatable: true,
      }),
      optional("search", "text", "Text search over the record"),
      flag("show", "Include phase-transition timelines", {
        value: "key",
      }),
    ],
    examples: [
      "parabola list --phase recoverable,failed --limit 20",
      "parabola list --tag payroll --output json",
    ],
  },
  {
    name: "export",
    summary: "Write transfers created in a time range as NDJSON or CSV",
    flags: [
      ...CONFIG,
      ...STORE,
      optional("from", "time", "Created at or after (ISO 8601 or epoch ms)"),
      optional("to", "time", "Created at or before (ISO 8601 or epoch ms)"),
      flag("format", "Row format (schema in docs/schemas)", {
        value: "format",
        choices: ["ndjson", "csv"],
        default: "ndjson",
      }),
      optional("out", "path", "Write to a file instead of stdout"),
    ],
    examples: [
      "parabola export --from 2026-01-01T00:00:00Z --to 2026-01-31T23:59:59Z --format csv --out settlements.csv",
    ],
  },
  {
    name: "config show",
    summary: "Inspect resolved CLI configuration",
    flags: [...CONFIG, flag("json", "Print machine-readable JSON")],
    examples: ["parabola config show --profile production --json"],
  },
  {
    name: "watch",
    summary: "Live terminal dashboard of transfers and indexer status",
    flags: [
      STORE[0] as CliFlag,
      flag("interval", "Refresh interval in ms", {
        value: "ms",
        default: 2_000,
      }),
      flag("allow-reconcile", "Allow triggering reconcile with 'r' key"),
      flag("json", "Print one snapshot as JSON"),
    ],
    examples: ["parabola watch --interval 5000"],
  },
  {
    name: "reconcile",
    summary: "Apply burn, attestation, or mint evidence to a record",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      AUDIT_DIR,
      optional(
        "key",
        "idempotencyKey",
        "Transfer to reconcile (required unless --stale is set)",
      ),
      hash("burn-tx", "Burn transaction hash"),
      hash("attestation", "Attestation hash"),
      hash("mint-tx", "Mint transaction hash"),
      flag("stale", "Sweep stale non-terminal records in bulk"),
      optional(
        "stale-after",
        "ms",
        "Minimum age before a record is stale (default: 300000)",
      ),
      optional(
        "concurrency",
        "n",
        "Max concurrent reconciliations for --stale (default: 4)",
      ),
      optional(
        "rate-limit",
        "n",
        "Max reconciliations per second for --stale (default: 10)",
      ),
      optional("limit", "n", "Maximum candidate records to sweep with --stale"),
    ],
    examples: [
      "parabola reconcile --key order-123 --mint-tx 0xabc",
      "parabola reconcile --stale --stale-after 600000 --concurrency 8",
    ],
  },
  {
    name: "resolve",
    summary: "Read what a burn has already committed to",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      chain("from", "Source chain of the burn", true),
      hash("burn-tx", "Burn transaction hash", true),
      NETWORK,
    ],
    examples: ["parabola resolve --from arc --burn-tx 0xabc"],
  },
  inbox(
    "list",
    undefined,
    "List unmatched and ambiguous inbox events",
    "parabola inbox list --output json",
  ),
  inbox(
    "show",
    "<eventId>",
    "Show details for an inbox event",
    "parabola inbox show arc:0xabc",
  ),
  inbox(
    "attach",
    "<eventId> <idempotencyKey>",
    "Verify and attach an inbox event to a transfer",
    "parabola inbox attach arc:0xabc order-123",
  ),
  {
    name: "simulate",
    summary: "Run pre-flight checks for a transfer without signing",
    flags: [
      ...CLI_OUTPUT_FLAGS,
      chain("from", "Source chain", true),
      chain("to", "Destination chain", true),
      required("amount", "usdc", "Amount in USDC"),
      required("recipient", "address", "Destination recipient"),
      flag("speed", "Transfer speed", {
        value: "speed",
        choices: ["standard", "fast"],
        default: "standard",
      }),
      NETWORK,
      optional("source-address", "address", "Source for balance checks"),
      optional("max-fee", "usdc", "Max fast fee before using standard"),
      optional("max-wait", "seconds", "Max fast wait before using standard"),
      optional("arc-rpc-url", "url", "Override Arc RPC URL"),
      optional("stellar-rpc-url", "url", "Override Stellar Soroban RPC URL"),
    ],
    examples: [
      "parabola simulate --from arc --to stellar --amount 10 --recipient G...",
    ],
  },
  {
    name: "sync",
    summary: "Advance indexer cursors once or continuously",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      CURSOR_DIR,
      AUDIT_DIR,
      INBOX_DIR,
      NETWORK,
      optional("arc-start-block", "n", "First Arc block to index"),
      flag("arc-confirmations", "Arc confirmations before a block is read", {
        value: "n",
        default: DEFAULT_ARC_CONFIRMATIONS,
      }),
      optional("arc-reorg-window", "n", "Arc blocks re-read for reorgs"),
      flag("arc-mode", "Arc sync mode", {
        value: "mode",
        choices: ["poll", "stream"],
        default: "poll",
      }),
      optional("arc-ws-url", "url", "WebSocket endpoint for Arc streaming"),
      optional(
        "arc-rpc-url",
        "urls",
        "Arc RPC URL or comma-separated list of URLs",
      ),
      optional("stellar-start-ledger", "n", "First Stellar ledger to index"),
      optional(
        "stellar-rpc-url",
        "urls",
        "Stellar RPC URL or comma-separated list of URLs",
      ),
      flag("arc-burns", "Disable Arc burn indexing", { negated: true }),
      flag("arc-mints", "Disable Arc mint indexing", { negated: true }),
      flag("stellar-burns", "Disable Stellar burn indexing", { negated: true }),
      flag("stellar-mints", "Disable Stellar mint indexing", { negated: true }),
      flag("watch", "Keep running"),
      flag("interval", "Watch interval in ms", {
        value: "ms",
        default: DEFAULT_INTERVAL_MS,
      }),
      flag("drain-timeout", "Shutdown drain deadline in ms", {
        value: "ms",
        default: DEFAULT_DRAIN_DEADLINE_MS,
      }),
    ],
    examples: ["parabola sync --network testnet --watch"],
  },
  {
    name: "serve",
    summary: "Start the HTTP operations API",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      CURSOR_DIR,
      AUDIT_DIR,
      INBOX_DIR,
      NETWORK,
      HOST,
      flag("port", "Bind port", { value: "n", default: 8787 }),
      optional("token", "value", "Bearer token, or set PARABOLA_API_TOKEN"),
      optional(
        "api-keys-file",
        "path",
        "Also accept API keys from this file (see parabola keys)",
      ),
      optional("webhook-dir", "path", "Webhook delivery store directory"),
      optional("health-streams", "list", "Streams for /health (arc:burns,...)"),
      flag("arc-max-lag", "Arc block lag before /health is degraded", {
        value: "blocks",
        default: 50,
      }),
      flag("stellar-max-lag", "Stellar ledger lag before degraded", {
        value: "ledgers",
        default: 30,
      }),
      flag("indexer-max-staleness", "Seconds since a cursor moved", {
        value: "seconds",
        default: 300,
      }),
      ...RATE_LIMIT,
    ],
    examples: ["parabola serve --port 8787 --health-streams arc:burns"],
  },
  {
    name: "store",
    summary: "Start the HTTP store and lease server",
    flags: [
      STORE[0] as CliFlag,
      ...CLI_OUTPUT_FLAGS,
      CURSOR_DIR,
      AUDIT_DIR,
      INBOX_DIR,
      HOST,
      flag("port", "Bind port", { value: "n", default: 8788 }),
      optional("token", "value", "Bearer token, or set PARABOLA_STORE_TOKEN"),
      ...RATE_LIMIT,
    ],
    examples: ["parabola store --port 8788"],
  },
  {
    name: "store migrate",
    summary: "Upgrade file stores to the current schema, with backups",
    flags: [
      STORE[0] as CliFlag,
      ...CLI_OUTPUT_FLAGS,
      CURSOR_DIR,
      optional("webhook-endpoints-dir", "path", "Webhook endpoints store"),
      optional("webhook-deliveries-dir", "path", "Webhook deliveries store"),
      optional("backup-dir", "path", "Base backup directory"),
    ],
    examples: ["parabola store migrate --backup-dir .parabola/backups"],
  },
  {
    name: "store prune",
    summary: "Archive and delete old terminal transfer records",
    flags: [
      STORE[0] as CliFlag,
      ...CLI_OUTPUT_FLAGS,
      required(
        "older-than",
        "days",
        "Prune terminal records older than N days",
      ),
      optional("archive-dir", "path", "Directory for daily NDJSON archives"),
      flag("yes", "Execute archival and deletion (default: dry-run)"),
    ],
    examples: [
      "parabola store prune --older-than 90 --archive-dir .parabola/archive --yes",
    ],
  },
  {
    name: "store import",
    summary: "Re-import archived transfer records",
    flags: [
      STORE[0] as CliFlag,
      ...CLI_OUTPUT_FLAGS,
      required("from", "path", "NDJSON archive file or directory"),
    ],
    examples: ["parabola store import --from .parabola/archive"],
  },
  {
    name: "webhooks failed",
    summary: "List failed webhook deliveries",
    flags: [
      optional("webhook-dir", "path", "Webhook delivery store directory"),
      optional("limit", "n", "Maximum failed deliveries to return"),
      flag("show", "Include per-attempt delivery history"),
      ...CLI_OUTPUT_FLAGS,
    ],
    examples: ["parabola webhooks failed --show --limit 10"],
  },
  {
    name: "doctor",
    summary: "Check deployment prerequisites",
    flags: [
      NETWORK,
      ...STORE,
      optional("api-port", "n", "API port to check"),
      optional("store-port", "n", "Store port to check"),
      optional("timeout-ms", "ms", "Per-check timeout in ms"),
      ...CLI_OUTPUT_FLAGS,
    ],
    examples: ["parabola doctor --network testnet --json"],
  },
  {
    name: "openapi",
    summary: "Print the OpenAPI 3.1 JSON description",
    flags: [
      flag("server", "Which OpenAPI document to print", {
        value: "server",
        choices: ["api", "store"],
        default: "api",
      }),
    ],
    examples: ["parabola openapi --server store"],
  },
  {
    name: "token generate",
    summary: "Generate a strong bearer token",
    flags: [
      ...CLI_OUTPUT_FLAGS,
      flag("bytes", "Random byte length, at least 24", {
        value: "n",
        default: DEFAULT_GENERATED_TOKEN_BYTES,
      }),
    ],
    examples: ["parabola token generate --bytes 48"],
  },
  {
    name: "report",
    summary:
      "Summarize transfers created in a period by route, speed and phase",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      required("from", "YYYY-MM-DD", "First day of the period"),
      required("to", "YYYY-MM-DD", "Last day of the period, inclusive"),
      flag("tz", "IANA time zone the days are in", {
        value: "zone",
        default: "UTC",
      }),
      flag("format", "Report format (default: table, or json with --json)", {
        value: "format",
        choices: ["table", "json", "csv"],
      }),
    ],
    examples: ["parabola report --from 2026-01-01 --to 2026-01-31 --tz UTC"],
  },
  {
    name: "stuck",
    summary: "List stuck or quarantined transfer records",
    flags: [...STORE, ...CLI_OUTPUT_FLAGS],
    examples: ["parabola stuck --output json"],
  },
  {
    name: "unquarantine",
    summary: "Clear quarantine on a transfer record",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      required("key", "idempotencyKey", "Transfer to unquarantine"),
    ],
    examples: ["parabola unquarantine --key order-123"],
  },
  {
    name: "keys",
    args: "create | list | revoke <id> | rotate <id> | usage",
    summary: "Create, list, revoke, and rotate API keys",
    flags: [
      ...CLI_OUTPUT_FLAGS,
      flag("keys-file", "API key file", {
        value: "path",
        default: DEFAULT_API_KEYS_FILE,
      }),
      optional("owner", "name", "Who the key belongs to (required for create)"),
      flag(
        "scope",
        "Scope granted to the key, repeatable (required for create)",
        {
          value: "scope",
          choices: API_KEY_SCOPES,
          repeatable: true,
        },
      ),
      optional("name", "text", "Label for create"),
      optional("expires-in", "secs", "Expiry for create"),
      flag("overlap", "For rotate: seconds the old key keeps working", {
        value: "secs",
        default: 0,
      }),
    ],
    examples: [
      "parabola keys create --owner ops --scope parabola:read --expires-in 86400",
    ],
  },
  {
    name: "approvals list",
    summary: "List transfers held for approval",
    flags: [...STORE, ...CLI_OUTPUT_FLAGS],
    examples: ["parabola approvals list --output json"],
  },
  {
    name: "approvals approve",
    args: "<key>",
    summary: "Record an approval for a transfer held for approval",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      required(
        "approver",
        "id",
        "Approver identity, must differ from the requester",
      ),
      optional("reason", "text", "Reason recorded with the decision"),
    ],
    examples: ["parabola approvals approve order-123 --approver ops-lead"],
  },
  {
    name: "approvals reject",
    args: "<key>",
    summary: "Reject a transfer held for approval",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      required(
        "approver",
        "id",
        "Approver identity, must differ from the requester",
      ),
      optional("reason", "text", "Reason recorded with the decision"),
    ],
    examples: ["parabola approvals reject order-123 --approver ops-lead"],
  },
  {
    name: "policy check",
    summary: "Test a transfer policy against a hypothetical transfer",
    flags: [
      ...STORE,
      ...CLI_OUTPUT_FLAGS,
      required("policy", "file", "Policy JSON file"),
      chain("from", "Source chain", true),
      chain("to", "Destination chain", true),
      required("amount", "usdc", "Amount in USDC"),
      required("recipient", "address", "Destination recipient"),
      optional(
        "source-address",
        "address",
        "Source address, for source allowlists and per-source limits",
      ),
      NETWORK,
      optional(
        "at",
        "time",
        "Evaluate as of epoch ms or ISO time (default: now)",
      ),
    ],
    examples: [
      "parabola policy check --policy policy.json --from arc --to stellar --amount 10 --recipient G...",
    ],
  },
  {
    name: "audit list",
    summary: "List tamper-evident audit log entries",
    flags: [
      AUDIT_DIR,
      optional("action", "name", "Filter by action"),
      optional("actor", "name", "Filter by actor"),
      optional("target", "id", "Filter by target"),
      optional("outcome", "ok|error", "Filter by outcome"),
      optional("limit", "n", "Maximum entries to return"),
      optional("offset", "n", "Pagination offset"),
      flag("json", "Print machine-readable JSON"),
    ],
    examples: ["parabola audit list --action transfer.reconcile --limit 20"],
  },
  {
    name: "audit verify",
    summary: "Verify the audit log hash chain",
    flags: [AUDIT_DIR, flag("json", "Print machine-readable JSON")],
    examples: ["parabola audit verify --audit-dir .parabola/audit"],
  },
  {
    name: "completion",
    args: "<bash|zsh|fish>",
    summary: "Print a shell completion script",
    flags: [],
    examples: ["source <(parabola completion bash)"],
  },
];

export const CLI_GLOBAL_FLAGS: readonly CliFlag[] = [
  flag("help", "Show help for the command"),
  flag(
    "structured-exit-codes",
    "Exit 2 to 6 by kind of failure; otherwise any failure exits 1",
  ),
];

export const CLI_EXIT_CODE_DESCRIPTIONS: ReadonlyArray<[number, string]> = [
  [0, "Success"],
  [1, "General runtime failure (or all tasks failed in a batch)"],
  [2, "Invalid usage, unknown command/option, or invalid arguments"],
  [3, "Requested resource not found"],
  [4, "State, lease, cursor, or evidence conflict"],
  [5, "Upstream, network, or retryable service failure"],
  [6, "Partial success (some tasks in a batch succeeded, others failed)"],
];
