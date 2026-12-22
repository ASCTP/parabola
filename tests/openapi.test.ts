import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_HANDLERS,
  type ApiRuntime,
  type ApiServer,
  createApiOpenApiDocument,
  createApiServer,
  createStoreOpenApiDocument,
  createStoreServer,
  type StoreServer,
} from "../src/api.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import {
  anyObjectSchema,
  arraySchema,
  booleanSchema,
  decimalBigIntStringSchema,
  hexHashSchema,
  type JsonSchema,
  numberSchema,
  objectSchema,
  requiredField,
  stringSchema,
  validateAgainstSchema,
} from "../src/http-schema.js";
import {
  type IndexerCursor,
  MemoryIndexerCursorStore,
} from "../src/indexer/cursor.js";
import { MemoryEventInboxStore } from "../src/indexer/inbox.js";
import { MemoryMetrics } from "../src/observability.js";
import {
  API_ROUTE_TABLE,
  API_ROUTES,
  assertRoutesDocumented,
  assertServerRoutesDocumented,
  decodeRouteParams,
  type HttpMethod,
  matchRouteTable,
  metricRouteFor,
  type OpenApiDocument,
  type OpenApiOperation,
  type RouteSpec,
  reconcileRequestSchema,
  STORE_ROUTE_TABLE,
} from "../src/openapi.js";
import { STORE_HANDLERS } from "../src/store-server.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const TOKEN = "openapi-secret-token-0123456789abcdef";
const BLOCK_HASH = `0x${"ab".repeat(32)}` as const;

const EMPTY_SUMMARY = {
  reconciled: [],
  unmatched: [],
  ambiguous: [],
  skipped: [],
  busy: [],
};

const apiServers: ApiServer[] = [];
const storeServers: StoreServer[] = [];

afterEach(async () => {
  await Promise.all([
    ...apiServers.splice(0).map((server) => server.close()),
    ...storeServers.splice(0).map((server) => server.close()),
  ]);
});

function makeRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "100",
    recipient: RECIPIENT,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeCursor(overrides: Partial<IndexerCursor> = {}): IndexerCursor {
  return {
    stream: "arc:burns",
    blockNumber: 42n,
    blockHash: BLOCK_HASH,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRuntime(): ApiRuntime {
  const reconciledRecord = makeRecord({
    phase: "minted",
    burnTxHash: "burn-1",
    attestationHash: "att-1",
    mintTxHash: "mint-1",
    result: {
      status: "success",
      transferMode: "standard",
      burnTxHash: "burn-1",
      attestationHash: "att-1",
      mintTxHash: "mint-1",
      fee: "0",
      durationMs: 120,
    },
  });
  const summaryWithOne = {
    ...EMPTY_SUMMARY,
    reconciled: [
      {
        record: reconciledRecord,
        result: reconciledRecord.result,
        changed: true,
      },
    ],
  };
  return {
    reconcile: vi.fn().mockResolvedValue({
      record: reconciledRecord,
      result: reconciledRecord.result,
      changed: true,
    }),
    indexArcBurns: vi.fn().mockResolvedValue(summaryWithOne),
    indexArcMints: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    indexStellarBurns: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    indexStellarMints: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    syncArcBurns: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromBlock: 10n,
      toBlock: 20n,
      cursor: makeCursor(),
      rewound: false,
    }),
    syncArcMints: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromBlock: 10n,
      toBlock: 20n,
      rewound: false,
    }),
    syncStellarBurns: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromLedger: 1,
      toLedger: 5,
      cursor: makeCursor({ stream: "stellar:burns", blockNumber: 5n }),
    }),
    syncStellarMints: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromLedger: 1,
      toLedger: 5,
    }),
  };
}

const VALID_JSON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

