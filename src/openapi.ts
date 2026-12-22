export interface OpenApiDocumentOptions {
  title?: string;
  version?: string;
  serverUrl?: string;
}

export interface ApiOpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers?: Array<{ url: string }>;
  security?: Array<Record<string, string[]>>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
}

const DEFAULT_TITLE = "Parabola Operations API";
const DEFAULT_VERSION = "0.5.0";

const TRANSFER_PHASES = [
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

const TRANSFER_ROUTES = ["arc->stellar", "stellar->arc"] as const;

const TRANSFER_WEBHOOK_EVENT_TYPES = [
  "transfer.updated",
  "transfer.minted",
  "transfer.pending",
  "transfer.recoverable",
  "transfer.failed",
] as const;

const ERROR_RESPONSE = {
  description: "Error response",
  content: {
    "application/json": {
      schema: { $ref: "#/components/schemas/ErrorResponse" },
    },
  },
};

export function createApiOpenApiDocument(
  options: OpenApiDocumentOptions = {},
): ApiOpenApiDocument {
  const document: ApiOpenApiDocument = {
    openapi: "3.1.0",
    info: {
      title: options.title ?? DEFAULT_TITLE,
      version: options.version ?? DEFAULT_VERSION,
      description:
        "HTTP operations API for inspecting durable CCTP transfers, streaming live transfer phase updates, reconciling evidence, and advancing chain indexers.",
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Check API server liveness",
          security: [],
          responses: {
            "200": {
              description: "Server is healthy",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["status"],
                    properties: {
                      status: { type: "string", enum: ["ok"] },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          operationId: "getOpenApiDocument",
          summary: "Read the OpenAPI 3.1 specification for the operations API",
          responses: {
            "200": {
              description: "OpenAPI document",
              content: {
                "application/json": {
                  schema: { type: "object" },
                },
              },
            },
            "401": ERROR_RESPONSE,
          },
        },
      },
      "/events": {
        get: {
          operationId: "streamTransferEvents",
          summary: "Stream live transfer phase updates via Server-Sent Events",
          description:
            "Responds with text/event-stream and emits a TransferWebhookEvent payload whenever a transfer record changes phase. Supports query filtering, Last-Event-ID resumption from a bounded in-memory replay buffer, periodic keepalive comments, idle timeouts, and per-token connection limits.",
          parameters: [
            {
              name: "idempotencyKey",
              in: "query",
              required: false,
              description:
                "Filter events to one or more transfer idempotency keys (repeat parameter to match multiple keys).",
              schema: { type: "string", minLength: 1 },
            },
            {
              name: "phase",
              in: "query",
              required: false,
              description:
                "Filter events by transfer phase (comma-separated or repeated).",
              schema: {
                type: "string",
                enum: [...TRANSFER_PHASES],
              },
            },
            {
              name: "route",
              in: "query",
              required: false,
              description:
                "Filter events by transfer route (comma-separated or repeated).",
              schema: {
                type: "string",
                enum: [...TRANSFER_ROUTES],
              },
            },
            {
              name: "Last-Event-ID",
              in: "header",
              required: false,
              description:
                "Last SSE event id received by the client, used to replay missed events from the bounded in-memory buffer.",
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description:
                "Server-Sent Events stream carrying TransferWebhookEvent JSON payloads in each data frame.",
              content: {
                "text/event-stream": {
                  schema: {
                    $ref: "#/components/schemas/TransferWebhookEvent",
                  },
                },
              },
            },
            "400": ERROR_RESPONSE,
            "401": ERROR_RESPONSE,
            "429": ERROR_RESPONSE,
          },
        },
      },
      "/transfers": {
        get: {
          operationId: "listTransfers",
          summary: "List stored transfer records",
          responses: {
            "200": {
              description: "Stored transfer records",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["transfers"],
                    properties: {
                      transfers: {
                        type: "array",
                        items: {
                          $ref: "#/components/schemas/TransferRecord",
                        },
                      },
                    },
                  },
                },
              },
            },
            "401": ERROR_RESPONSE,
          },
        },
      },
      "/reports/settlement": {
        get: {
          operationId: "getSettlementReport",
          summary:
            "Summarize transfers created in a period by route, network, speed and phase",
          parameters: [
            {
              name: "from",
              in: "query",
              required: true,
              description: "First day of the period, YYYY-MM-DD",
              schema: { type: "string", format: "date" },
            },
            {
              name: "to",
              in: "query",
              required: true,
              description: "Last day of the period, inclusive, YYYY-MM-DD",
              schema: { type: "string", format: "date" },
            },
            {
              name: "tz",
              in: "query",
              required: false,
              description: "IANA time zone the days are in. Defaults to UTC",
              schema: { type: "string" },
            },
            {
              name: "format",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["json", "csv"] },
            },
          ],
          responses: {
            "200": {
              description:
                "The settlement report as JSON, or its groups as CSV with the columns from,to,network,speed,phase,count,amount,fee",
              content: {
                "application/json": { schema: { type: "object" } },
                "text/csv": { schema: { type: "string" } },
              },
            },
            "400": ERROR_RESPONSE,
            "401": ERROR_RESPONSE,
          },
        },
      },
      "/transfers/{idempotencyKey}": {
        get: {
          operationId: "getTransfer",
          summary: "Read a single transfer record by idempotency key",
          parameters: [
            {
              name: "idempotencyKey",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Transfer record",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["transfer"],
                    properties: {
                      transfer: {
                        $ref: "#/components/schemas/TransferRecord",
                      },
                    },
                  },
                },
              },
            },
            "401": ERROR_RESPONSE,
            "404": ERROR_RESPONSE,
          },
        },
      },
      "/transfers/{idempotencyKey}/reconcile": {
        post: {
          operationId: "reconcileTransfer",
          summary:
            "Apply externally observed burn, attestation, or mint hashes",
          parameters: [
            {
              name: "idempotencyKey",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    burnTxHash: { type: "string" },
                    attestationHash: { type: "string" },
                    mintTxHash: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Reconciliation outcome",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["record", "changed"],
                    properties: {
                      record: {
                        $ref: "#/components/schemas/TransferRecord",
                      },
                      result: {
                        $ref: "#/components/schemas/TransferResult",
                      },
                      changed: { type: "boolean" },
                    },
                  },
                },
              },
            },
            "400": ERROR_RESPONSE,
            "401": ERROR_RESPONSE,
            "404": ERROR_RESPONSE,
            "409": ERROR_RESPONSE,
          },
        },
      },
      "/index/{chain}/{kind}": {
        post: {
          operationId: "indexChainEvents",
          summary: "Scan an Arc block range or Stellar ledger range",
          parameters: [
            {
              name: "chain",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["arc", "stellar"] },
            },
            {
              name: "kind",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["burns", "mints"] },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object" },
              },
            },
          },
          responses: {
            "200": {
              description: "Indexing summary",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["summary"],
                    properties: {
                      summary: { type: "object" },
                    },
                  },
                },
              },
            },
            "400": ERROR_RESPONSE,
            "401": ERROR_RESPONSE,
          },
        },
      },
      "/sync/{chain}/{kind}": {
        post: {
          operationId: "syncIndexerCursor",
          summary: "Advance an indexer cursor for burns or mints",
          parameters: [
            {
              name: "chain",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["arc", "stellar"] },
            },
            {
              name: "kind",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["burns", "mints"] },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object" },
              },
            },
          },
          responses: {
            "200": {
              description: "Sync result",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["result"],
                    properties: {
                      result: { type: "object" },
                    },
                  },
                },
              },
            },
            "400": ERROR_RESPONSE,
            "401": ERROR_RESPONSE,
            "409": ERROR_RESPONSE,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: { type: "string" },
          },
        },
        TransferPhase: {
          type: "string",
          enum: [...TRANSFER_PHASES],
        },
        TransferResult: {
          type: "object",
          required: [
            "status",
            "transferMode",
            "burnTxHash",
            "attestationHash",
            "mintTxHash",
            "fee",
            "durationMs",
          ],
          properties: {
            status: { type: "string", enum: ["success", "pending"] },
            transferMode: { type: "string", enum: ["fast", "standard"] },
            burnTxHash: { type: "string" },
            attestationHash: { type: "string" },
            mintTxHash: { type: "string" },
            fee: { type: "string" },
            durationMs: { type: "number" },
          },
        },
        TransferRecord: {
          type: "object",
          required: [
            "idempotencyKey",
            "phase",
            "from",
            "to",
            "network",
            "amount",
            "recipient",
            "createdAt",
            "updatedAt",
          ],
          properties: {
            idempotencyKey: { type: "string" },
            phase: { $ref: "#/components/schemas/TransferPhase" },
            from: { type: "string", enum: ["arc", "stellar"] },
            to: { type: "string", enum: ["arc", "stellar"] },
            network: { type: "string", enum: ["mainnet", "testnet"] },
            amount: { type: "string" },
            recipient: { type: "string" },
            sourceAddress: { type: "string" },
            transferMode: { type: "string", enum: ["fast", "standard"] },
            fee: { type: "string" },
            burnTxHash: { type: "string" },
            attestationHash: { type: "string" },
            mintTxHash: { type: "string" },
            error: { type: "string" },
            result: { $ref: "#/components/schemas/TransferResult" },
            createdAt: { type: "number" },
            updatedAt: { type: "number" },
          },
        },
        TransferWebhookEvent: {
          type: "object",
          required: ["id", "type", "createdAt", "data"],
          properties: {
            id: { type: "string" },
            type: {
              type: "string",
              enum: [...TRANSFER_WEBHOOK_EVENT_TYPES],
            },
            createdAt: { type: "number" },
            data: { $ref: "#/components/schemas/TransferRecord" },
          },
        },
      },
    },
  };

  if (options.serverUrl !== undefined) {
    document.servers = [{ url: options.serverUrl }];
  }

  return document;
}
