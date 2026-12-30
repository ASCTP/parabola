import type { TransferRecord } from "./execution/contracts.js";
import { EXPORT_FORMATS } from "./export/index.js";
import { HttpRequestError } from "./http-json.js";
import {
  anyObjectSchema,
  arraySchema,
  booleanSchema,
  decimalBigIntStringSchema,
  hexHashSchema,
  type JsonSchema,
  literalEnumSchema,
  nonEmptyStringSchema,
  nonNegativeBigIntSchema,
  nonNegativeIntegerSchema,
  numberSchema,
  objectSchema,
  optionalField,
  positiveIntegerSchema,
  refSchema,
  requiredField,
  type Schema,
  stringSchema,
} from "./http-schema.js";
import type { IndexerCursor } from "./indexer/cursor.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface RouteSignature {
  readonly method: HttpMethod;
  readonly path: string;
}

export interface OpenApiParameter {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  description?: string;
  schema: JsonSchema;
}

export interface OpenApiMediaType {
  schema: JsonSchema;
}

export interface OpenApiRequestBody {
  required: boolean;
  description?: string;
  content: Record<string, OpenApiMediaType>;
}

export interface OpenApiResponse {
  description: string;
  content?: Record<string, OpenApiMediaType>;
}

export interface OpenApiOperation {
  operationId: string;
  summary: string;
  description?: string;
  tags?: string[];
  security?: Array<Record<string, string[]>>;
  parameters?: OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  responses: Record<string, OpenApiResponse>;
}

export interface OpenApiPathItem {
  get?: OpenApiOperation;
  post?: OpenApiOperation;
  put?: OpenApiOperation;
  delete?: OpenApiOperation;
}

export interface OpenApiSecurityScheme {
  type: "http";
  scheme: "bearer";
  description?: string;
}

export interface OpenApiDocumentOptions {
  title?: string;
  version?: string;
  serverUrl?: string;
}

export interface OpenApiDocument {
  openapi: "3.1.0";
  jsonSchemaDialect: string;
  info: {
    title: string;
    version: string;
    description: string;
    license: {
      name: string;
      identifier: string;
    };
  };
  servers?: Array<{ url: string }>;
  paths: Record<string, OpenApiPathItem>;
  components: {
    securitySchemes: Record<string, OpenApiSecurityScheme>;
    schemas: Record<string, JsonSchema>;
  };
}

export interface RouteSpec<OpId extends string = string> {
  readonly method: HttpMethod;
  readonly path: string;
  readonly metricRoute: string;
  readonly pattern: RegExp;
  readonly paramNames: readonly string[];
  readonly authenticated: boolean;
  readonly operation: OpenApiOperation & { readonly operationId: OpId };
}

export type RouteMatchResult<OpId extends string> =
  | {
      readonly status: "matched";
      readonly route: RouteSpec<OpId>;
      readonly params: Record<string, string>;
    }
  | {
      readonly status: "method_not_allowed";
      readonly authenticated: boolean;
      readonly metricRoute: string;
    }
  | {
      readonly status: "not_found";
    };

const API_VERSION = "0.5.0";
const JSON_CONTENT_TYPE = "application/json";
const BEARER_SECURITY: Array<Record<string, string[]>> = [{ bearerAuth: [] }];

const networkSchema = literalEnumSchema(
  ["mainnet", "testnet"] as const,
  "Target deployment network.",
);
const chainIdSchema = literalEnumSchema(
  ["arc", "stellar"] as const,
  "Supported settlement chain.",
);
const transferPhaseSchema = literalEnumSchema(
  [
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
  ] as const,
  "Current state machine phase of a transfer record.",
);
const transferModeSchema = literalEnumSchema(
  ["standard", "fast"] as const,
  "Settlement transfer mode.",
);
const transferStatusSchema = literalEnumSchema(
  ["success", "pending", "failed"] as const,
  "Terminal or deferred status of a transfer result.",
);
const indexKindSchema = literalEnumSchema(
  ["burns", "mints"] as const,
  "Chain event stream kind.",
);

const errorResponseSchema = objectSchema(
  {
    error: requiredField(nonEmptyStringSchema("Human-readable error message.")),
  },
  { description: "JSON error payload returned for 4xx and 5xx responses." },
);

const healthResponseSchema = objectSchema(
  {
    status: requiredField(
      literalEnumSchema(["ok"] as const, "Liveness status."),
    ),
  },
  { description: "Service liveness response." },
);

const openApiDocumentSchema = anyObjectSchema(
  "OpenAPI 3.1.0 description document.",
);

const transferResultSchema = objectSchema(
  {
    status: requiredField(refSchema("TransferStatus", transferStatusSchema)),
    transferMode: requiredField(refSchema("TransferMode", transferModeSchema)),
    burnTxHash: requiredField(stringSchema("Source-chain burn tx hash.")),
    attestationHash: requiredField(
      stringSchema("Circle Iris attestation hash, or empty when pending."),
    ),
    mintTxHash: requiredField(
      stringSchema("Destination-chain mint tx hash, or empty when pending."),
    ),
    fee: requiredField(stringSchema("Protocol fee paid for the transfer.")),
    durationMs: requiredField(
      numberSchema("Elapsed transfer duration in milliseconds."),
    ),
  },
  { description: "Completed or pending transfer result." },
);

const transferRecordSchema = objectSchema(
  {
    idempotencyKey: requiredField(
      nonEmptyStringSchema("Caller-supplied unique transfer key."),
    ),
    phase: requiredField(refSchema("TransferPhase", transferPhaseSchema)),
    from: requiredField(refSchema("ChainId", chainIdSchema)),
    to: requiredField(refSchema("ChainId", chainIdSchema)),
    network: requiredField(refSchema("Network", networkSchema)),
    amount: requiredField(nonEmptyStringSchema("Transfer amount.")),
    recipient: requiredField(
      nonEmptyStringSchema("Destination-chain recipient address."),
    ),
    sourceAddress: optionalField(
      nonEmptyStringSchema("Source-chain address submitting the burn."),
    ),
    transferMode: optionalField(refSchema("TransferMode", transferModeSchema)),
    fee: optionalField(stringSchema("Recorded fee string.")),
    burnTxHash: optionalField(nonEmptyStringSchema("Source-chain burn hash.")),
    attestationHash: optionalField(
      nonEmptyStringSchema("Iris attestation hash."),
    ),
    mintTxHash: optionalField(
      nonEmptyStringSchema("Destination-chain mint hash."),
    ),
    error: optionalField(stringSchema("Last recorded error message.")),
    result: optionalField(refSchema("TransferResult", transferResultSchema)),
    createdAt: requiredField(
      nonNegativeIntegerSchema("Creation epoch timestamp in milliseconds."),
    ),
    updatedAt: requiredField(
      nonNegativeIntegerSchema("Last update epoch timestamp in milliseconds."),
    ),
  },
  {
    additionalProperties: true,
    description: "Durable transfer state record.",
  },
);

const transferListResponseSchema = objectSchema(
  {
    transfers: requiredField(
      arraySchema(
        refSchema("TransferRecord", transferRecordSchema),
        "Stored transfer records ordered by creation time.",
      ),
    ),
  },
  { description: "List of stored transfer records." },
);

const transferDetailResponseSchema = objectSchema(
  {
    transfer: requiredField(refSchema("TransferRecord", transferRecordSchema)),
  },
  { description: "Single transfer record response." },
);