function assertSchemaValid(
  schema: JsonSchema,
  components: Record<string, JsonSchema>,
  location: string,
): void {
  if (schema.$ref !== undefined) {
    const prefix = "#/components/schemas/";
    expect(schema.$ref.startsWith(prefix), `${location}: invalid $ref`).toBe(
      true,
    );
    const target = schema.$ref.slice(prefix.length);
    expect(
      components[target],
      `${location}: missing schema ${target}`,
    ).toBeDefined();
    return;
  }
  if (schema.oneOf !== undefined) {
    expect(schema.oneOf.length, `${location}: empty oneOf`).toBeGreaterThan(0);
    for (let i = 0; i < schema.oneOf.length; i += 1) {
      assertSchemaValid(
        schema.oneOf[i] as JsonSchema,
        components,
        `${location}.oneOf[${i}]`,
      );
    }
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const entry of types) {
      expect(
        VALID_JSON_SCHEMA_TYPES.has(entry),
        `${location}: invalid type ${entry}`,
      ).toBe(true);
    }
  }
  if (schema.items) {
    assertSchemaValid(schema.items, components, `${location}.items`);
  }
  if (schema.properties) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      assertSchemaValid(prop, components, `${location}.properties.${key}`);
    }
  }
  if (schema.required) {
    for (const key of schema.required) {
      expect(
        schema.properties?.[key],
        `${location}: required key ${key} missing from properties`,
      ).toBeDefined();
    }
  }
}

function assertValidOpenApi31Document(doc: OpenApiDocument): void {
  expect(doc.openapi).toBe("3.1.0");
  expect(doc.jsonSchemaDialect).toBe(
    "https://spec.openapis.org/oas/3.1/dialect/base",
  );
  expect(doc.info.title.length).toBeGreaterThan(0);
  expect(doc.info.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(doc.components.securitySchemes.bearerAuth).toEqual({
    type: "http",
    scheme: "bearer",
    description: expect.any(String),
  });

  const schemas = doc.components.schemas;
  for (const [name, schema] of Object.entries(schemas)) {
    assertSchemaValid(schema, schemas, `components.schemas.${name}`);
  }

  const operationIds = new Set<string>();
  for (const [pathTemplate, pathItem] of Object.entries(doc.paths)) {
    expect(pathTemplate.startsWith("/")).toBe(true);
    const templateParams = [...pathTemplate.matchAll(/\{([^}]+)\}/g)].map(
      (match) => match[1] as string,
    );
    const methods = Object.entries(pathItem) as Array<
      [string, OpenApiOperation]
    >;
    expect(methods.length).toBeGreaterThan(0);

    for (const [method, operation] of methods) {
      expect(["get", "post", "put", "delete"]).toContain(method);
      expect(
        operationIds.has(operation.operationId),
        `duplicate operationId ${operation.operationId}`,
      ).toBe(false);
      operationIds.add(operation.operationId);
      expect(operation.summary.length).toBeGreaterThan(0);

      const declaredPathParams = (operation.parameters ?? [])
        .filter((param) => param.in === "path")
        .map((param) => {
          expect(param.required).toBe(true);
          assertSchemaValid(
            param.schema,
            schemas,
            `${method} ${pathTemplate} param ${param.name}`,
          );
          return param.name;
        });
      expect(declaredPathParams.sort()).toEqual([...templateParams].sort());

      if (operation.security) {
        for (const requirement of operation.security) {
          for (const schemeName of Object.keys(requirement)) {
            expect(doc.components.securitySchemes[schemeName]).toBeDefined();
          }
        }
      }

      if (operation.requestBody) {
        const jsonMedia = operation.requestBody.content["application/json"];
        expect(jsonMedia).toBeDefined();
        assertSchemaValid(
          jsonMedia?.schema as JsonSchema,
          schemas,
          `${method} ${pathTemplate} requestBody`,
        );
      }

      const statuses = Object.keys(operation.responses);
      expect(statuses.length).toBeGreaterThan(0);
      for (const [status, responseSpec] of Object.entries(
        operation.responses,
      )) {
        expect(status).toMatch(/^[1-5]\d\d$/);
        expect(responseSpec.description.length).toBeGreaterThan(0);
        const media = responseSpec.content?.["application/json"];
        if (media) {
          assertSchemaValid(
            media.schema,
            schemas,
            `${method} ${pathTemplate} response ${status}`,
          );
        }
      }
    }
  }
}

function assertResponseMatchesSpec(
  doc: OpenApiDocument,
  method: HttpMethod,
  pathTemplate: string,
  status: number,
  body: unknown,
): void {
  const pathItem = doc.paths[pathTemplate];
  expect(pathItem, `path ${pathTemplate} not in OpenAPI doc`).toBeDefined();
  const operation = pathItem?.[method.toLowerCase() as Lowercase<HttpMethod>];
  expect(
    operation,
    `operation ${method} ${pathTemplate} not in OpenAPI doc`,
  ).toBeDefined();
  const responseSpec = operation?.responses[String(status)];
  expect(
    responseSpec,
    `status ${status} not documented for ${method} ${pathTemplate}`,
  ).toBeDefined();

  if (status === 204) {
    expect(responseSpec?.content).toBeUndefined();
    return;
  }

  const schema = responseSpec?.content?.["application/json"]?.schema;
  expect(
    schema,
    `JSON response schema missing for ${method} ${pathTemplate} ${status}`,
  ).toBeDefined();
  const errors = validateAgainstSchema(
    body,
    schema as JsonSchema,
    doc.components.schemas,
  );
  expect(
    errors,
    `Schema errors for ${method} ${pathTemplate} ${status}: ${errors.join("; ")}`,
  ).toEqual([]);
}

