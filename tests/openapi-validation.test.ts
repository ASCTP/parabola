import { validate } from "@readme/openapi-parser";
import { describe, expect, it } from "vitest";
import {
  createApiOpenApiDocument,
  createStoreOpenApiDocument,
} from "../src/api.js";

describe("generated OpenAPI documents", () => {
  it.each([
    ["operations API", () => createApiOpenApiDocument()],
    ["store server", () => createStoreOpenApiDocument()],
  ])("%s document passes OpenAPI 3.1 validation", async (_name, create) => {
    const document = JSON.parse(JSON.stringify(create()));

    await expect(validate(document)).resolves.toBeDefined();
  });
});
