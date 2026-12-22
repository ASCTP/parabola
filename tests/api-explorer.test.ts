import { afterEach, describe, expect, it } from "vitest";
import {
  API_ROUTES,
  type ApiServer,
  buildApiOpenApiDocument,
  createApiServer,
  generateClientExample,
  generateCurlExample,
  renderApiExplorerHtml,
} from "../src/api.js";
import { MemoryTransferStore } from "../src/execution/index.js";
import { MemoryIndexerCursorStore } from "../src/indexer/index.js";
import { createSettlementRuntime } from "../src/runtime.js";

const servers: ApiServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) {
      await s.close();
    }
  }
});

describe("Interactive API Explorer and OpenAPI 3.1 description", () => {
  it("builds an OpenAPI 3.1.0 document containing every route and generates curl/client examples", () => {
    const doc = buildApiOpenApiDocument("0.5.0");
    expect(doc.openapi).toBe("3.1.0");

    for (const route of API_ROUTES) {
      expect(doc.paths[route.path]).toBeDefined();
      const curl = generateCurlExample(route, "https://api.example.com");
      expect(curl).toContain(route.method);
      expect(curl).toContain(route.path);
      const client = generateClientExample(route, "https://api.example.com");
      expect(client).toContain(route.path);
    }

    const html = renderApiExplorerHtml(doc);
    expect(html).toContain("/health");
    expect(html).toContain("/transfers");
    expect(html).toContain("Cross-origin request blocked");
    // Token must never be persisted to browser storage
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
  });

  it("executes a documented route against a local API server with bearer token only in Authorization header", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({
      store,
      cursorStore,
      runtime: createSettlementRuntime(store),
      token: "explorer-test-token-0123456789abcdef-long",
      port: 0,
    });
    servers.push(api);
    const { url } = await api.listen();

    const healthRes = await fetch(`${url}/health`);
    expect(healthRes.status).toBe(200);

    const transfersRes = await fetch(`${url}/transfers`, {
      headers: {
        authorization: "Bearer explorer-test-token-0123456789abcdef-long",
      },
    });
    expect(transfersRes.status).toBe(200);
    expect(await transfersRes.json()).toEqual({ transfers: [] });
  });
});