const KNOWN_SCHEMA_KEYWORDS = new Set([
  "$ref",
  "$schema",
  "$id",
  "$defs",
  "$comment",
  "type",
  "enum",
  "const",
  "multipleOf",
  "maximum",
  "exclusiveMaximum",
  "minimum",
  "exclusiveMinimum",
  "maxLength",
  "minLength",
  "pattern",
  "items",
  "prefixItems",
  "contains",
  "maxItems",
  "minItems",
  "uniqueItems",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
  "maxProperties",
  "minProperties",
  "title",
  "description",
  "default",
  "examples",
  "example",
  "deprecated",
  "readOnly",
  "writeOnly",
  "format",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
  "discriminator",
  "xml",
  "externalDocs",
]);

function collectSchemaKeywords(schema: unknown, found: Set<string>): void {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return;
  }
  for (const [key, value] of Object.entries(schema)) {
    found.add(key);
    if (
      key === "properties" ||
      key === "patternProperties" ||
      key === "$defs"
    ) {
      for (const sub of Object.values(value as Record<string, unknown>)) {
        collectSchemaKeywords(sub, found);
      }
    } else if (
      key === "items" ||
      key === "additionalProperties" ||
      key === "not"
    ) {
      collectSchemaKeywords(value, found);
    } else if (key === "oneOf" || key === "allOf" || key === "anyOf") {
      for (const sub of value as unknown[]) {
        collectSchemaKeywords(sub, found);
      }
    }
  }
}

