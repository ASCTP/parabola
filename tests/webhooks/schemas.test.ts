import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../../src/execution/contracts.js";
import {
  buildAllWebhookJsonSchemas,
  TRANSFER_WEBHOOK_EVENT_TYPES,
  validateTransferWebhookEvent,
  validateWebhookEvent,
  WEBHOOK_EVENT_SCHEMA_VERSION,
} from "../../src/webhooks/schemas.js";
import { transferWebhookEvent } from "../../src/webhooks/transfer-event.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function sampleRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-schema-1",
    phase: "minted",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "25.00",
    recipient: "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    ...overrides,
  };
}

describe("versioned webhook event schemas and validators", () => {
  it("validates sample events for every transfer event type", () => {
    for (const eventType of TRANSFER_WEBHOOK_EVENT_TYPES) {
      const event = transferWebhookEvent(sampleRecord(), {
        id: `evt_${eventType}`,
        type: eventType,
        createdAt: 1_700_000_010_000,
      });

      expect(event.schemaVersion).toBe(WEBHOOK_EVENT_SCHEMA_VERSION);

      const validated = validateWebhookEvent(event);
      expect(validated.ok).toBe(true);
      if (validated.ok) {
        expect(validated.value.type).toBe(eventType);
      }

      const typed = validateTransferWebhookEvent(event, eventType);
      expect(typed.ok).toBe(true);
    }
  });

  it("rejects mutated or invalid events with precise field-level messages", () => {
    const nonObject = validateWebhookEvent("not-an-object");
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.errors[0]?.path).toBe("$");
    }

    const base = transferWebhookEvent(sampleRecord(), {
      id: "evt_bad",
      type: "transfer.minted",
      createdAt: 1_700_000_010_000,
    });

    const wrongType = validateTransferWebhookEvent(base, "transfer.failed");
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) {
      expect(wrongType.errors[0]?.path).toBe("type");
      expect(wrongType.errors[0]?.message).toContain("transfer.failed");
    }

    const mutated = validateWebhookEvent({
      schemaVersion: 99,
      id: "",
      type: "transfer.unknown",
      createdAt: Number.NaN,
      data: {
        idempotencyKey: "",
        phase: "invalid_phase",
        from: "solana",
        to: "ethereum",
        network: "devnet",
        amount: "",
        recipient: "",
        createdAt: "bad",
        updatedAt: null,
      },
    });
    expect(mutated.ok).toBe(false);
    if (!mutated.ok) {
      const paths = mutated.errors.map((err) => err.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          "schemaVersion",
          "id",
          "type",
          "createdAt",
          "data.idempotencyKey",
          "data.phase",
          "data.from",
          "data.to",
          "data.network",
          "data.amount",
          "data.recipient",
          "data.createdAt",
          "data.updatedAt",
        ]),
      );
    }

    const missingData = validateWebhookEvent({
      schemaVersion: 1,
      id: "evt_1",
      type: "transfer.minted",
      createdAt: 1_000,
      data: null,
    });
    expect(missingData.ok).toBe(false);
    if (!missingData.ok) {
      expect(missingData.errors[0]?.path).toBe("data");
    }
  });

  it("matches the committed JSON Schema files in schemas/ and website/public/schemas/", () => {
    const generated = buildAllWebhookJsonSchemas();
    const versionDir = `v${WEBHOOK_EVENT_SCHEMA_VERSION}`;

    for (const [filename, schema] of Object.entries(generated)) {
      const expected = `${JSON.stringify(schema, null, 2)}\n`;
      const pkgPath = join(ROOT, "schemas", "webhooks", versionDir, filename);
      expect(existsSync(pkgPath), `missing ${pkgPath}`).toBe(true);
      expect(readFileSync(pkgPath, "utf8").replaceAll("\r\n", "\n")).toBe(
        expected,
      );

      const docsPath = join(
        ROOT,
        "website",
        "public",
        "schemas",
        "webhooks",
        versionDir,
        filename,
      );
      if (existsSync(join(ROOT, "website"))) {
        expect(existsSync(docsPath), `missing ${docsPath}`).toBe(true);
        expect(readFileSync(docsPath, "utf8").replaceAll("\r\n", "\n")).toBe(
          expected,
        );
      }
    }
  });
});
