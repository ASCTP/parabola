#!/usr/bin/env node
// Generates Draft 2020-12 JSON Schema files for every webhook event type into
// schemas/webhooks/v1/ (published in the npm package) and
// website/public/schemas/webhooks/v1/ (published on the documentation site).
//
// Requires `pnpm build` first so schema builders can be imported from dist/.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAllWebhookJsonSchemas,
  WEBHOOK_EVENT_SCHEMA_VERSION,
} from "../dist/webhooks/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const VERSION_DIR = `v${WEBHOOK_EVENT_SCHEMA_VERSION}`;

const TARGET_DIRS = [join(ROOT, "schemas", "webhooks", VERSION_DIR)];
const websiteDir = join(ROOT, "website");
if (existsSync(websiteDir)) {
  TARGET_DIRS.push(
    join(websiteDir, "public", "schemas", "webhooks", VERSION_DIR),
  );
}

const schemas = buildAllWebhookJsonSchemas();

for (const dir of TARGET_DIRS) {
  mkdirSync(dir, { recursive: true });
  for (const [filename, schema] of Object.entries(schemas)) {
    writeFileSync(
      join(dir, filename),
      `${JSON.stringify(schema, null, 2)}\n`,
      "utf8",
    );
  }
  console.log(`wrote ${Object.keys(schemas).length} schemas to ${dir}`);
}