describe("OpenAPI 3.1 documents and schema completeness", () => {
  it("validates both generated documents against OpenAPI 3.1 meta-schema rules", () => {
    assertValidOpenApi31Document(createApiOpenApiDocument());
    assertValidOpenApi31Document(createStoreOpenApiDocument());
  });

  it("uses only JSON Schema 2020-12 and OpenAPI 3.1 keywords in generated schemas", () => {
    const found = new Set<string>();
    for (const doc of [
      createApiOpenApiDocument(),
      createStoreOpenApiDocument(),
    ]) {
      for (const schema of Object.values(doc.components.schemas)) {
        collectSchemaKeywords(schema, found);
      }
      for (const pathItem of Object.values(doc.paths)) {
        for (const operation of Object.values(pathItem)) {
          for (const param of operation?.parameters ?? []) {
            collectSchemaKeywords(param.schema, found);
          }
          const requestContent: Record<string, { schema: JsonSchema }> =
            operation?.requestBody?.content ?? {};
          for (const media of Object.values(requestContent)) {
            collectSchemaKeywords(media.schema, found);
          }
          const responses: Record<
            string,
            { content?: Record<string, { schema: JsonSchema }> }
          > = operation?.responses ?? {};
          for (const response of Object.values(responses)) {
            for (const media of Object.values(response.content ?? {})) {
              collectSchemaKeywords(media.schema, found);
            }
          }
        }
      }
    }
    expect([...found].filter((key) => !KNOWN_SCHEMA_KEYWORDS.has(key))).toEqual(
      [],
    );
  });

  it("drives server routing and OpenAPI docs from the same route tables", () => {
    const apiDoc = createApiOpenApiDocument();
    const storeDoc = createStoreOpenApiDocument();

    expect(() =>
      assertServerRoutesDocumented(
        API_ROUTE_TABLE,
        Object.keys(API_HANDLERS),
        apiDoc,
      ),
    ).not.toThrow();
    expect(() =>
      assertServerRoutesDocumented(
        STORE_ROUTE_TABLE,
        Object.keys(STORE_HANDLERS),
        storeDoc,
      ),
    ).not.toThrow();

    expect(metricRouteFor(API_ROUTE_TABLE, "/nope")).toBe("unknown");
    expect(matchRouteTable(API_ROUTE_TABLE, "/undocumented", "GET")).toEqual({
      status: "not_found",
    });
    expect(
      matchRouteTable(STORE_ROUTE_TABLE, "/transfers/%E0%A4%A", "GET"),
    ).toMatchObject({
      status: "matched",
      params: { idempotencyKey: "%E0%A4%A" },
    });
    expect(() => decodeRouteParams({ idempotencyKey: "%E0%A4%A" })).toThrow(
      "Invalid path encoding",
    );
  });

  it("fails when a route is served without a table entry or schema", () => {
    const apiDoc = createApiOpenApiDocument();

    expect(() =>
      assertServerRoutesDocumented(
        API_ROUTE_TABLE,
        [...Object.keys(API_HANDLERS), "servedWithoutTableEntry"],
        apiDoc,
      ),
    ).toThrow("handlers missing from route table: servedWithoutTableEntry");

    expect(() =>
      assertServerRoutesDocumented(
        API_ROUTE_TABLE,
        Object.keys(API_HANDLERS).slice(1),
        apiDoc,
      ),
    ).toThrow("routes without handlers: getApiHealth");

    expect(() =>
      assertRoutesDocumented(
        [...API_ROUTES, { method: "GET", path: "/undocumented" }],
        apiDoc,
      ),
    ).toThrow("undocumented routes: GET /undocumented");

    const trimmed = createApiOpenApiDocument();
    const reconcile = trimmed.paths["/transfers/{idempotencyKey}/reconcile"];
    if (reconcile?.post) {
      reconcile.post.requestBody = undefined;
    }
    expect(() => assertRoutesDocumented(API_ROUTES, trimmed)).toThrow(
      "missing requestBody schema",
    );

    const noResponses = createApiOpenApiDocument();
    if (noResponses.paths["/health"]?.get) {
      noResponses.paths["/health"].get.responses = {};
    }
    expect(() => assertRoutesDocumented(API_ROUTES, noResponses)).toThrow(
      "missing responses",
    );

    expect(() =>
      assertRoutesDocumented(API_ROUTES.slice(1), createApiOpenApiDocument()),
    ).toThrow("stale documented routes: GET /health");
  });

  it("validates helper schemas and reports validation failures accurately", () => {
    expect(stringSchema().parse("ok")).toBe("ok");
    expect(() => stringSchema().parse(123, "name")).toThrow(
      "name must be a string",
    );
    expect(booleanSchema().parse(true)).toBe(true);
    expect(() => booleanSchema().parse("true", "flag")).toThrow(
      "flag must be a boolean",
    );
    expect(numberSchema().parse(12.5)).toBe(12.5);
    expect(() => numberSchema().parse(Number.NaN, "ms")).toThrow(
      "ms must be a finite number",
    );
    expect(decimalBigIntStringSchema().parse("42")).toBe("42");
    expect(() => decimalBigIntStringSchema().parse("abc", "block")).toThrow(
      "block must be a non-negative integer",
    );
    expect(arraySchema(stringSchema()).parse(["a"])).toEqual(["a"]);
    expect(() => arraySchema(stringSchema()).parse("x", "items")).toThrow(
      "items must be an array",
    );
    expect(anyObjectSchema().parse({ a: 1 })).toEqual({ a: 1 });
    const hash = `0x${"ab".repeat(32)}`;
    expect(hexHashSchema().parse(hash)).toBe(hash);
    expect(() => hexHashSchema().parse("0x1234", "blockHash")).toThrow(
      "blockHash must be a 0x-prefixed 32-byte hex string",
    );
    expect(hexHashSchema().toJsonSchema().pattern).toBe("^0x[0-9a-fA-F]{64}$");
    const hashPattern = new RegExp(
      hexHashSchema().toJsonSchema().pattern ?? "",
    );
    expect(hashPattern.test(hash)).toBe(true);
    expect(hashPattern.test(`${hash}00`)).toBe(false);
    const dropping = objectSchema({ known: requiredField(stringSchema()) });
    expect(dropping.toJsonSchema().additionalProperties).toBe(true);
    expect(dropping.parse({ known: "x", extra: 1 })).toEqual({ known: "x" });
    expect(reconcileRequestSchema.parse({})).toEqual({
      burnTxHash: undefined,
      attestationHash: undefined,
      mintTxHash: undefined,
    });

    const components: Record<string, JsonSchema> = {
      Item: {
        type: "object",
        properties: {
          code: { type: "string", minLength: 2, pattern: "^[A-Z]+$" },
          count: { type: "integer", minimum: 1 },
          mode: { type: "string", enum: ["a", "b"] },
          tag: { type: "string", const: "v1" },
          flag: { type: "boolean" },
          empty: { type: "null" },
          extra: { type: "number" },
        },
        required: ["code"],
        additionalProperties: false,
      },
    };
    expect(
      validateAgainstSchema(
        {
          code: "AB",
          count: 1,
          mode: "a",
          tag: "v1",
          flag: true,
          empty: null,
          extra: 1.5,
        },
        { $ref: "#/components/schemas/Item" },
        components,
      ),
    ).toEqual([]);
    expect(
      validateAgainstSchema(
        { code: "a", count: 0, mode: "z", tag: "v2", unknown: true },
        { $ref: "#/components/schemas/Item" },
        components,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      validateAgainstSchema({}, { $ref: "#/other/Foo" }, components)[0],
    ).toContain("unsupported $ref");
    expect(
      validateAgainstSchema(
        {},
        { $ref: "#/components/schemas/Missing" },
        components,
      )[0],
    ).toContain("unresolved schema reference");
    expect(
      validateAgainstSchema(
        "bad",
        { oneOf: [{ type: "integer" }, { type: "boolean" }] },
        components,
      )[0],
    ).toContain("expected value to match exactly one schema");
    expect(
      validateAgainstSchema(
        { k: 1 },
        { type: "object", additionalProperties: { type: "string" } },
      )[0],
    ).toContain("expected type string");
    expect(
      validateAgainstSchema(
        {},
        { type: "object", required: ["missing"], properties: {} },
      )[0],
    ).toContain("missing required property");
    expect(
      validateAgainstSchema("x", { type: "unknown" as string })[0],
    ).toContain("expected type unknown");
  });
});

describe("Operations API contract tests", () => {
  it("serves GET /openapi.json without authentication and records route metrics", async () => {
    const metrics = new MemoryMetrics();
    const server = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      runtime: makeRuntime(),
      token: TOKEN,
      port: 0,
      metrics,
    });
    apiServers.push(server);
    const { url } = await server.listen();

    const authHeaders = { authorization: `Bearer ${TOKEN}` };
    const unauth = await fetch(`${url}/openapi.json`);
    expect(unauth.status).toBe(200);
    const document = (await unauth.json()) as OpenApiDocument;
    assertValidOpenApi31Document(document);
    assertResponseMatchesSpec(document, "GET", "/openapi.json", 200, document);
    expect(document.paths["/openapi.json"]?.get?.security).toBeUndefined();

    const wrongMethod = await fetch(`${url}/openapi.json`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(wrongMethod.status).toBe(405);
    assertResponseMatchesSpec(
      document,
      "GET",
      "/openapi.json",
      405,
      await wrongMethod.json(),
    );

    expect(metrics.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_api_requests_total",
          labels: { method: "GET", route: "/openapi.json", status: "200" },
        }),
      ]),
    );
  });

  it("validates every API route response against the OpenAPI document", async () => {
    const store = new MemoryTransferStore();
    await store.create(makeRecord());
    const server = createApiServer({
      store,
      cursorStore: new MemoryIndexerCursorStore(),
      runtime: makeRuntime(),
      token: TOKEN,
      port: 0,
    });
    apiServers.push(server);
    const { url } = await server.listen();

    const authHeaders = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };
    const doc = (await (
      await fetch(`${url}/openapi.json`, { headers: authHeaders })
    ).json()) as OpenApiDocument;

    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    assertResponseMatchesSpec(doc, "GET", "/health", 200, await health.json());

    const unauth = await fetch(`${url}/transfers`);
    expect(unauth.status).toBe(401);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers",
      401,
      await unauth.json(),
    );

    const list = await fetch(`${url}/transfers`, { headers: authHeaders });
    expect(list.status).toBe(200);
    assertResponseMatchesSpec(doc, "GET", "/transfers", 200, await list.json());

    const detail = await fetch(`${url}/transfers/order-1`, {
      headers: authHeaders,
    });
    expect(detail.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      200,
      await detail.json(),
    );

    const missing = await fetch(`${url}/transfers/nope`, {
      headers: authHeaders,
    });
    expect(missing.status).toBe(404);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      404,
      await missing.json(),
    );

    const reconcileOk = await fetch(`${url}/transfers/order-1/reconcile`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ burnTxHash: "burn-1" }),
    });
    expect(reconcileOk.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers/{idempotencyKey}/reconcile",
      200,
      await reconcileOk.json(),
    );

    const reconcileBad = await fetch(`${url}/transfers/order-1/reconcile`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ burnTxHash: "" }),
    });
    expect(reconcileBad.status).toBe(400);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers/{idempotencyKey}/reconcile",
      400,
      await reconcileBad.json(),
    );

    const indexArc = await fetch(`${url}/index/arc/burns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        network: "mainnet",
        fromBlock: "10",
        toBlock: 20,
      }),
    });
    expect(indexArc.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/index/arc/{kind}",
      200,
      await indexArc.json(),
    );

    const indexArcBad = await fetch(`${url}/index/arc/burns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ network: "bad", fromBlock: 1, toBlock: 2 }),
    });
    expect(indexArcBad.status).toBe(400);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/index/arc/{kind}",
      400,
      await indexArcBad.json(),
    );

    const indexStellar = await fetch(`${url}/index/stellar/mints`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        network: "testnet",
        startLedger: 1,
        endLedger: 5,
      }),
    });
    expect(indexStellar.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/index/stellar/{kind}",
      200,
      await indexStellar.json(),
    );

    const syncArc = await fetch(`${url}/sync/arc/burns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        network: "mainnet",
        startBlock: "10",
        confirmations: 2,
      }),
    });
    expect(syncArc.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/sync/arc/{kind}",
      200,
      await syncArc.json(),
    );

    const syncStellar = await fetch(`${url}/sync/stellar/burns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ network: "testnet", startLedger: 1 }),
    });
    expect(syncStellar.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/sync/stellar/{kind}",
      200,
      await syncStellar.json(),
    );
  });
});

