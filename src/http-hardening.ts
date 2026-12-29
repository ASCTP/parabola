import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { HttpRequestError, sendJson } from "./http-json.js";

export interface HttpServerLimits {
  /** Maximum total HTTP header size in bytes (default: 16_384). */
  maxHeaderSize?: number;
  /** Maximum number of HTTP headers (default: 64). */
  maxHeadersCount?: number;
  /** Maximum time in ms to receive a full request (default: 30_000). */
  requestTimeoutMs?: number;
  /** Maximum time in ms to receive request headers (default: 10_000). */
  headersTimeoutMs?: number;
  /** Keep-alive idle timeout in ms (default: 5_000). */
  keepAliveTimeoutMs?: number;
  /** Maximum concurrent TCP connections (default: 256). */
  maxConnections?: number;
}

export const DEFAULT_HTTP_LIMITS: Readonly<Required<HttpServerLimits>> = {
  maxHeaderSize: 16_384,
  maxHeadersCount: 64,
  requestTimeoutMs: 30_000,
  headersTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
  maxConnections: 256,
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "HEAD"]);

function assertPositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

export function resolveHttpLimits(
  overrides?: HttpServerLimits,
): Required<HttpServerLimits> {
  return {
    maxHeaderSize: assertPositiveInt(
      overrides?.maxHeaderSize ?? DEFAULT_HTTP_LIMITS.maxHeaderSize,
      "limits.maxHeaderSize",
    ),
    maxHeadersCount: assertPositiveInt(
      overrides?.maxHeadersCount ?? DEFAULT_HTTP_LIMITS.maxHeadersCount,
      "limits.maxHeadersCount",
    ),
    requestTimeoutMs: assertPositiveInt(
      overrides?.requestTimeoutMs ?? DEFAULT_HTTP_LIMITS.requestTimeoutMs,
      "limits.requestTimeoutMs",
    ),
    headersTimeoutMs: assertPositiveInt(
      overrides?.headersTimeoutMs ?? DEFAULT_HTTP_LIMITS.headersTimeoutMs,
      "limits.headersTimeoutMs",
    ),
    keepAliveTimeoutMs: assertPositiveInt(
      overrides?.keepAliveTimeoutMs ?? DEFAULT_HTTP_LIMITS.keepAliveTimeoutMs,
      "limits.keepAliveTimeoutMs",
    ),
    maxConnections: assertPositiveInt(
      overrides?.maxConnections ?? DEFAULT_HTTP_LIMITS.maxConnections,
      "limits.maxConnections",
    ),
  };
}

/**
 * Validates and normalizes an incoming HTTP request path so repeated slashes,
 * encoded slashes, null bytes, or dot-segment traversal cannot bypass routing
 * or authentication. Undecodable segments are left to
 * {@link assertDecodablePath}, which runs after authentication.
 */
export function normalizeRequestPath(rawUrl: string | undefined): string {
  const input = rawUrl ?? "/";
  if (input.includes("\0") || /%00/i.test(input)) {
    throw new HttpRequestError(400, "Invalid request path");
  }

  const queryIndex = input.indexOf("?");
  const rawPath = queryIndex === -1 ? input : input.slice(0, queryIndex);

  if (!rawPath.startsWith("/")) {
    throw new HttpRequestError(400, "Invalid request path");
  }
  if (rawPath.includes("//") || rawPath.includes("\\")) {
    throw new HttpRequestError(400, "Invalid request path");
  }
  if (/%5c/i.test(rawPath)) {
    throw new HttpRequestError(400, "Invalid request path");
  }

  const segments = rawPath.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new HttpRequestError(400, "Invalid request path");
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      continue;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new HttpRequestError(400, "Invalid request path");
    }
  }

  return rawPath;
}

/** Rejects a path holding a segment that cannot be percent-decoded. */
export function assertDecodablePath(path: string): void {
  try {
    for (const segment of path.split("/")) {
      decodeURIComponent(segment);
    }
  } catch {
    throw new HttpRequestError(400, "Invalid path encoding");
  }
}

export function enforceRequestGuards(
  request: IncomingMessage,
  response: ServerResponse,
  limits: Required<HttpServerLimits>,
): boolean {
  const headerCount = Math.floor(request.rawHeaders.length / 2);
  if (headerCount > limits.maxHeadersCount) {
    response.setHeader("Connection", "close");
    sendJson(response, 431, { error: "Request header fields too large" });
    return false;
  }

  const method = (request.method ?? "").toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    sendJson(response, 405, { error: "Method not allowed" });
    return false;
  }

  return true;
}

function writeRawErrorAndClose(
  socket: Duplex,
  statusLine: string,
  message: string,
): void {
  const body = JSON.stringify({ error: message });
  socket.end(
    `HTTP/1.1 ${statusLine}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

export function applyServerHardening(
  server: Server,
  limits: Required<HttpServerLimits>,
): void {
  // Set slightly above limits.maxHeadersCount so Node delivers the request and
  // our guard can respond with 431 instead of silently truncating headers.
  server.maxHeadersCount = limits.maxHeadersCount + 16;
  server.requestTimeout = limits.requestTimeoutMs;
  server.headersTimeout = limits.headersTimeoutMs;
  server.keepAliveTimeout = limits.keepAliveTimeoutMs;
  server.maxConnections = limits.maxConnections;

  server.on("connection", (socket) => {
    let requestReceived = false;
    const headerTimer = setTimeout(() => {
      if (!requestReceived && socket.writable) {
        writeRawErrorAndClose(socket, "408 Request Timeout", "Request timeout");
      }
    }, limits.headersTimeoutMs);
    headerTimer.unref?.();

    const clearHeaderTimer = () => {
      requestReceived = true;
      clearTimeout(headerTimer);
    };
    socket.once("close", clearHeaderTimer);
    server.once("request", (req) => {
      if (req.socket === socket) {
        clearHeaderTimer();
      }
    });
  });

  server.on("clientError", (err: NodeJS.ErrnoException, socket: Duplex) => {
    if (!socket.writable || err.code === "ECONNRESET") {
      socket.destroy();
      return;
    }
    if (err.code === "HPE_HEADER_OVERFLOW") {
      writeRawErrorAndClose(
        socket,
        "431 Request Header Fields Too Large",
        "Request header fields too large",
      );
      return;
    }
    if (err.code === "ERR_HTTP_REQUEST_TIMEOUT") {
      writeRawErrorAndClose(socket, "408 Request Timeout", "Request timeout");
      return;
    }
    writeRawErrorAndClose(socket, "400 Bad Request", "Bad request");
  });
}
