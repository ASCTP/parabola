import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../../src/execution/contracts.js";
import { TRANSFER_RECORD_SCHEMA_VERSION } from "../../src/execution/contracts.js";
import { InvalidTransferMetadataError } from "../../src/execution/errors.js";
import { executeTransfer } from "../../src/execution/executor.js";
import { FileTransferStore } from "../../src/execution/file-store.js";
import {
  MAX_METADATA_ENTRIES,
  MAX_METADATA_KEY_LENGTH,
  MAX_METADATA_VALUE_LENGTH,
  MAX_TAG_LENGTH,
  MAX_TRANSFER_TAGS,
  validateTransferMetadata,
  validateTransferMetadataAndTags,
  validateTransferTags,
} from "../../src/execution/metadata.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import {
  matchesTransferQuery,
  migrateTransferRecord,
} from "../../src/execution/record.js";
import type { SettlementKernel } from "../../src/kernel/contracts.js";
import type { TransferParams, TransferResult } from "../../src/types.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function validParams(overrides: Record<string, unknown> = {}): TransferParams {
  return {
    from: "arc",
    to: "stellar",
    amount: "10",
    recipient: RECIPIENT,
    speed: "standard",
    signer: {
      walletClient: {
        account: { address: "0x1111111111111111111111111111111111111111" },
      },
    },
    ...overrides,
  } as unknown as TransferParams;
}

function result(): TransferResult {
  return {
    status: "success",
    transferMode: "standard",
    burnTxHash: "burn-1",
    attestationHash: "0xattestation",
    mintTxHash: "mint-1",
    fee: "0.01",
    durationMs: 1200,
  };
}

function noopKernel(): SettlementKernel {
  return {
    transfer: async () => result(),
    completeMint: async () => {
      throw new Error("unused");
    },
    resolveBurn: async () => {
      throw new Error("unused");
    },
  };
}

const SECRET_VALUES = [
  `S${"A".repeat(55)}`,
  "-----BEGIN PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----",
  "secret: hunter2",
  "token=abc123",
  "password=letmein",
  "api_key: abc",
  "api-key=abc",
  "private_key=abc",
  "access_key: abc",
  "credential=abc",
  "sk_live_abc123",
  "rk_test_abc123",
  `ghp_${"a".repeat(36)}`,
  "xoxb-1234567890-abcdef",
  `AKIA${"A".repeat(16)}`,
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
];

