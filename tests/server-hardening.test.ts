import { createConnection } from "node:net";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HTTP_LIMITS,
  createApiServer,
  createStoreServer,
  normalizeRequestPath,
  resolveHttpLimits,
} from "../src/api.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";

function sendRaw(
  port: number,
  chunks: readonly string[],
  delayMs = 0,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () => resolve(response));
    socket.on("close", () => resolve(response));
    socket.on("error", (err) => {
      if (response.length > 0) {
        resolve(response);
      } else {
        reject(err);
      }
    });
    socket.on("connect", () => {
      if (delayMs === 0) {
        for (const chunk of chunks) {
          socket.write(chunk);
        }
      } else {
        let idx = 0;
        const writeNext = () => {
          if (idx >= chunks.length || socket.destroyed) {
            return;
          }
          socket.write(chunks[idx] as string);
          idx += 1;
          if (idx < chunks.length) {
            setTimeout(writeNext, delayMs);
          }
        };
        writeNext();
      }
    });
  });
}

describe("HTTP server hardening limits and raw-socket defenses", () => {
  it("applies default limits and validates limit overrides", () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({ store, cursorStore, port: 0 });
    expect(api.server.requestTimeout).toBe(
      DEFAULT_HTTP_LIMITS.requestTimeoutMs,
    );
    expect(api.server.headersTimeout).toBe(
      DEFAULT_HTTP_LIMITS.headersTimeoutMs,
    );
    expect(api.server.keepAliveTimeout).toBe(
      DEFAULT_HTTP_LIMITS.keepAliveTimeoutMs,
    );
    expect(api.server.maxConnections).toBe(DEFAULT_HTTP_LIMITS.maxConnections);

    expect(() => resolveHttpLimits({ maxHeaderSize: 0 })).toThrow(RangeError);
    expect(() => resolveHttpLimits({ maxHeadersCount: -1 })).toThrow(
      RangeError,
    );
    expect(() => resolveHttpLimits({ requestTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveHttpLimits({ maxConnections: 0 })).toThrow(RangeError);
  });

  it("rejects oversized headers (431), too many headers (431), malformed requests (400), slow requests (408), and unsupported methods (405)", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({
      store,
      cursorStore,
      port: 0,
      token: "test-bearer-token-0123456789abcdef",
      limits: {
        maxHeaderSize: 1_024,
        maxHeadersCount: 8,
        headersTimeoutMs: 200,
        requestTimeoutMs: 250,
        keepAliveTimeoutMs: 500,
        maxConnections: 32,
      },
    });
    const address = await api.listen();

    try {
      // 1. Oversized header -> 431 + Connection: close
      const hugeHeader = "x".repeat(2_048);
      const oversizedRes = await sendRaw(address.port, [
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Huge: ${hugeHeader}\r\n\r\n`,
      ]);
      expect(oversizedRes).toContain("HTTP/1.1 431");
      expect(oversizedRes.toLowerCase()).toContain("connection: close");

      // 2. Too many headers (> maxHeadersCount) -> 431 + Connection: close
      const manyHeaders = Array.from(
        { length: 12 },
        (_, i) => `X-H-${i}: v`,
      ).join("\r\n");
      const tooManyRes = await sendRaw(address.port, [
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n${manyHeaders}\r\n\r\n`,
      ]);
      expect(tooManyRes).toContain("HTTP/1.1 431");
      expect(tooManyRes.toLowerCase()).toContain("connection: close");

      // 3. Malformed HTTP request -> 400 + Connection: close
      const malformedRes = await sendRaw(address.port, [
        "NOT_A_VALID_HTTP_REQUEST\r\n\r\n",
      ]);
      expect(malformedRes).toContain("HTTP/1.1 400");
      expect(malformedRes.toLowerCase()).toContain("connection: close");

      // 4. Slow headers exceeding headersTimeoutMs -> 408 + Connection: close
      const slowRes = await sendRaw(
        address.port,
        ["GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n"],
        0,
      );
      expect(slowRes).toContain("HTTP/1.1 408");
      expect(slowRes.toLowerCase()).toContain("connection: close");

      // 5. Unsupported HTTP method (TRACE, PATCH) -> 405
      const traceRes = await sendRaw(address.port, [
        "TRACE /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      ]);
      expect(traceRes).toContain("HTTP/1.1 405");
    } finally {
      await api.close();
    }
  });

  it("blocks encoded slashes, repeated slashes, null bytes, and traversal paths on both API and store servers", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({
      store,
      cursorStore,
      port: 0,
      token: "test-bearer-token-0123456789abcdef",
    });
    const storeServer = createStoreServer({
      transferStore: store,
      cursorStore,
      port: 0,
      token: "test-bearer-token-0123456789abcdef",
    });

    const apiAddr = await api.listen();
    const storeAddr = await storeServer.listen();

    try {
      const dangerousPaths = [
        "/health/../transfers",
        "/transfers/%2e%2e/health",
        "/transfers//order-1",
        "/transfers/order%5c1",
        "/transfers/order%001",
      ];

      for (const path of dangerousPaths) {
        expect(() => normalizeRequestPath(path)).toThrow();

        const apiRes = await sendRaw(apiAddr.port, [
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        ]);
        expect(apiRes).toContain("HTTP/1.1 400");

        const storeRes = await sendRaw(storeAddr.port, [
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        ]);
        expect(storeRes).toContain("HTTP/1.1 400");
      }

      // Valid paths continue to work normally
      expect(normalizeRequestPath("/transfers/order-1")).toBe(
        "/transfers/order-1",
      );
      expect(normalizeRequestPath("/health?check=1")).toBe("/health");
    } finally {
      await api.close();
      await storeServer.close();
    }
  });
});
