import type { TransferRecord } from "./execution/contracts.js";
import type { IndexerCursor } from "./indexer/cursor.js";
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
  paths: Record<string, OpenApiPathItem>;
  components: {
    securitySchemes: Record<string, OpenApiSecurityScheme>;
    schemas: Record<string, JsonSchema>;
  };
}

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
  { description: "Durable transfer state record." },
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
    404: "Requested resource was not found.",
    405: "HTTP method is not allowed for this route.",
    409: "Conflict with existing transfer, lease, or cursor state.",
    413: "Request body exceeds maxBodyBytes.",
    415: "Content-Type header must be application/json.",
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
  IndexerCursor: indexerCursorSchema,
};

const API_SCHEMAS: Record<string, Schema<unknown>> = {
  ...SHARED_SCHEMAS,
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

export const API_ROUTES: readonly RouteSignature[] = [
  { method: "GET", path: "/health" },
  { method: "GET", path: "/openapi.json" },
  { method: "GET", path: "/transfers" },
  { method: "GET", path: "/transfers/{idempotencyKey}" },
  { method: "POST", path: "/transfers/{idempotencyKey}/reconcile" },
  { method: "POST", path: "/index/arc/{kind}" },
  { method: "POST", path: "/index/stellar/{kind}" },
  { method: "POST", path: "/sync/arc/{kind}" },
  { method: "POST", path: "/sync/stellar/{kind}" },
];

export const STORE_ROUTES: readonly RouteSignature[] = [
  { method: "GET", path: "/health" },
  { method: "GET", path: "/openapi.json" },
  { method: "GET", path: "/transfers" },
  { method: "POST", path: "/transfers" },
  { method: "GET", path: "/transfers/{idempotencyKey}" },
  { method: "PUT", path: "/transfers/{idempotencyKey}" },
  { method: "DELETE", path: "/transfers/{idempotencyKey}" },
  { method: "POST", path: "/transfers/{idempotencyKey}/claim" },
  { method: "POST", path: "/transfers/{idempotencyKey}/renew" },
  { method: "POST", path: "/transfers/{idempotencyKey}/release" },
  { method: "GET", path: "/cursors/{stream}" },
  { method: "PUT", path: "/cursors/{stream}" },
  { method: "DELETE", path: "/cursors/{stream}" },
];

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

export function createApiOpenApiDocument(): OpenApiDocument {
  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title: "Parabola Operations API",
      version: API_VERSION,
      description:
        "HTTP operations API for inspecting durable CCTP transfers, applying reconciliation evidence, scanning chain ranges, and advancing indexer cursors.",
      license: {
        name: "MIT",
        identifier: "MIT",
      },
    },
    paths: {
      "/health": {
        get: {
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
      "/openapi.json": {
        get: {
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
      "/transfers": {
        get: {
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
      "/transfers/{idempotencyKey}": {
        get: {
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
      "/transfers/{idempotencyKey}/reconcile": {
        post: {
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
      "/index/arc/{kind}": {
        post: {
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
      "/index/stellar/{kind}": {
        post: {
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
      "/sync/arc/{kind}": {
        post: {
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
      "/sync/stellar/{kind}": {
        post: {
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
    },
    components: {
      securitySchemes: {
        bearerAuth: BEARER_SCHEME,
      },
      schemas: buildComponentSchemas(API_SCHEMAS),
    },
  };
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
    paths: {
      "/health": {
        get: {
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
      "/openapi.json": {
        get: {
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
      "/transfers": {
        get: {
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
        post: {
          operationId: "storeCreateTransfer",
          summary: "Create a transfer record if the key does not exist",
          tags: ["Transfers"],
          security: BEARER_SECURITY,
          requestBody: requestBody(
            "TransferRecord",
            "Transfer record to create.",
          ),
          responses: {
            "200": {
              description: "Creation result.",
              content: jsonContent("CreateTransferResponse"),
            },
            ...commonErrorResponses([400, 401, 405, 409, 413, 415, 500]),
          },
        },
      },
      "/transfers/{idempotencyKey}": {
        get: {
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
        put: {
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
        delete: {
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
      "/transfers/{idempotencyKey}/claim": {
        post: {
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
      "/transfers/{idempotencyKey}/renew": {
        post: {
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
      "/transfers/{idempotencyKey}/release": {
        post: {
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
      "/cursors/{stream}": {
        get: {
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
        put: {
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
        delete: {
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
    },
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