describe("transfer metadata validation", () => {
  it("accepts undefined metadata and tags", () => {
    expect(validateTransferMetadataAndTags(undefined, undefined)).toEqual({
      metadata: undefined,
      tags: undefined,
    });
  });

  it("accepts values at the count and length limits", () => {
    const metadata: Record<string, string> = {};
    for (let index = 0; index < MAX_METADATA_ENTRIES - 1; index += 1) {
      metadata[`key_${index}`] = "v".repeat(MAX_METADATA_VALUE_LENGTH);
    }
    metadata["a".repeat(MAX_METADATA_KEY_LENGTH)] = "";
    const tags = Array.from(
      { length: MAX_TRANSFER_TAGS - 1 },
      (_, index) => `tag_${index}`,
    );
    tags.push("t".repeat(MAX_TAG_LENGTH));

    expect(validateTransferMetadata(metadata)).toEqual(metadata);
    expect(validateTransferTags(tags)).toEqual(tags);
  });

  it("rejects non-object metadata and non-array tags", () => {
    for (const value of [null, [], "x", 1, true]) {
      expect(() => validateTransferMetadata(value)).toThrow(
        InvalidTransferMetadataError,
      );
    }
    for (const value of [null, {}, "x", 1, true]) {
      expect(() => validateTransferTags(value)).toThrow(
        InvalidTransferMetadataError,
      );
    }
  });

  it("rejects metadata over the entry count limit", () => {
    const metadata: Record<string, string> = {};
    for (let index = 0; index <= MAX_METADATA_ENTRIES; index += 1) {
      metadata[`k${index}`] = "v";
    }
    expect(() => validateTransferMetadata(metadata)).toThrow(
      new RegExp(`at most ${MAX_METADATA_ENTRIES} entries`),
    );
  });

  it("rejects metadata keys over the length limit and empty keys", () => {
    expect(() =>
      validateTransferMetadata({
        ["a".repeat(MAX_METADATA_KEY_LENGTH + 1)]: "v",
      }),
    ).toThrow(/metadata key must be/);
    expect(() => validateTransferMetadata({ "": "v" })).toThrow(
      /metadata key must be/,
    );
  });

  it("rejects metadata keys with disallowed characters", () => {
    for (const key of ["a b", "a/b", "a:b", "a@b", "héllo"]) {
      expect(() => validateTransferMetadata({ [key]: "v" })).toThrow(
        /characters outside/,
      );
    }
  });

  it("rejects non-string metadata values", () => {
    for (const value of [1, true, null, {}, ["x"]]) {
      expect(() => validateTransferMetadata({ key: value })).toThrow(
        /must be a string/,
      );
    }
  });

  it("rejects metadata values over the length limit", () => {
    expect(() =>
      validateTransferMetadata({
        key: "v".repeat(MAX_METADATA_VALUE_LENGTH + 1),
      }),
    ).toThrow(/at most/);
  });

  it("rejects non-printable metadata values", () => {
    for (const value of ["line\nbreak", "tab\tvalue", "café"]) {
      expect(() => validateTransferMetadata({ key: value })).toThrow(
        /printable ASCII/,
      );
    }
  });

  it("rejects tags over the count limit", () => {
    const tags = Array.from(
      { length: MAX_TRANSFER_TAGS + 1 },
      (_, index) => `tag${index}`,
    );
    expect(() => validateTransferTags(tags)).toThrow(
      new RegExp(`at most ${MAX_TRANSFER_TAGS} entries`),
    );
  });

  it("rejects tags that are empty, too long, non-string, or duplicated", () => {
    expect(() => validateTransferTags([""])).toThrow(/tag must be/);
    expect(() =>
      validateTransferTags(["t".repeat(MAX_TAG_LENGTH + 1)]),
    ).toThrow(/tag must be/);
    expect(() => validateTransferTags([42])).toThrow(/must be a string/);
    expect(() => validateTransferTags(["a", "a"])).toThrow(/duplicate tag/);
  });

  it("rejects tags with disallowed characters", () => {
    for (const tag of ["a b", "a,b", "a@b", "héllo"]) {
      expect(() => validateTransferTags([tag])).toThrow(/characters outside/);
    }
  });

  it.each(SECRET_VALUES)("rejects secret-like metadata value %s", (secret) => {
    expect(() => validateTransferMetadata({ key: secret })).toThrow(
      InvalidTransferMetadataError,
    );
    expect(() => validateTransferMetadata({ key: "ok", note: secret })).toThrow(
      InvalidTransferMetadataError,
    );
  });

  it.each(
    SECRET_VALUES.filter(
      (secret) =>
        secret.length <= MAX_TAG_LENGTH && /^[A-Za-z0-9._:/-]+$/.test(secret),
    ),
  )("rejects secret-like tag %s", (secret) => {
    expect(() => validateTransferTags([secret])).toThrow(
      InvalidTransferMetadataError,
    );
  });

  it("does not reject benign metadata that merely mentions a word", () => {
    expect(
      validateTransferMetadata({
        order_id: "order-123",
        customer: "acme",
        note: "monthly payroll run",
      }),
    ).toEqual({
      order_id: "order-123",
      customer: "acme",
      note: "monthly payroll run",
    });
  });
});

