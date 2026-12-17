export interface OpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
    description: string;
  };
  paths: Record<string, Record<string, unknown>>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
}

export function buildOpenApiDocument(): OpenApiDocument {
  return {
    openapi: "3.1.0",
    info: {
      title: "Parabola Operations API",
      version: "0.5.0",
      description:
        "HTTP operations API for Parabola transfers, indexers, and webhook management.",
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
        WebhookEndpoint: {
          type: "object",
          required: ["id", "url", "secret", "enabled"],
          properties: {
            id: { type: "string" },
            url: { type: "string", format: "uri" },
            secret: {
              type: "string",
              description:
                "Returned in plaintext only on creation or rotation; masked otherwise.",
            },
            events: {
              type: "array",
              items: { type: "string" },
            },
            enabled: { type: "boolean" },
          },
        },
        WebhookDelivery: {
          type: "object",
          required: [
            "id",
            "eventId",
            "endpointId",
            "url",
            "status",
            "attempts",
            "maxAttempts",
            "nextAttemptAt",
            "createdAt",
            "updatedAt",
            "event",
          ],
          properties: {
            id: { type: "string" },
            eventId: { type: "string" },
            endpointId: { type: "string" },
            url: { type: "string", format: "uri" },
            status: {
              type: "string",
              enum: ["pending", "delivering", "delivered", "failed"],
            },
            attempts: { type: "integer" },
            maxAttempts: { type: "integer" },
            nextAttemptAt: { type: "integer" },
            createdAt: { type: "integer" },
            updatedAt: { type: "integer" },
            deliveredAt: { type: "integer" },
            responseStatus: { type: "integer" },
            lastError: { type: "string" },
            event: { type: "object" },
          },
        },
        WebhookTestResult: {
          type: "object",
          required: ["endpointId", "eventId", "ok", "durationMs"],
          properties: {
            endpointId: { type: "string" },
            eventId: { type: "string" },
            ok: { type: "boolean" },
            responseStatus: { type: "integer" },
            durationMs: { type: "integer" },
            error: { type: "string" },
          },
        },
      },
    },
    paths: {
      "/health": {
        get: {
          summary: "Health check",
          responses: {
            "200": { description: "Service is healthy" },
          },
        },
      },
      "/openapi.json": {
        get: {
          summary: "OpenAPI 3.1 specification",
          responses: {
            "200": { description: "OpenAPI JSON document" },
          },
        },
      },
      "/transfers": {
        get: {
          summary: "List transfer records",
          security: [{ bearerAuth: ["transfers:read"] }],
          responses: {
            "200": { description: "Stored transfer records" },
          },
        },
      },
      "/transfers/{idempotencyKey}": {
        get: {
          summary: "Get a transfer record",
          security: [{ bearerAuth: ["transfers:read"] }],
          parameters: [
            {
              name: "idempotencyKey",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Transfer record" },
            "404": { description: "Transfer not found" },
          },
        },
      },
      "/transfers/{idempotencyKey}/reconcile": {
        post: {
          summary: "Reconcile transfer evidence",
          security: [{ bearerAuth: ["transfers:write"] }],
          parameters: [
            {
              name: "idempotencyKey",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Reconciliation outcome" },
          },
        },
      },
      "/index/{chain}/{kind}": {
        post: {
          summary: "Index a chain range",
          security: [{ bearerAuth: ["indexer:write"] }],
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
          responses: {
            "200": { description: "Indexer summary" },
          },
        },
      },
      "/sync/{chain}/{kind}": {
        post: {
          summary: "Advance an indexer cursor",
          security: [{ bearerAuth: ["indexer:write"] }],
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
          responses: {
            "200": { description: "Sync result" },
          },
        },
      },
      "/webhooks/endpoints": {
        get: {
          summary: "List webhook endpoints",
          security: [{ bearerAuth: ["webhooks:read"] }],
          responses: {
            "200": {
              description: "List of webhook endpoints with masked secrets",
            },
          },
        },
        post: {
          summary: "Create a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          responses: {
            "201": {
              description:
                "Created webhook endpoint with plaintext secret returned once",
            },
            "400": { description: "Validation error" },
            "409": { description: "Endpoint already exists" },
          },
        },
      },
      "/webhooks/endpoints/{id}": {
        get: {
          summary: "Get a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:read"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Webhook endpoint with masked secret" },
            "404": { description: "Endpoint not found" },
          },
        },
        patch: {
          summary: "Update a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Updated webhook endpoint with masked secret",
            },
            "400": { description: "Validation error" },
            "404": { description: "Endpoint not found" },
          },
        },
        delete: {
          summary: "Delete a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Deleted webhook endpoint" },
            "404": { description: "Endpoint not found" },
          },
        },
      },
      "/webhooks/endpoints/{id}/enable": {
        post: {
          summary: "Enable a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Enabled webhook endpoint" },
            "404": { description: "Endpoint not found" },
          },
        },
      },
      "/webhooks/endpoints/{id}/disable": {
        post: {
          summary: "Disable a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Disabled webhook endpoint" },
            "404": { description: "Endpoint not found" },
          },
        },
      },
      "/webhooks/endpoints/{id}/rotate": {
        post: {
          summary: "Rotate a webhook endpoint signing secret",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description:
                "Updated webhook endpoint with new plaintext secret returned once",
            },
            "404": { description: "Endpoint not found" },
          },
        },
      },
      "/webhooks/endpoints/{id}/test": {
        post: {
          summary: "Send a signed test event to a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Test delivery status and timing" },
            "404": { description: "Endpoint not found" },
          },
        },
      },
      "/webhooks/endpoints/{id}/redeliver": {
        post: {
          summary: "Redeliver all failed deliveries for a webhook endpoint",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Requeued deliveries" },
            "404": { description: "Endpoint not found" },
          },
        },
      },
      "/webhooks/deliveries/failed": {
        get: {
          summary: "List failed webhook deliveries",
          security: [{ bearerAuth: ["webhooks:read"] }],
          parameters: [
            {
              name: "endpointId",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1 },
            },
          ],
          responses: {
            "200": { description: "Failed webhook deliveries" },
          },
        },
      },
      "/webhooks/deliveries/{id}/redeliver": {
        post: {
          summary: "Redeliver a single failed webhook delivery",
          security: [{ bearerAuth: ["webhooks:write"] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Requeued delivery" },
            "404": { description: "Delivery not found" },
            "409": { description: "Delivery is not in failed state" },
          },
        },
      },
    },
  };
}