const readinessCheckSchema = objectSchema(
  {
    name: requiredField(nonEmptyStringSchema("Readiness check name.")),
    ok: requiredField(booleanSchema("Whether the check passed.")),
    required: requiredField(
      booleanSchema("Whether a failure marks the service not ready."),
    ),
    durationMs: requiredField(numberSchema("Check duration in milliseconds.")),
    reason: optionalField(
      stringSchema("Failure reason when the check did not pass."),
    ),
  },
  { description: "Outcome of one readiness check." },
);

const readinessReportSchema = objectSchema(
  {
    status: requiredField(
      literalEnumSchema(["ok", "not_ready"] as const, "Overall readiness."),
    ),
    checks: requiredField(
      arraySchema(
        refSchema("ReadinessCheck", readinessCheckSchema),
        "Outcome of each readiness check.",
      ),
    ),
  },
  { description: "Readiness probe report." },
);

const inboxEventSchema = objectSchema(
  {
    id: requiredField(nonEmptyStringSchema("Inbox event identifier.")),
    chain: requiredField(refSchema("ChainId", chainIdSchema)),
    kind: requiredField(
      literalEnumSchema(["burn", "mint"] as const, "Chain event kind."),
    ),
    network: requiredField(refSchema("Network", networkSchema)),
    position: requiredField(
      decimalBigIntStringSchema("Block number or ledger sequence."),
    ),
    transactionHash: requiredField(stringSchema("Source transaction hash.")),
    reason: requiredField(
      literalEnumSchema(
        ["unmatched", "ambiguous"] as const,
        "Why the event is held for reconciliation.",
      ),
    ),
    event: requiredField(anyObjectSchema("Decoded chain event payload.")),
    createdAt: requiredField(
      nonNegativeIntegerSchema("Creation epoch timestamp in milliseconds."),
    ),
    updatedAt: requiredField(
      nonNegativeIntegerSchema("Last update epoch timestamp in milliseconds."),
    ),
  },
  { description: "Chain event held for reconciliation in the event inbox." },
);

const inboxListResponseSchema = objectSchema(
  {
    events: requiredField(
      arraySchema(
        refSchema("InboxEvent", inboxEventSchema),
        "Held chain events.",
      ),
    ),
  },
  { description: "List of held chain events." },
);

const inboxEventResponseSchema = objectSchema(
  {
    event: requiredField(refSchema("InboxEvent", inboxEventSchema)),
  },
  { description: "Single held chain event." },
);

const inboxAttachRequestSchema = objectSchema(
  {
    idempotencyKey: requiredField(
      nonEmptyStringSchema("Transfer idempotency key to attach the event to."),
    ),
  },
  { description: "Payload attaching a held event to a transfer." },
);

const inboxAttachResponseSchema = objectSchema(
  {
    event: requiredField(refSchema("InboxEvent", inboxEventSchema)),
    outcome: requiredField(
      anyObjectSchema("Reconciliation outcome for the attached transfer."),
    ),
  },
  { description: "Result of attaching a held event to a transfer." },
);

const inboxPutResponseSchema = objectSchema(
  {
    created: requiredField(
      booleanSchema("True if created; false if the event already existed."),
    ),
  },
  { description: "Result of persisting a held chain event." },
);

const transferDurationsResponseSchema = objectSchema(
  {
    durationsMs: requiredField(
      arraySchema(
        numberSchema("Observed transfer duration in milliseconds."),
        "Recent completed transfer durations.",
      ),
    ),
  },
  { description: "Recent completed transfer durations." },
);

export const reconcileRequestSchema = objectSchema(
  {
    burnTxHash: optionalField(nonEmptyStringSchema("Burn transaction hash.")),
    attestationHash: optionalField(
      nonEmptyStringSchema("Iris attestation hash."),
    ),
    mintTxHash: optionalField(nonEmptyStringSchema("Mint transaction hash.")),
  },
  { description: "Evidence submitted to reconcile a stored transfer." },
);

const reconcileResponseSchema = objectSchema(
  {
    record: requiredField(refSchema("TransferRecord", transferRecordSchema)),
    result: optionalField(refSchema("TransferResult", transferResultSchema)),
    changed: requiredField(
      booleanSchema("Whether the transfer record was updated."),
    ),
  },
  { description: "Result of reconciling transfer evidence." },
);

const indexerSummarySchema = objectSchema(
  {
    reconciled: requiredField(
      arraySchema(
        refSchema("ReconcileResponse", reconcileResponseSchema),
        "Transfers reconciled during the scan.",
      ),
    ),
    unmatched: requiredField(
      arraySchema(stringSchema(), "Event hashes without a matching transfer."),
    ),
    ambiguous: requiredField(
      arraySchema(
        stringSchema(),
        "Event hashes matching multiple transfer records.",
      ),
    ),
    skipped: requiredField(
      arraySchema(stringSchema(), "Event hashes skipped during indexing."),
    ),
    busy: requiredField(
      arraySchema(
        stringSchema(),
        "Transfer keys skipped because another worker holds their lease.",
      ),
    ),
  },
  { description: "Summary of events processed in a single indexing pass." },
);

export const arcIndexRequestSchema = objectSchema(
  {
    network: requiredField(refSchema("Network", networkSchema)),
    fromBlock: requiredField(
      nonNegativeBigIntSchema("Inclusive starting Arc block number."),
    ),
    toBlock: requiredField(
      nonNegativeBigIntSchema("Inclusive ending Arc block number."),
    ),
    rpcUrl: optionalField(nonEmptyStringSchema("Optional Arc RPC endpoint.")),
  },
  { description: "Request payload for scanning an Arc block range." },
);

export const stellarIndexRequestSchema = objectSchema(
  {
    network: requiredField(refSchema("Network", networkSchema)),
    startLedger: requiredField(
      nonNegativeIntegerSchema("Inclusive starting Stellar ledger sequence."),
    ),
    endLedger: requiredField(
      nonNegativeIntegerSchema("Inclusive ending Stellar ledger sequence."),
    ),
    rpcUrl: optionalField(
      nonEmptyStringSchema("Optional Stellar Soroban RPC endpoint."),
    ),
  },
  { description: "Request payload for scanning a Stellar ledger range." },
);

const indexResponseSchema = objectSchema(
  {
    summary: requiredField(refSchema("IndexerSummary", indexerSummarySchema)),
  },
  { description: "Range indexing response." },
);

export const indexerCursorSchema = objectSchema(
  {
    stream: requiredField(nonEmptyStringSchema("Indexer cursor stream name.")),
    blockNumber: requiredField(
      nonNegativeBigIntSchema("Last indexed block or ledger number."),
    ),
    blockHash: requiredField(
      hexHashSchema("32-byte 0x-prefixed hex block or ledger hash."),
    ),
    updatedAt: requiredField(
      nonNegativeIntegerSchema("Cursor update epoch timestamp in ms."),
    ),
    schemaVersion: optionalField(
      positiveIntegerSchema("Schema version for the persisted cursor record."),
    ),
  },
  { description: "Persisted indexer cursor position." },
);

