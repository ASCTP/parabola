import { afterEach, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer } from "../src/api.js";
import { CONSOLE_CSP_HEADER } from "../src/console.js";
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

describe("Read-only operator console (/console)", () => {
  it("is disabled by default and returns 404", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({
      store,
      cursorStore,
      runtime: createSettlementRuntime(store),
      port: 0,
    });
    servers.push(api);
    const { url } = await api.listen();

    const res = await fetch(`${url}/console`);
    expect(res.status).toBe(404);
  });

  it("serves the console HTML with a strict CSP header when enabled", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({
      store,
      cursorStore,
      runtime: createSettlementRuntime(store),
      console: true,
      token: "console-test-bearer-token-at-least-32-chars",
      port: 0,
    });
    servers.push(api);
    const { url } = await api.listen();

    const res = await fetch(`${url}/console`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toBe(CONSOLE_CSP_HEADER);
    const html = await res.text();
    expect(html).toContain("Parabola Operator Console");
    expect(html).toContain('id="auth-form"');

    // Underlying API routes remain protected by bearer auth
    expect((await fetch(`${url}/transfers`)).status).toBe(401);
    expect(
      (
        await fetch(`${url}/transfers`, {
          headers: {
            authorization: "Bearer console-test-bearer-token-at-least-32-chars",
          },
        })
      ).status,
    ).toBe(200);
  });
});