describe("Store server contract tests", () => {
  it("validates every store server route response against its OpenAPI document", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      token: TOKEN,
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();

    const docResponse = await fetch(`${url}/openapi.json`);
    expect(docResponse.status).toBe(200);
    const doc = (await docResponse.json()) as OpenApiDocument;
    assertValidOpenApi31Document(doc);
    assertResponseMatchesSpec(doc, "GET", "/openapi.json", 200, doc);

    const badOpenApiMethod = await fetch(`${url}/openapi.json`, {
      method: "POST",
    });
    expect(badOpenApiMethod.status).toBe(405);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/openapi.json",
      405,
      await badOpenApiMethod.json(),
    );

    const authHeaders = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };

    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    assertResponseMatchesSpec(doc, "GET", "/health", 200, await health.json());

    const created = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(makeRecord()),
    });
    expect(created.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers",
      200,
      await created.json(),
    );

    const createBad = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ idempotencyKey: "" }),
    });
    expect(createBad.status).toBe(400);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers",
      400,
      await createBad.json(),
    );

    const listed = await fetch(`${url}/transfers`, { headers: authHeaders });
    expect(listed.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers",
      200,
      await listed.json(),
    );

    const fetched = await fetch(`${url}/transfers/order-1`, {
      headers: authHeaders,
    });
    expect(fetched.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      200,
      await fetched.json(),
    );

    const updated = await fetch(`${url}/transfers/order-1`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify(makeRecord({ phase: "burned" })),
    });
    expect(updated.status).toBe(204);
    assertResponseMatchesSpec(
      doc,
      "PUT",
      "/transfers/{idempotencyKey}",
      204,
      undefined,
    );

    const claimed = await fetch(`${url}/transfers/order-1/claim`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ owner: "worker-1", leaseMs: 1_000 }),
    });
    expect(claimed.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers/{idempotencyKey}/claim",
      200,
      await claimed.json(),
    );

    const renewed = await fetch(`${url}/transfers/order-1/renew`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ owner: "worker-1", leaseMs: 1_000 }),
    });
    expect(renewed.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers/{idempotencyKey}/renew",
      200,
      await renewed.json(),
    );

    const released = await fetch(`${url}/transfers/order-1/release`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ owner: "worker-1" }),
    });
    expect(released.status).toBe(204);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers/{idempotencyKey}/release",
      204,
      undefined,
    );

    const deleted = await fetch(`${url}/transfers/order-1`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(deleted.status).toBe(204);
    assertResponseMatchesSpec(
      doc,
      "DELETE",
      "/transfers/{idempotencyKey}",
      204,
      undefined,
    );

    const putCursor = await fetch(`${url}/cursors/arc%3Aburns`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        stream: "arc:burns",
        blockNumber: "42",
        blockHash: BLOCK_HASH,
        updatedAt: 1_700_000_000_000,
      }),
    });
    expect(putCursor.status).toBe(204);
    assertResponseMatchesSpec(doc, "PUT", "/cursors/{stream}", 204, undefined);

    const getCursor = await fetch(`${url}/cursors/arc%3Aburns`, {
      headers: authHeaders,
    });
    expect(getCursor.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/cursors/{stream}",
      200,
      await getCursor.json(),
    );

    const delCursor = await fetch(`${url}/cursors/arc%3Aburns`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delCursor.status).toBe(204);
    assertResponseMatchesSpec(
      doc,
      "DELETE",
      "/cursors/{stream}",
      204,
      undefined,
    );

    const missingCursor = await fetch(`${url}/cursors/arc%3Aburns`, {
      headers: authHeaders,
    });
    expect(missingCursor.status).toBe(404);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/cursors/{stream}",
      404,
      await missingCursor.json(),
    );
  });

  it("round trips unknown optional fields on TransferRecord unchanged", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      token: TOKEN,
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();
    const doc = createStoreOpenApiDocument();
    const authHeaders = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };

    const withExtra = {
      ...makeRecord({ idempotencyKey: "extra-1" }),
      schemaVersion: 2,
      customMetadata: { source: "remote-v2", flags: ["keep"] },
    };

    const created = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(withExtra),
    });
    expect(created.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "POST",
      "/transfers",
      200,
      await created.json(),
    );

    const fetched = await fetch(`${url}/transfers/extra-1`, {
      headers: authHeaders,
    });
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as {
      transfer: Record<string, unknown>;
    };
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      200,
      fetchedBody,
    );
    expect(fetchedBody.transfer).toEqual(withExtra);

    const updatedRecord = {
      ...withExtra,
      phase: "burned",
      extraAuditTag: "preserved-on-put",
    };
    const putRes = await fetch(`${url}/transfers/extra-1`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify(updatedRecord),
    });
    expect(putRes.status).toBe(204);

    const afterPut = (await (
      await fetch(`${url}/transfers/extra-1`, { headers: authHeaders })
    ).json()) as { transfer: Record<string, unknown> };
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      200,
      afterPut,
    );
    expect(afterPut.transfer).toEqual(updatedRecord);
  });

  it("checks authentication before rejecting malformed path encoding", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      token: TOKEN,
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();
    const doc = createStoreOpenApiDocument();

    const unauth = await fetch(`${url}/transfers/%E0%A4%A`);
    expect(unauth.status).toBe(401);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      401,
      await unauth.json(),
    );

    const authed = await fetch(`${url}/transfers/%E0%A4%A`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(authed.status).toBe(400);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/transfers/{idempotencyKey}",
      400,
      await authed.json(),
    );
  });

  it("validates 501 response when cursor store is absent", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();
    const doc = createStoreOpenApiDocument();

    const response = await fetch(`${url}/cursors/arc%3Aburns`);
    expect(response.status).toBe(501);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/cursors/{stream}",
      501,
      await response.json(),
    );

    const unsupported = await fetch(`${url}/cursors/arc%3Aburns`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(unsupported.status).toBe(501);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/cursors/{stream}",
      501,
      await unsupported.json(),
    );
  });

  it("returns 405 for unsupported cursor methods when the cursor store is present", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      token: TOKEN,
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();
    const doc = createStoreOpenApiDocument();

    const response = await fetch(`${url}/cursors/arc%3Aburns`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(405);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/cursors/{stream}",
      405,
      await response.json(),
    );
  });
});