export const arcSyncRequestSchema = objectSchema(
  {
    network: requiredField(refSchema("Network", networkSchema)),
    startBlock: requiredField(
      nonNegativeBigIntSchema("Fallback starting Arc block number."),
    ),
    confirmations: requiredField(
      nonNegativeIntegerSchema("Required block confirmations before indexing."),
    ),
    reorgWindow: optionalField(
      nonNegativeBigIntSchema("Blocks to rewind when a chain reorg occurs."),
    ),
    rpcUrl: optionalField(nonEmptyStringSchema("Optional Arc RPC endpoint.")),
    stream: optionalField(
      nonEmptyStringSchema("Optional cursor stream override."),
    ),
  },
  { description: "Request payload for advancing an Arc indexer cursor." },
);

const arcSyncResultSchema = objectSchema(
  {
    summary: requiredField(refSchema("IndexerSummary", indexerSummarySchema)),
    fromBlock: requiredField(
      decimalBigIntStringSchema("First Arc block scanned (decimal string)."),
    ),
    toBlock: requiredField(
      decimalBigIntStringSchema("Last Arc block scanned (decimal string)."),
    ),
    cursor: optionalField(refSchema("IndexerCursor", indexerCursorSchema)),
    rewound: requiredField(
      booleanSchema("Whether the cursor rewound due to a reorg."),
    ),
  },
  { description: "Arc cursor sync execution result." },
);

const arcSyncResponseSchema = objectSchema(
  {
    result: requiredField(refSchema("ArcSyncResult", arcSyncResultSchema)),
  },
  { description: "Arc sync response." },
);

export const stellarSyncRequestSchema = objectSchema(
  {
    network: requiredField(refSchema("Network", networkSchema)),
    startLedger: requiredField(
      nonNegativeIntegerSchema("Fallback starting Stellar ledger sequence."),
    ),
    rpcUrl: optionalField(
      nonEmptyStringSchema("Optional Stellar Soroban RPC endpoint."),
    ),
    stream: optionalField(
      nonEmptyStringSchema("Optional cursor stream override."),
    ),
  },
  { description: "Request payload for advancing a Stellar indexer cursor." },
);

const stellarSyncResultSchema = objectSchema(
  {
    summary: requiredField(refSchema("IndexerSummary", indexerSummarySchema)),
    fromLedger: requiredField(
      nonNegativeIntegerSchema("First Stellar ledger scanned."),
    ),
    toLedger: requiredField(
      nonNegativeIntegerSchema("Last Stellar ledger scanned."),
    ),
    cursor: optionalField(refSchema("IndexerCursor", indexerCursorSchema)),
  },
  { description: "Stellar cursor sync execution result." },
);

const stellarSyncResponseSchema = objectSchema(
  {
    result: requiredField(
      refSchema("StellarSyncResult", stellarSyncResultSchema),
    ),
  },
  { description: "Stellar sync response." },
);

const createTransferResponseSchema = objectSchema(
  {
    created: requiredField(
      booleanSchema("True if created; false if the key already existed."),
    ),
  },
  { description: "Result of attempting to create a transfer record." },
);

export const leaseRequestSchema = objectSchema(
  {
    owner: requiredField(
      nonEmptyStringSchema("Worker or process identifier claiming the lease."),
    ),
    leaseMs: requiredField(
      positiveIntegerSchema("Lease duration in milliseconds."),
    ),
  },
  { description: "Payload to claim or renew a transfer lease." },
);

export const releaseLeaseRequestSchema = objectSchema(
  {
    owner: requiredField(
      nonEmptyStringSchema("Worker or process identifier releasing the lease."),
    ),
  },
  { description: "Payload to release a held transfer lease." },
);

const transferClaimSchema = objectSchema(
  {
    status: requiredField(
      literalEnumSchema(["claimed", "busy"] as const, "Lease claim outcome."),
    ),
    record: optionalField(refSchema("TransferRecord", transferRecordSchema)),
  },
  { description: "Outcome of claiming a transfer lease." },
);

const renewLeaseResponseSchema = objectSchema(
  {
    renewed: requiredField(
      booleanSchema("Whether the caller still owns and renewed the lease."),
    ),
  },
  { description: "Result of renewing a transfer lease." },
);

const cursorResponseSchema = objectSchema(
  {
    cursor: requiredField(refSchema("IndexerCursor", indexerCursorSchema)),
  },
  { description: "Stored indexer cursor response." },
);

export function parseTransferRecordRequest(value: unknown): TransferRecord {
  return transferRecordSchema.parse(value) as TransferRecord;
}

export function parseIndexerCursorRequest(value: unknown): IndexerCursor {
  return indexerCursorSchema.parse(value) as IndexerCursor;
}

function jsonContent(schemaName: string): Record<string, OpenApiMediaType> {
  return {
    [JSON_CONTENT_TYPE]: {
      schema: { $ref: `#/components/schemas/${schemaName}` },
    },
  };
}

function errorResponse(description: string): OpenApiResponse {
  return {
    description,
    content: jsonContent("ErrorResponse"),
  };
}

function requestBody(
  schemaName: string,
  description: string,
): OpenApiRequestBody {
  return {
    required: true,
    description,
    content: jsonContent(schemaName),
  };
}

function pathParam(
  name: string,
  schema: JsonSchema,
  description: string,
): OpenApiParameter {
  return {
    name,
    in: "path",
    required: true,
    description,
    schema,
  };
}

function commonErrorResponses(
  statuses: readonly number[],
): Record<string, OpenApiResponse> {
  const descriptions: Record<number, string> = {
    400: "Invalid request parameters or JSON body.",
    401: "Missing or invalid bearer token.",
    403: "Request requires bearer token authentication to be configured.",
    404: "Requested resource was not found.",
    405: "HTTP method is not allowed for this route.",
    409: "Conflict with existing transfer, lease, or cursor state.",
    413: "Request body exceeds maxBodyBytes.",
    415: "Content-Type header must be application/json.",
    429: "Too many concurrent streams or authentication failures.",
    500: "Internal server error.",
    501: "Cursor store is not configured on this server.",
  };
  const result: Record<string, OpenApiResponse> = {};
  for (const status of statuses) {
    result[String(status)] = errorResponse(
      descriptions[status] ?? "Error response.",
    );
  }
  return result;
}

function buildComponentSchemas(
  entries: Record<string, Schema<unknown>>,
): Record<string, JsonSchema> {
  const schemas: Record<string, JsonSchema> = {};
  for (const [name, schema] of Object.entries(entries)) {
    schemas[name] = schema.toJsonSchema();
  }
  return schemas;
}

const SHARED_SCHEMAS: Record<string, Schema<unknown>> = {
  ErrorResponse: errorResponseSchema,
  HealthResponse: healthResponseSchema,
  OpenApiDocument: openApiDocumentSchema,
  Network: networkSchema,
  ChainId: chainIdSchema,
  TransferPhase: transferPhaseSchema,
  TransferMode: transferModeSchema,
  TransferStatus: transferStatusSchema,
  TransferResult: transferResultSchema,
  TransferRecord: transferRecordSchema,
  TransferListResponse: transferListResponseSchema,
  TransferDetailResponse: transferDetailResponseSchema,
  TransferDurationsResponse: transferDurationsResponseSchema,
  IndexerCursor: indexerCursorSchema,
  ReadinessCheck: readinessCheckSchema,
  ReadinessReport: readinessReportSchema,
  InboxEvent: inboxEventSchema,
  InboxListResponse: inboxListResponseSchema,
  InboxEventResponse: inboxEventResponseSchema,
  InboxAttachRequest: inboxAttachRequestSchema,
  InboxAttachResponse: inboxAttachResponseSchema,
  InboxPutResponse: inboxPutResponseSchema,
  SimulateTransferReport: anyObjectSchema(
    "Pre-flight transfer simulation report with per-check outcomes.",
  ),
};