describe("durable runtime metadata and tags", () => {
  it("persists validated metadata and tags on the transfer record", async () => {
    const store = new MemoryTransferStore();
    const outcome = await executeTransfer(
      noopKernel(),
      store,
      validParams({
        metadata: { order_id: "order-123", customer: "acme" },
        tags: ["payroll", "eu-west"],
      }),
      { idempotencyKey: "order-1" },
    );

    expect(outcome.record).toMatchObject({
      schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
      metadata: { order_id: "order-123", customer: "acme" },
      tags: ["payroll", "eu-west"],
    });
    expect(await store.get("order-1")).toMatchObject({
      metadata: { order_id: "order-123", customer: "acme" },
      tags: ["payroll", "eu-west"],
    });
  });

  it("rejects invalid metadata before touching the store or kernel", async () => {
    const wrapped = new MemoryTransferStore();
    let storeTouched = false;
    let kernelTouched = false;
    const originalGet = wrapped.get.bind(wrapped);
    wrapped.get = async (key: string) => {
      storeTouched = true;
      return originalGet(key);
    };
    const kernel: SettlementKernel = {
      transfer: async () => {
        kernelTouched = true;
        return result();
      },
      completeMint: async () => {
        throw new Error("unused");
      },
      resolveBurn: async () => {
        throw new Error("unused");
      },
    };

    await expect(
      executeTransfer(
        kernel,
        wrapped,
        validParams({ metadata: { note: `S${"A".repeat(55)}` } }),
        { idempotencyKey: "order-1" },
      ),
    ).rejects.toBeInstanceOf(InvalidTransferMetadataError);
    expect(storeTouched).toBe(false);
    expect(kernelTouched).toBe(false);
  });

  it("migrates legacy plain JSON records to the current schema", () => {
    const legacy = record({
      schemaVersion: undefined,
      metadata: { order_id: "order-123" },
      tags: ["payroll"],
    });
    delete legacy.schemaVersion;

    const migrated = migrateTransferRecord(legacy);

    expect(migrated).toEqual({
      ...legacy,
      schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
      metadata: { order_id: "order-123" },
      tags: ["payroll"],
    });
    expect(migrateTransferRecord(migrated)).toBe(migrated);
  });

  it("upgrades legacy files when the file store reads them", async () => {
    const directory = await mkdtemp(join(tmpdir(), "parabola-metadata-"));
    try {
      const legacy = record({ metadata: { order_id: "order-123" } });
      delete legacy.schemaVersion;
      await writeFile(
        join(directory, `${encodeURIComponent("order-1")}.json`),
        JSON.stringify(legacy),
        "utf8",
      );

      const stored = await new FileTransferStore(directory).get("order-1");

      expect(stored).toMatchObject({
        schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
        metadata: { order_id: "order-123" },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("transfer query filters", () => {
  const records = [
    record({
      idempotencyKey: "order-1",
      metadata: { order_id: "order-123", customer: "acme" },
      tags: ["payroll", "eu-west"],
    }),
    record({
      idempotencyKey: "order-2",
      metadata: { order_id: "order-456", customer: "globex" },
      tags: ["payroll"],
    }),
    record({ idempotencyKey: "order-3" }),
  ];

  it("matches metadata, tags, and search together", () => {
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { metadata: { customer: "acme" } }),
      ),
    ).toEqual([records[0]]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { tags: ["payroll"] }),
      ),
    ).toEqual([records[0], records[1]]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { tags: ["payroll", "eu-west"] }),
      ),
    ).toEqual([records[0]]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, {
          metadata: { customer: "acme" },
          tags: ["payroll"],
        }),
      ),
    ).toEqual([records[0]]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { metadata: { customer: "nobody" } }),
      ),
    ).toEqual([]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { search: "GLOBEX" }),
      ),
    ).toEqual([records[1]]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { search: "order-123" }),
      ),
    ).toEqual([records[0]]);
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { search: "eu-west" }),
      ),
    ).toEqual([records[0]]);
    const firstRecord = records[0] as TransferRecord;
    const thirdRecord = records[2] as TransferRecord;
    expect(matchesTransferQuery(thirdRecord, { search: "order-3" })).toBe(true);
    expect(matchesTransferQuery(thirdRecord, { search: "order-1" })).toBe(
      false,
    );

    expect(() =>
      matchesTransferQuery(firstRecord, {
        metadata: { order_id: "secret=abc" },
      }),
    ).toThrow(InvalidTransferMetadataError);
    expect(() =>
      matchesTransferQuery(firstRecord, { tags: ["bad tag"] }),
    ).toThrow(InvalidTransferMetadataError);
    expect(() =>
      matchesTransferQuery(firstRecord, { search: "x".repeat(257) }),
    ).toThrow(RangeError);
  });

  it("ignores an empty search and tags list", () => {
    expect(
      records.filter((item) =>
        matchesTransferQuery(item, { search: "   ", tags: [], metadata: {} }),
      ),
    ).toEqual(records);
  });
});
