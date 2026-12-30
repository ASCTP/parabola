export interface OpenApiRouteSpec {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  tag: string;
  summary: string;
  requiresAuth: boolean;
  exampleBody?: Record<string, unknown>;
}

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
  };
  paths: Record<string, Record<string, unknown>>;
}

export const API_ROUTES: readonly OpenApiRouteSpec[] = [
  {
    method: "GET",
    path: "/health",
    tag: "System",
    summary: "Health check endpoint",
    requiresAuth: false,
  },
  {
    method: "GET",
    path: "/transfers",
    tag: "Transfers",
    summary: "List all stored transfers",
    requiresAuth: true,
  },
  {
    method: "GET",
    path: "/transfers/export",
    tag: "Transfers",
    summary:
      "Stream transfers created in a time range as settlement export rows (NDJSON or CSV)",
    requiresAuth: true,
  },
  {
    method: "GET",
    path: "/transfers/{idempotencyKey}",
    tag: "Transfers",
    summary: "Get a transfer record by idempotency key",
    requiresAuth: true,
  },
  {
    method: "POST",
    path: "/transfers/{idempotencyKey}/reconcile",
    tag: "Transfers",
    summary: "Reconcile on-chain burn or mint evidence into a transfer record",
    requiresAuth: true,
    exampleBody: { burnTxHash: "0xabc123" },
  },
  {
    method: "GET",
    path: "/cursors",
    tag: "Indexers",
    summary: "List all persisted indexer cursors",
    requiresAuth: true,
  },
];

/** Build an OpenAPI 3.1.0 description of the Parabola HTTP operations API. */
export function buildApiOpenApiDocument(version = "0.5.0"): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of API_ROUTES) {
    const entry = paths[route.path] ?? {};
    entry[route.method.toLowerCase()] = {
      tags: [route.tag],
      summary: route.summary,
      security: route.requiresAuth ? [{ bearerAuth: [] }] : [],
      ...(route.exampleBody
        ? {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  example: route.exampleBody,
                },
              },
            },
          }
        : {}),
      responses: {
        "200": { description: "Success" },
        ...(route.requiresAuth
          ? { "401": { description: "Unauthorized" } }
          : {}),
      },
    };
    paths[route.path] = entry;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Parabola Operations API",
      version,
    },
    paths,
  };
}

/** Generate a copy-and-paste curl command for a route (token sent only via Authorization header). */
export function generateCurlExample(
  route: OpenApiRouteSpec,
  baseUrl = "http://127.0.0.1:8787",
): string {
  const parts = [`curl -X ${route.method} "${baseUrl}${route.path}"`];
  if (route.requiresAuth) {
    parts.push('-H "Authorization: Bearer $PARABOLA_API_TOKEN"');
  }
  if (route.exampleBody) {
    parts.push('-H "Content-Type: application/json"');
    parts.push(`-d '${JSON.stringify(route.exampleBody)}'`);
  }
  return parts.join(" \\\n  ");
}

/** Generate a typed TypeScript fetch example for a route. */
export function generateClientExample(
  route: OpenApiRouteSpec,
  baseUrl = "http://127.0.0.1:8787",
): string {
  const headers: Record<string, string> = {};
  if (route.requiresAuth) {
    headers.Authorization = "Bearer <PARABOLA_API_TOKEN>";
  }
  if (route.exampleBody) {
    headers["Content-Type"] = "application/json";
  }
  return `const res = await fetch("${baseUrl}${route.path}", {
  method: "${route.method}",
  headers: ${JSON.stringify(headers, null, 2)},${
    route.exampleBody
      ? `\n  body: JSON.stringify(${JSON.stringify(route.exampleBody)}),`
      : ""
  }
});
const data = await res.json();`;
}

/**
 * Render an interactive HTML API explorer from the OpenAPI 3.1.0 document.
 * The bearer token is held strictly in memory (never written to browser storage or URLs).
 */
export function renderApiExplorerHtml(
  doc: OpenApiDocument = buildApiOpenApiDocument(),
): string {
  const routesHtml = Object.entries(doc.paths)
    .flatMap(([path, methods]) =>
      Object.entries(methods).map(
        ([method, spec]) =>
          `<article data-method="${method.toUpperCase()}" data-path="${path}"><h3>${method.toUpperCase()} ${path}</h3><p>${String((spec as { summary?: string }).summary ?? "")}</p></article>`,
      ),
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${doc.info.title}: Interactive Explorer</title>
</head>
<body>
  <h1>${doc.info.title} (${doc.info.version})</h1>
  <form id="explorer-form">
    <input id="base-url" type="url" value="http://127.0.0.1:8787" />
    <input id="bearer-token" type="password" autocomplete="off" placeholder="Bearer token (memory only)" />
    <button type="submit">Send Request</button>
  </form>
  <div id="cors-hint" hidden>Cross-origin request blocked. Enable CORS headers on your deployment reverse proxy.</div>
  <section id="routes">${routesHtml}</section>
</body>
</html>`;
}