const TRANSFER_WEBHOOK_EVENT_TYPES = [
  "transfer.updated",
  "transfer.minted",
  "transfer.pending",
  "transfer.recoverable",
  "transfer.failed",
  "transfer.approval_requested",
  "transfer.approved",
] as const;

const TRANSFER_ROUTES = ["arc->stellar", "stellar->arc"] as const;

const TRANSFER_PHASES = [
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
] as const;

const transferWebhookEventSchema = objectSchema(
  {
    id: requiredField(stringSchema()),
    type: requiredField(literalEnumSchema(TRANSFER_WEBHOOK_EVENT_TYPES)),
    createdAt: requiredField(numberSchema()),
    data: requiredField(refSchema("TransferRecord", transferRecordSchema)),
  },
  { description: "Transfer lifecycle event emitted over Server-Sent Events." },
);

const API_SCHEMAS: Record<string, Schema<unknown>> = {
  ...SHARED_SCHEMAS,
  TransferWebhookEvent: transferWebhookEventSchema,
  ReconcileRequest: reconcileRequestSchema,
  ReconcileResponse: reconcileResponseSchema,
  IndexerSummary: indexerSummarySchema,
  ArcIndexRequest: arcIndexRequestSchema,
  StellarIndexRequest: stellarIndexRequestSchema,
  IndexResponse: indexResponseSchema,
  ArcSyncRequest: arcSyncRequestSchema,
  ArcSyncResult: arcSyncResultSchema,
  ArcSyncResponse: arcSyncResponseSchema,
  StellarSyncRequest: stellarSyncRequestSchema,
  StellarSyncResult: stellarSyncResultSchema,
  StellarSyncResponse: stellarSyncResponseSchema,
};

const STORE_SCHEMAS: Record<string, Schema<unknown>> = {
  ...SHARED_SCHEMAS,
  TransferWebhookEvent: transferWebhookEventSchema,
  CreateTransferResponse: createTransferResponseSchema,
  LeaseRequest: leaseRequestSchema,
  ReleaseLeaseRequest: releaseLeaseRequestSchema,
  TransferClaim: transferClaimSchema,
  RenewLeaseResponse: renewLeaseResponseSchema,
  CursorResponse: cursorResponseSchema,
};

const BEARER_SCHEME: OpenApiSecurityScheme = {
  type: "http",
  scheme: "bearer",
  description:
    "Static bearer token configured via the server token option or environment variable.",
};

const IDEMPOTENCY_KEY_PARAM = pathParam(
  "idempotencyKey",
  nonEmptyStringSchema().toJsonSchema(),
  "URL-encoded transfer idempotency key.",
);
const INDEX_KIND_PARAM = pathParam(
  "kind",
  indexKindSchema.toJsonSchema(),
  "Event stream kind (burns or mints).",
);
const STREAM_PARAM = pathParam(
  "stream",
  nonEmptyStringSchema().toJsonSchema(),
  "URL-encoded indexer cursor stream name.",
);

const INBOX_EVENT_ID_PARAM = pathParam(
  "eventId",
  nonEmptyStringSchema().toJsonSchema(),
  "URL-encoded inbox event identifier.",
);

const METRICS_SECURITY: Array<Record<string, string[]>> = [
  {},
  { bearerAuth: [] },
];

function queryParam(
  name: string,
  required: boolean,
  schema: JsonSchema,
  description: string,
): OpenApiParameter {
  return { name, in: "query", required, description, schema };
}

export type ApiOperationId =
  | "getApiHealth"
  | "getApiLiveness"
  | "getApiReadiness"
  | "getApiMetrics"
  | "getApiOperatorConsole"
  | "getApiOpenApiDocument"
  | "streamTransferEvents"
  | "simulateTransfer"
  | "listTransfers"
  | "exportTransfers"
  | "getSettlementReport"
  | "getTransfer"
  | "reconcileTransfer"
  | "indexArcRange"
  | "indexStellarRange"
  | "syncArcCursor"
  | "syncStellarCursor"
  | "listInboxEvents"
  | "getInboxEvent"
  | "attachInboxEventToTransfer";

export type StoreOperationId =
  | "getStoreHealth"
  | "getStoreLiveness"
  | "getStoreReadiness"
  | "getStoreMetrics"
  | "getStoreOpenApiDocument"
  | "storeStreamTransferEvents"
  | "storeGetTransferDurations"
  | "storeListTransfers"
  | "storeCreateTransfer"
  | "storeGetTransfer"
  | "storePutTransfer"
  | "storeDeleteTransfer"
  | "storeClaimTransferLease"
  | "storeRenewTransferLease"
  | "storeReleaseTransferLease"
  | "storeGetCursor"
  | "storePutCursor"
  | "storeDeleteCursor"
  | "storeListInboxEvents"
  | "storeGetInboxEvent"
  | "storePutInboxEvent"
  | "storeDeleteInboxEvent";

