import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type ApiKeyInfo,
  type ApiKeyStore,
  apiKeyInfo,
  createApiKey,
  PARABOLA_OPERATE_SCOPE,
  PARABOLA_READ_SCOPE,
  revokeApiKey,
  rotateApiKey,
} from "./api-keys.js";
import {
  HttpRequestError,
  readJson,
  requiredString,
  requireObject,
  sendJson,
} from "./http-json.js";

/** The first path segment, so `/transfers/abc` and `/transfers` count together. */
export function apiRouteGroup(path: string): string {
  return path.split("/").filter(Boolean)[0] ?? "root";
}

/** Reads need the read scope. Anything else, and all key management, needs operate. */
export function requiredApiScope(method: string | undefined, path: string) {
  if (apiRouteGroup(path) === "keys") {
    return PARABOLA_OPERATE_SCOPE;
  }
  return method === "GET" || method === "HEAD"
    ? PARABOLA_READ_SCOPE
    : PARABOLA_OPERATE_SCOPE;
}

export function hasApiScope(key: ApiKeyInfo, scope: string): boolean {
  // Operate implies read, as it does for the static token.
  return (
    key.scopes.includes(scope) ||
    (scope === PARABOLA_READ_SCOPE &&
      key.scopes.includes(PARABOLA_OPERATE_SCOPE))
  );
}

export function sendInsufficientScope(
  response: ServerResponse,
  scope: string,
): void {
  response.setHeader(
    "www-authenticate",
    `Bearer realm="parabola", error="insufficient_scope", scope="${scope}"`,
  );
  sendJson(response, 403, { error: "Insufficient scope" });
}

function optionalTime(body: Record<string, unknown>, name: string) {
  const value = body[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new HttpRequestError(400, `${name} must be epoch milliseconds`);
  }
  return value as number;
}

function scopesFrom(body: Record<string, unknown>): string[] {
  const scopes = body.scopes;
  if (
    !Array.isArray(scopes) ||
    scopes.some((scope) => typeof scope !== "string")
  ) {
    throw new HttpRequestError(400, "scopes must be an array of strings");
  }
  return scopes as string[];
}

/** True when the request carries no body, so a rotate call may omit Content-Type. */
function hasNoBody(request: IncomingMessage): boolean {
  const length = request.headers["content-length"];
  return (
    request.headers["transfer-encoding"] === undefined &&
    (length === undefined || length === "0")
  );
}

function decodeIdSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpRequestError(400, "Malformed API key id");
  }
}

/**
 * Serves `/keys`. Resolves false for any other path. The caller has already checked
 * that the request carries the operate scope.
 */
export async function handleApiKeysRequest(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  store: ApiKeyStore,
  maxBodyBytes: number,
): Promise<boolean> {
  const method = request.method;
  const body = async () => requireObject(await readJson(request, maxBodyBytes));
  const optionalBody = async () => (hasNoBody(request) ? {} : body());
  if (path === "/keys") {
    if (method === "GET") {
      sendJson(response, 200, {
        keys: (await store.list()).map(apiKeyInfo),
      });
      return true;
    }
    if (method === "POST") {
      const input = await body();
      const name = input.name;
      if (name !== undefined && typeof name !== "string") {
        throw new HttpRequestError(400, "name must be a string");
      }
      const expiresAt = optionalTime(input, "expiresAt");
      const created = await createApiKey(store, {
        owner: requiredString(input, "owner"),
        scopes: scopesFrom(input),
        ...(name === undefined ? {} : { name }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      response.setHeader("cache-control", "no-store");
      sendJson(response, 201, created);
      return true;
    }
    sendJson(response, 405, { error: "Method not allowed" });
    return true;
  }
  if (path === "/keys/usage") {
    if (method !== "GET") {
      sendJson(response, 405, { error: "Method not allowed" });
      return true;
    }
    sendJson(response, 200, { usage: await store.usage() });
    return true;
  }
  const action = /^\/keys\/([^/]+)\/(revoke|rotate)$/.exec(path);
  if (!action) {
    return false;
  }
  if (method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed" });
    return true;
  }
  const id = decodeIdSegment(action[1] as string);
  if (action[2] === "revoke") {
    sendJson(response, 200, { key: await revokeApiKey(store, id) });
    return true;
  }
  const overlapMs = optionalTime(await optionalBody(), "overlapMs");
  const rotated = await rotateApiKey(store, id, {
    ...(overlapMs === undefined ? {} : { overlapMs }),
  });
  response.setHeader("cache-control", "no-store");
  sendJson(response, 201, rotated);
  return true;
}