function concretePath(path: string): string {
  return path
    .replace("{idempotencyKey}", "order-1")
    .replace("{stream}", "arc%3Aburns")
    .replace("{eventId}", "evt-1")
    .replace("{kind}", "burns");
}

async function exerciseRouteTable<OpId extends string>(
  table: readonly RouteSpec<OpId>[],
  doc: OpenApiDocument,
  baseUrl: string,
): Promise<string[]> {
  const exercised: string[] = [];
  for (const route of table) {
    const operation = route.operation;
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}${concretePath(route.path)}`, {
      method: route.method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body:
        route.method === "POST" || route.method === "PUT" ? "{}" : undefined,
      signal: controller.signal,
    });
    const status = response.status;
    const documented = operation.responses[String(status)];
    const isStream =
      status === 200 &&
      documented?.content?.["text/event-stream"] !== undefined;
    let body: unknown;
    if (isStream) {
      controller.abort();
    } else {
      const raw = await response.text();
      if (
        (response.headers.get("content-type") ?? "").includes(
          "application/json",
        )
      ) {
        body = JSON.parse(raw);
      }
    }

    expect(
      documented,
      `${route.method} ${route.path} answered undocumented status ${status}`,
    ).toBeDefined();
    const schema = documented?.content?.["application/json"]?.schema;
    if (body !== undefined && schema !== undefined) {
      expect(
        validateAgainstSchema(body, schema, doc.components.schemas),
        `${route.method} ${route.path} ${status} body`,
      ).toEqual([]);
    }
    exercised.push(operation.operationId);
  }
  return exercised.sort();
}

describe("Route table coverage over HTTP dispatch", () => {
  it("dispatches every operations API table entry and documents each answer", async () => {
    const server = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      inboxStore: new MemoryEventInboxStore(),
      runtime: makeRuntime(),
      token: TOKEN,
      console: true,
      metrics: new MemoryMetrics(),
      port: 0,
    });
    apiServers.push(server);
    const { url } = await server.listen();
    const doc = createApiOpenApiDocument();

    const exercised = await exerciseRouteTable(API_ROUTE_TABLE, doc, url);
    expect(exercised).toEqual(
      API_ROUTE_TABLE.map((route) => route.operation.operationId).sort(),
    );

    for (const path of ["/simulate/extra", "/livez/extra", "/inbox/a/b/c"]) {
      const response = await fetch(`${url}${path}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.status, path).toBe(404);
    }
  });

  it("dispatches every store server table entry and documents each answer", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      inboxStore: new MemoryEventInboxStore(),
      token: TOKEN,
      metrics: new MemoryMetrics(),
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();
    const doc = createStoreOpenApiDocument();

    const exercised = await exerciseRouteTable(STORE_ROUTE_TABLE, doc, url);
    expect(exercised).toEqual(
      STORE_ROUTE_TABLE.map((route) => route.operation.operationId).sort(),
    );

    for (const path of ["/transfers/durations/extra", "/inbox/a/b/c"]) {
      const response = await fetch(`${url}${path}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.status, path).toBe(404);
    }
  });

  it("serves operational routes with their documented auth behavior", async () => {
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      inboxStore: new MemoryEventInboxStore(),
      runtime: makeRuntime(),
      token: TOKEN,
      metrics: new MemoryMetrics(),
      port: 0,
    });
    apiServers.push(api);
    const { url } = await api.listen();
    const doc = createApiOpenApiDocument();

    const livez = await fetch(`${url}/livez`);
    expect(livez.status).toBe(200);
    assertResponseMatchesSpec(doc, "GET", "/livez", 200, await livez.json());

    const readyz = await fetch(`${url}/readyz`);
    expect([200, 503]).toContain(readyz.status);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/readyz",
      readyz.status,
      await readyz.json(),
    );

    const metricsUnauth = await fetch(`${url}/metrics`);
    expect(metricsUnauth.status).toBe(401);
    const metricsAuth = await fetch(`${url}/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(metricsAuth.status).toBe(200);
    expect(metricsAuth.headers.get("content-type")).toContain("text/plain");

    const simulateUnauth = await fetch(`${url}/simulate`);
    expect(simulateUnauth.status).toBe(401);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/simulate",
      401,
      await simulateUnauth.json(),
    );

    const consoleOff = await fetch(`${url}/console`);
    expect(consoleOff.status).toBe(404);

    const inboxList = await fetch(`${url}/inbox`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(inboxList.status).toBe(200);
    assertResponseMatchesSpec(
      doc,
      "GET",
      "/inbox",
      200,
      await inboxList.json(),
    );

    const attachUnauth = await fetch(`${url}/inbox/evt-1/attach`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(attachUnauth.status).toBe(401);
  });

  it("returns 501 for inbox routes when no inbox store is configured", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      token: TOKEN,
      port: 0,
    });
    storeServers.push(server);
    const { url } = await server.listen();
    const doc = createStoreOpenApiDocument();

    const response = await fetch(`${url}/inbox`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(501);
    assertResponseMatchesSpec(doc, "GET", "/inbox", 501, await response.json());
  });
});