export const API_ROUTE_TABLE: readonly RouteSpec<ApiOperationId>[] = [
  {
    method: "GET",
    path: "/health",
    metricRoute: "/health",
    pattern: /^\/health$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getApiHealth",
      summary: "Check API server liveness",
      tags: ["System"],
      responses: {
        "200": {
          description: "Server is healthy.",
          content: jsonContent("HealthResponse"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/openapi.json",
    metricRoute: "/openapi.json",
    pattern: /^\/openapi\.json$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getApiOpenApiDocument",
      summary: "Fetch the OpenAPI 3.1 description of the operations API",
      tags: ["System"],
      responses: {
        "200": {
          description: "OpenAPI 3.1.0 JSON document.",
          content: jsonContent("OpenApiDocument"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/events",
    metricRoute: "/events",
    pattern: /^\/events$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "streamTransferEvents",
      summary: "Stream live transfer phase updates via Server-Sent Events",
      tags: ["Events"],
      security: BEARER_SECURITY,
      parameters: [
        {
          name: "idempotencyKey",
          in: "query",
          required: false,
          description: "Filter events to a single transfer idempotency key.",
          schema: stringSchema().toJsonSchema(),
        },
        {
          name: "phase",
          in: "query",
          required: false,
          description: "Filter events by transfer phase.",
          schema: literalEnumSchema(TRANSFER_PHASES).toJsonSchema(),
        },
        {
          name: "route",
          in: "query",
          required: false,
          description: "Filter events by transfer route.",
          schema: literalEnumSchema(TRANSFER_ROUTES).toJsonSchema(),
        },
        {
          name: "Last-Event-ID",
          in: "header",
          required: false,
          description: "Resume streaming after the last received event ID.",
          schema: stringSchema().toJsonSchema(),
        },
      ],
      responses: {
        "200": {
          description:
            "Server-Sent Events stream of TransferWebhookEvent payloads.",
          content: {
            "text/event-stream": {
              schema: { $ref: "#/components/schemas/TransferWebhookEvent" },
            },
          },
        },
        ...commonErrorResponses([401, 405, 429, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/transfers",
    metricRoute: "/transfers",
    pattern: /^\/transfers$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "listTransfers",
      summary: "List stored transfer records",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      responses: {
        "200": {
          description: "Stored transfer records.",
          content: jsonContent("TransferListResponse"),
        },
        ...commonErrorResponses([401, 405, 500]),
      },
    },
  },
  // Before GET /transfers/{idempotencyKey}, whose pattern also matches
  // /transfers/export: the first matching entry wins.
  {
    method: "GET",
    path: "/transfers/export",
    metricRoute: "/transfers/export",
    pattern: /^\/transfers\/export$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "exportTransfers",
      summary: "Export settlement rows for a createdAt range as NDJSON or CSV",
      description:
        "The same versioned rows and columns as `parabola export`, oldest first, streamed a store page at a time. A bad format or bound is rejected with 400 before any row is written; a failure after that ends the response early.",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [
        queryParam(
          "format",
          false,
          literalEnumSchema(EXPORT_FORMATS).toJsonSchema(),
          "Output format. Defaults to ndjson.",
        ),
        queryParam(
          "from",
          false,
          stringSchema().toJsonSchema(),
          "Inclusive lower bound on createdAt: epoch milliseconds or an ISO 8601 timestamp.",
        ),
        queryParam(
          "to",
          false,
          stringSchema().toJsonSchema(),
          "Inclusive upper bound on createdAt: epoch milliseconds or an ISO 8601 timestamp.",
        ),
      ],
      responses: {
        "200": {
          description: "Settlement export rows, one per transfer.",
          content: {
            "application/x-ndjson": { schema: { type: "string" } },
            "text/csv": { schema: { type: "string" } },
          },
        },
        ...commonErrorResponses([400, 401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/reports/settlement",
    metricRoute: "/reports/settlement",
    pattern: /^\/reports\/settlement$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "getSettlementReport",
      summary:
        "Summarize transfers created in a period by route, network, speed and phase",
      tags: ["Reports"],
      security: BEARER_SECURITY,
      parameters: [
        queryParam(
          "from",
          true,
          { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          "First day of the period, YYYY-MM-DD.",
        ),
        queryParam(
          "to",
          true,
          { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          "Last day of the period, inclusive, YYYY-MM-DD.",
        ),
        queryParam(
          "tz",
          false,
          { type: "string" },
          "IANA time zone the days are in. Defaults to UTC.",
        ),
        queryParam(
          "format",
          false,
          literalEnumSchema(["json", "csv"]).toJsonSchema(),
          "Response format. Defaults to json.",
        ),
      ],
      responses: {
        "200": {
          description:
            "The settlement report as JSON, or its groups as CSV with the columns from,to,network,speed,phase,count.",
          content: {
            [JSON_CONTENT_TYPE]: { schema: { type: "object" } },
            "text/csv": { schema: { type: "string" } },
          },
        },
        ...commonErrorResponses([400, 401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/transfers/{idempotencyKey}",
    metricRoute: "/transfers/:idempotencyKey",
    pattern: /^\/transfers\/([^/]+)$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "getTransfer",
      summary: "Fetch a transfer record by idempotency key",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      responses: {
        "200": {
          description: "Requested transfer record.",
          content: jsonContent("TransferDetailResponse"),
        },
        ...commonErrorResponses([400, 401, 404, 405, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/transfers/{idempotencyKey}/reconcile",
    metricRoute: "/transfers/:idempotencyKey/reconcile",
    pattern: /^\/transfers\/([^/]+)\/reconcile$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "reconcileTransfer",
      summary: "Apply burn, attestation, or mint evidence to a transfer",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      requestBody: requestBody(
        "ReconcileRequest",
        "Reconciliation evidence hashes.",
      ),
      responses: {
        "200": {
          description: "Reconciliation outcome.",
          content: jsonContent("ReconcileResponse"),
        },
        ...commonErrorResponses([400, 401, 404, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/index/arc/{kind}",
    metricRoute: "/index/:chain/:kind",
    pattern: /^\/index\/arc\/(burns|mints)$/,
    paramNames: ["kind"],
    authenticated: true,
    operation: {
      operationId: "indexArcRange",
      summary: "Index an Arc block range for burns or mints",
      tags: ["Indexer"],
      security: BEARER_SECURITY,
      parameters: [INDEX_KIND_PARAM],
      requestBody: requestBody(
        "ArcIndexRequest",
        "Arc block range parameters.",
      ),
      responses: {
        "200": {
          description: "Arc range indexing summary.",
          content: jsonContent("IndexResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/index/stellar/{kind}",
    metricRoute: "/index/:chain/:kind",
    pattern: /^\/index\/stellar\/(burns|mints)$/,
    paramNames: ["kind"],
    authenticated: true,
    operation: {
      operationId: "indexStellarRange",
      summary: "Index a Stellar ledger range for burns or mints",
      tags: ["Indexer"],
      security: BEARER_SECURITY,
      parameters: [INDEX_KIND_PARAM],
      requestBody: requestBody(
        "StellarIndexRequest",
        "Stellar ledger range parameters.",
      ),
      responses: {
        "200": {
          description: "Stellar range indexing summary.",
          content: jsonContent("IndexResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/sync/arc/{kind}",
    metricRoute: "/sync/:chain/:kind",
    pattern: /^\/sync\/arc\/(burns|mints)$/,
    paramNames: ["kind"],
    authenticated: true,
    operation: {
      operationId: "syncArcCursor",
      summary: "Advance an Arc indexer cursor for burns or mints",
      tags: ["Sync"],
      security: BEARER_SECURITY,
      parameters: [INDEX_KIND_PARAM],
      requestBody: requestBody("ArcSyncRequest", "Arc sync parameters."),
      responses: {
        "200": {
          description: "Arc cursor sync result.",
          content: jsonContent("ArcSyncResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/sync/stellar/{kind}",
    metricRoute: "/sync/:chain/:kind",
    pattern: /^\/sync\/stellar\/(burns|mints)$/,
    paramNames: ["kind"],
    authenticated: true,
    operation: {
      operationId: "syncStellarCursor",
      summary: "Advance a Stellar indexer cursor for burns or mints",
      tags: ["Sync"],
      security: BEARER_SECURITY,
      parameters: [INDEX_KIND_PARAM],
      requestBody: requestBody(
        "StellarSyncRequest",
        "Stellar sync parameters.",
      ),
      responses: {
        "200": {
          description: "Stellar cursor sync result.",
          content: jsonContent("StellarSyncResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/livez",
    metricRoute: "/livez",
    pattern: /^\/livez$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getApiLiveness",
      summary: "Check API event loop liveness",
      tags: ["System"],
      responses: {
        "200": {
          description: "Event loop is responsive.",
          content: jsonContent("HealthResponse"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/readyz",
    metricRoute: "/readyz",
    pattern: /^\/readyz$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getApiReadiness",
      summary: "Check API dependency readiness",
      tags: ["System"],
      responses: {
        "200": {
          description: "All required readiness checks passed.",
          content: jsonContent("ReadinessReport"),
        },
        "503": {
          description: "A required readiness check failed or timed out.",
          content: jsonContent("ReadinessReport"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/metrics",
    metricRoute: "/metrics",
    pattern: /^\/metrics$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getApiMetrics",
      summary: "Export Prometheus metrics",
      description:
        "Requires a bearer token unless the server is configured with metricsPublic.",
      tags: ["System"],
      security: METRICS_SECURITY,
      responses: {
        "200": {
          description: "Prometheus text exposition.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
        ...commonErrorResponses([401, 404, 405, 429]),
      },
    },
  },
  {
    method: "GET",
    path: "/console",
    metricRoute: "/console",
    pattern: /^\/console\/?$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getApiOperatorConsole",
      summary: "Serve the read-only operator console",
      description:
        "Returns 404 unless the server is configured with console enabled.",
      tags: ["System"],
      responses: {
        "200": {
          description: "Operator console HTML page.",
          content: { "text/html": { schema: { type: "string" } } },
        },
        ...commonErrorResponses([404, 405]),
      },
    },
  },
  {
    method: "GET",
    path: "/simulate",
    metricRoute: "/simulate",
    pattern: /^\/simulate$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "simulateTransfer",
      summary: "Run a pre-flight transfer simulation",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [
        queryParam("from", true, chainIdSchema.toJsonSchema(), "Source chain."),
        queryParam(
          "to",
          true,
          chainIdSchema.toJsonSchema(),
          "Destination chain.",
        ),
        queryParam(
          "amount",
          true,
          stringSchema().toJsonSchema(),
          "Transfer amount in whole USDC.",
        ),
        queryParam(
          "recipient",
          true,
          stringSchema().toJsonSchema(),
          "Destination-chain recipient address.",
        ),
        queryParam(
          "speed",
          false,
          transferModeSchema.toJsonSchema(),
          "Transfer speed. Defaults to standard.",
        ),
        queryParam(
          "network",
          false,
          networkSchema.toJsonSchema(),
          "Target network. Defaults to mainnet.",
        ),
        queryParam(
          "maxWait",
          false,
          stringSchema().toJsonSchema(),
          "Maximum acceptable wait, as a non-negative integer.",
        ),
        queryParam(
          "maxFee",
          false,
          stringSchema().toJsonSchema(),
          "Maximum acceptable fee.",
        ),
        queryParam(
          "sourceAddress",
          false,
          stringSchema().toJsonSchema(),
          "Source-chain address submitting the burn.",
        ),
      ],
      responses: {
        "200": {
          description: "Pre-flight simulation report.",
          content: jsonContent("SimulateTransferReport"),
        },
        ...commonErrorResponses([400, 401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/inbox",
    metricRoute: "/inbox",
    pattern: /^\/inbox$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "listInboxEvents",
      summary: "List held chain events awaiting reconciliation",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      responses: {
        "200": {
          description: "Held chain events.",
          content: jsonContent("InboxListResponse"),
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/inbox/{eventId}",
    metricRoute: "/inbox/:eventId",
    pattern: /^\/inbox\/([^/]+)$/,
    paramNames: ["eventId"],
    authenticated: true,
    operation: {
      operationId: "getInboxEvent",
      summary: "Fetch a held chain event by identifier",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      parameters: [INBOX_EVENT_ID_PARAM],
      responses: {
        "200": {
          description: "Requested held chain event.",
          content: jsonContent("InboxEventResponse"),
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([401, 404, 405, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/inbox/{eventId}/attach",
    metricRoute: "/inbox/:eventId/attach",
    pattern: /^\/inbox\/([^/]+)\/attach$/,
    paramNames: ["eventId"],
    authenticated: true,
    operation: {
      operationId: "attachInboxEventToTransfer",
      summary: "Attach a held chain event to a transfer",
      description:
        "Returns 403 unless the server is configured with a bearer token.",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      parameters: [INBOX_EVENT_ID_PARAM],
      requestBody: requestBody(
        "InboxAttachRequest",
        "Transfer to attach the held event to.",
      ),
      responses: {
        "200": {
          description: "Held event attached to the transfer.",
          content: jsonContent("InboxAttachResponse"),
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([400, 401, 403, 404, 405, 409, 413, 415, 500]),
      },
    },
  },
];

export const STORE_ROUTE_TABLE: readonly RouteSpec<StoreOperationId>[] = [
  {
    method: "GET",
    path: "/livez",
    metricRoute: "/livez",
    pattern: /^\/livez$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getStoreLiveness",
      summary: "Check store server event loop liveness",
      tags: ["System"],
      responses: {
        "200": {
          description: "Event loop is responsive.",
          content: jsonContent("HealthResponse"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/readyz",
    metricRoute: "/readyz",
    pattern: /^\/readyz$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getStoreReadiness",
      summary: "Check store server dependency readiness",
      tags: ["System"],
      responses: {
        "200": {
          description: "All required readiness checks passed.",
          content: jsonContent("ReadinessReport"),
        },
        "503": {
          description: "A required readiness check failed or timed out.",
          content: jsonContent("ReadinessReport"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/metrics",
    metricRoute: "/metrics",
    pattern: /^\/metrics$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getStoreMetrics",
      summary: "Export Prometheus metrics",
      description:
        "Requires a bearer token unless the server is configured with metricsPublic.",
      tags: ["System"],
      security: METRICS_SECURITY,
      responses: {
        "200": {
          description: "Prometheus text exposition.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
        ...commonErrorResponses([401, 404, 405, 429]),
      },
    },
  },
  {
    method: "GET",
    path: "/transfers/durations",
    metricRoute: "/transfers/durations",
    pattern: /^\/transfers\/durations$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "storeGetTransferDurations",
      summary: "List recent completed transfer durations",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [
        queryParam("from", true, chainIdSchema.toJsonSchema(), "Source chain."),
        queryParam(
          "to",
          true,
          chainIdSchema.toJsonSchema(),
          "Destination chain.",
        ),
        queryParam(
          "network",
          true,
          networkSchema.toJsonSchema(),
          "Target network.",
        ),
        queryParam(
          "speed",
          true,
          transferModeSchema.toJsonSchema(),
          "Transfer speed.",
        ),
        queryParam(
          "limit",
          false,
          stringSchema().toJsonSchema(),
          "Maximum number of durations to return, as a positive integer.",
        ),
      ],
      responses: {
        "200": {
          description: "Recent completed transfer durations.",
          content: jsonContent("TransferDurationsResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/health",
    metricRoute: "/health",
    pattern: /^\/health$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getStoreHealth",
      summary: "Check store server liveness",
      tags: ["System"],
      responses: {
        "200": {
          description: "Store server is healthy.",
          content: jsonContent("HealthResponse"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/openapi.json",
    metricRoute: "/openapi.json",
    pattern: /^\/openapi\.json$/,
    paramNames: [],
    authenticated: false,
    operation: {
      operationId: "getStoreOpenApiDocument",
      summary: "Fetch the OpenAPI 3.1 description of the store API",
      tags: ["System"],
      responses: {
        "200": {
          description: "OpenAPI 3.1.0 JSON document.",
          content: jsonContent("OpenApiDocument"),
        },
        ...commonErrorResponses([405]),
      },
    },
  },
  {
    method: "GET",
    path: "/events",
    metricRoute: "/events",
    pattern: /^\/events$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "storeStreamTransferEvents",
      summary: "Stream live transfer changes via Server-Sent Events",
      tags: ["Events"],
      security: BEARER_SECURITY,
      responses: {
        "200": {
          description: "Server-Sent Events stream of transfer change payloads.",
          content: {
            "text/event-stream": {
              schema: { $ref: "#/components/schemas/TransferWebhookEvent" },
            },
          },
        },
        ...commonErrorResponses([401, 405, 429, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/transfers",
    metricRoute: "/transfers",
    pattern: /^\/transfers$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "storeListTransfers",
      summary: "List stored transfer records",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      responses: {
        "200": {
          description: "Stored transfer records.",
          content: jsonContent("TransferListResponse"),
        },
        ...commonErrorResponses([401, 405, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/transfers",
    metricRoute: "/transfers",
    pattern: /^\/transfers$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "storeCreateTransfer",
      summary: "Create a transfer record if the key does not exist",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      requestBody: requestBody("TransferRecord", "Transfer record to create."),
      responses: {
        "200": {
          description: "Creation result.",
          content: jsonContent("CreateTransferResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/transfers/{idempotencyKey}/claim",
    metricRoute: "/transfers/:idempotencyKey/claim",
    pattern: /^\/transfers\/([^/]+)\/claim$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "storeClaimTransferLease",
      summary: "Claim a lease on a transfer record",
      tags: ["Leases"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      requestBody: requestBody(
        "LeaseRequest",
        "Lease owner and duration in milliseconds.",
      ),
      responses: {
        "200": {
          description: "Lease claim outcome.",
          content: jsonContent("TransferClaim"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/transfers/{idempotencyKey}/renew",
    metricRoute: "/transfers/:idempotencyKey/renew",
    pattern: /^\/transfers\/([^/]+)\/renew$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "storeRenewTransferLease",
      summary: "Renew an active lease on a transfer record",
      tags: ["Leases"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      requestBody: requestBody(
        "LeaseRequest",
        "Lease owner and renewal duration in milliseconds.",
      ),
      responses: {
        "200": {
          description: "Lease renewal outcome.",
          content: jsonContent("RenewLeaseResponse"),
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "POST",
    path: "/transfers/{idempotencyKey}/release",
    metricRoute: "/transfers/:idempotencyKey/release",
    pattern: /^\/transfers\/([^/]+)\/release$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "storeReleaseTransferLease",
      summary: "Release an active lease on a transfer record",
      tags: ["Leases"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      requestBody: requestBody(
        "ReleaseLeaseRequest",
        "Owner releasing the lease.",
      ),
      responses: {
        "204": {
          description: "Lease released.",
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/transfers/{idempotencyKey}",
    metricRoute: "/transfers/:idempotencyKey",
    pattern: /^\/transfers\/([^/]+)$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "storeGetTransfer",
      summary: "Fetch a transfer record by idempotency key",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      responses: {
        "200": {
          description: "Stored transfer record.",
          content: jsonContent("TransferDetailResponse"),
        },
        ...commonErrorResponses([400, 401, 404, 405, 500]),
      },
    },
  },
  {
    method: "PUT",
    path: "/transfers/{idempotencyKey}",
    metricRoute: "/transfers/:idempotencyKey",
    pattern: /^\/transfers\/([^/]+)$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "storePutTransfer",
      summary: "Replace or insert a transfer record",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      requestBody: requestBody(
        "TransferRecord",
        "Transfer record whose idempotencyKey matches the request path.",
      ),
      responses: {
        "204": {
          description: "Transfer record persisted.",
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
      },
    },
  },
  {
    method: "DELETE",
    path: "/transfers/{idempotencyKey}",
    metricRoute: "/transfers/:idempotencyKey",
    pattern: /^\/transfers\/([^/]+)$/,
    paramNames: ["idempotencyKey"],
    authenticated: true,
    operation: {
      operationId: "storeDeleteTransfer",
      summary: "Delete a transfer record by idempotency key",
      tags: ["Transfers"],
      security: BEARER_SECURITY,
      parameters: [IDEMPOTENCY_KEY_PARAM],
      responses: {
        "204": {
          description: "Transfer record deleted.",
        },
        ...commonErrorResponses([400, 401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/cursors/{stream}",
    metricRoute: "/cursors/:stream",
    pattern: /^\/cursors\/([^/]+)$/,
    paramNames: ["stream"],
    authenticated: true,
    operation: {
      operationId: "storeGetCursor",
      summary: "Fetch an indexer cursor by stream name",
      tags: ["Cursors"],
      security: BEARER_SECURITY,
      parameters: [STREAM_PARAM],
      responses: {
        "200": {
          description: "Stored indexer cursor.",
          content: jsonContent("CursorResponse"),
        },
        ...commonErrorResponses([400, 401, 404, 405, 500, 501]),
      },
    },
  },
  {
    method: "PUT",
    path: "/cursors/{stream}",
    metricRoute: "/cursors/:stream",
    pattern: /^\/cursors\/([^/]+)$/,
    paramNames: ["stream"],
    authenticated: true,
    operation: {
      operationId: "storePutCursor",
      summary: "Persist an indexer cursor for a stream",
      tags: ["Cursors"],
      security: BEARER_SECURITY,
      parameters: [STREAM_PARAM],
      requestBody: requestBody(
        "IndexerCursor",
        "Indexer cursor whose stream matches the request path.",
      ),
      responses: {
        "204": {
          description: "Indexer cursor persisted.",
        },
        ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500, 501]),
      },
    },
  },
  {
    method: "DELETE",
    path: "/cursors/{stream}",
    metricRoute: "/cursors/:stream",
    pattern: /^\/cursors\/([^/]+)$/,
    paramNames: ["stream"],
    authenticated: true,
    operation: {
      operationId: "storeDeleteCursor",
      summary: "Delete an indexer cursor by stream name",
      tags: ["Cursors"],
      security: BEARER_SECURITY,
      parameters: [STREAM_PARAM],
      responses: {
        "204": {
          description: "Indexer cursor deleted.",
        },
        ...commonErrorResponses([400, 401, 405, 500, 501]),
      },
    },
  },
  {
    method: "GET",
    path: "/inbox",
    metricRoute: "/inbox",
    pattern: /^\/inbox$/,
    paramNames: [],
    authenticated: true,
    operation: {
      operationId: "storeListInboxEvents",
      summary: "List held chain events awaiting reconciliation",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      responses: {
        "200": {
          description: "Held chain events.",
          content: jsonContent("InboxListResponse"),
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([401, 405, 500]),
      },
    },
  },
  {
    method: "GET",
    path: "/inbox/{eventId}",
    metricRoute: "/inbox/:eventId",
    pattern: /^\/inbox\/([^/]+)$/,
    paramNames: ["eventId"],
    authenticated: true,
    operation: {
      operationId: "storeGetInboxEvent",
      summary: "Fetch a held chain event by identifier",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      parameters: [INBOX_EVENT_ID_PARAM],
      responses: {
        "200": {
          description: "Requested held chain event.",
          content: jsonContent("InboxEventResponse"),
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([401, 404, 405, 500]),
      },
    },
  },
  {
    method: "PUT",
    path: "/inbox/{eventId}",
    metricRoute: "/inbox/:eventId",
    pattern: /^\/inbox\/([^/]+)$/,
    paramNames: ["eventId"],
    authenticated: true,
    operation: {
      operationId: "storePutInboxEvent",
      summary: "Create or replace a held chain event",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      parameters: [INBOX_EVENT_ID_PARAM],
      requestBody: requestBody(
        "InboxEvent",
        "Held chain event whose id matches the request path.",
      ),
      responses: {
        "200": {
          description: "Held chain event persisted.",
          content: jsonContent("InboxPutResponse"),
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([400, 401, 405, 413, 415, 500]),
      },
    },
  },
  {
    method: "DELETE",
    path: "/inbox/{eventId}",
    metricRoute: "/inbox/:eventId",
    pattern: /^\/inbox\/([^/]+)$/,
    paramNames: ["eventId"],
    authenticated: true,
    operation: {
      operationId: "storeDeleteInboxEvent",
      summary: "Delete a held chain event",
      tags: ["Inbox"],
      security: BEARER_SECURITY,
      parameters: [INBOX_EVENT_ID_PARAM],
      responses: {
        "204": {
          description: "Held chain event deleted.",
        },
        "501": errorResponse(
          "Event inbox store is not configured on this server.",
        ),
        ...commonErrorResponses([401, 405, 500]),
      },
    },
  },
];

export const API_ROUTES: readonly RouteSignature[] = API_ROUTE_TABLE.map(
  ({ method, path }) => ({ method, path }),
);

export const STORE_ROUTES: readonly RouteSignature[] = STORE_ROUTE_TABLE.map(
  ({ method, path }) => ({ method, path }),
);

export function decodeRouteParams(
  params: Readonly<Record<string, string>>,
): Record<string, string> {
  const decoded: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    try {
      decoded[name] = decodeURIComponent(value);
    } catch {
      throw new HttpRequestError(400, "Invalid path encoding");
    }
  }
  return decoded;
}

export function metricRouteFor<OpId extends string>(
  table: readonly RouteSpec<OpId>[],
  path: string,
): string {
  for (const route of table) {
    if (route.pattern.test(path)) {
      return route.metricRoute;
    }
  }
  return "unknown";
}

export function matchRouteTable<OpId extends string>(
  table: readonly RouteSpec<OpId>[],
  path: string,
  method: string,
): RouteMatchResult<OpId> {
  let matchedPath: RouteSpec<OpId> | undefined;
  for (const route of table) {
    const match = route.pattern.exec(path);
    if (!match) {
      continue;
    }
    if (!matchedPath) {
      matchedPath = route;
    }
    if (route.method === method) {
      // Params stay percent-encoded here so callers can authenticate before decoding.
      const params: Record<string, string> = {};
      for (let index = 0; index < route.paramNames.length; index += 1) {
        const name = route.paramNames[index] as string;
        params[name] = match[index + 1] as string;
      }
      return { status: "matched", route, params };
    }
  }
  if (matchedPath) {
    return {
      status: "method_not_allowed",
      authenticated: matchedPath.authenticated,
      metricRoute: matchedPath.metricRoute,
    };
  }
  return { status: "not_found" };
}

function buildPathsFromTable<OpId extends string>(
  table: readonly RouteSpec<OpId>[],
): Record<string, OpenApiPathItem> {
  const paths: Record<string, OpenApiPathItem> = {};
  for (const route of table) {
    const item = paths[route.path] ?? {};
    const methodKey = route.method.toLowerCase() as Lowercase<HttpMethod>;
    item[methodKey] = structuredClone(route.operation);
    paths[route.path] = item;
  }
  return paths;
}

export function createApiOpenApiDocument(
  options: OpenApiDocumentOptions = {},
): OpenApiDocument {
  const document: OpenApiDocument = {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title: options.title ?? "Parabola Operations API",
      version: options.version ?? API_VERSION,
      description:
        "HTTP operations API for inspecting durable CCTP transfers, streaming live transfer phase updates, applying reconciliation evidence, scanning chain ranges, and advancing indexer cursors.",
      license: {
        name: "MIT",
        identifier: "MIT",
      },
    },
    paths: buildPathsFromTable(API_ROUTE_TABLE),
    components: {
      securitySchemes: {
        bearerAuth: BEARER_SCHEME,
      },
      schemas: buildComponentSchemas(API_SCHEMAS),
    },
  };
  if (options.serverUrl !== undefined) {
    document.servers = [{ url: options.serverUrl }];
  }
  return document;
}

export function createStoreOpenApiDocument(): OpenApiDocument {
  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title: "Parabola Remote Store and Lease API",
      version: API_VERSION,
      description:
        "HTTP store and lease authority exposing transfer record CRUD, lease claim/renew/release operations, and indexer cursor persistence.",
      license: {
        name: "MIT",
        identifier: "MIT",
      },
    },
    paths: buildPathsFromTable(STORE_ROUTE_TABLE),
    components: {
      securitySchemes: {
        bearerAuth: BEARER_SCHEME,
      },
      schemas: buildComponentSchemas(STORE_SCHEMAS),
    },
  };
}

export function assertRoutesDocumented(
  routes: readonly RouteSignature[],
  document: OpenApiDocument,
): void {
  const documentedKeys = new Set<string>();
  for (const [path, pathItem] of Object.entries(document.paths)) {
    for (const method of ["get", "post", "put", "delete"] as const) {
      if (pathItem[method]) {
        documentedKeys.add(`${method.toUpperCase()} ${path}`);
      }
    }
  }

  const missing: string[] = [];
  const declaredKeys = new Set<string>();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    declaredKeys.add(key);
    const pathItem = document.paths[route.path];
    const methodKey = route.method.toLowerCase() as Lowercase<HttpMethod>;
    const operation = pathItem?.[methodKey];
    if (!operation) {
      missing.push(key);
      continue;
    }
    if (
      (route.method === "POST" || route.method === "PUT") &&
      !operation.requestBody?.content[JSON_CONTENT_TYPE]?.schema
    ) {
      missing.push(`${key} (missing requestBody schema)`);
    }
    if (Object.keys(operation.responses).length === 0) {
      missing.push(`${key} (missing responses)`);
    }
  }

  const extra = [...documentedKeys].filter((key) => !declaredKeys.has(key));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(`undocumented routes: ${missing.join(", ")}`);
    }
    if (extra.length > 0) {
      parts.push(`stale documented routes: ${extra.join(", ")}`);
    }
    throw new Error(`OpenAPI route mismatch: ${parts.join("; ")}`);
  }
}

export function assertServerRoutesDocumented<OpId extends string>(
  table: readonly RouteSpec<OpId>[],
  handlerOperationIds: readonly string[],
  document: OpenApiDocument,
): void {
  const tableIds = new Set<string>(table.map((r) => r.operation.operationId));
  const handlerSet = new Set<string>(handlerOperationIds);
  const undocumentedHandlers = handlerOperationIds.filter(
    (id) => !tableIds.has(id),
  );
  const unhandledRoutes = [...tableIds].filter((id) => !handlerSet.has(id));
  if (undocumentedHandlers.length > 0 || unhandledRoutes.length > 0) {
    const parts: string[] = [];
    if (undocumentedHandlers.length > 0) {
      parts.push(
        `handlers missing from route table: ${undocumentedHandlers.join(", ")}`,
      );
    }
    if (unhandledRoutes.length > 0) {
      parts.push(`routes without handlers: ${unhandledRoutes.join(", ")}`);
    }
    throw new Error(`Server route table mismatch: ${parts.join("; ")}`);
  }
  assertRoutesDocumented(
    table.map(({ method, path }) => ({ method, path })),
    document,
  );
}
