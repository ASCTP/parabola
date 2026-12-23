# Versioned Record Schemas and Store Migrations

Every persisted Parabola record carries an explicit integer `schemaVersion` field (`CURRENT_SCHEMA_VERSIONS` in `@asctp/parabola/execution`).

| Record Kind | Type | Current `schemaVersion` | Default Registry |
| --- | --- | --- | --- |
| `transfer` | `TransferRecord` | `2` | `transferSchemaRegistry` |
| `cursor` | `IndexerCursor` | `1` | `cursorSchemaRegistry` |
| `webhookEndpoint` | `WebhookEndpoint` | `1` | `webhookEndpointSchemaRegistry` |
| `webhookDelivery` | `WebhookDelivery` | `1` | `webhookDeliverySchemaRegistry` |

## Contract for Store Authors

Any durable `TransferStore`, `IndexerCursorStore`, `WebhookEndpointStore`, or `WebhookDeliveryStore` implementation MUST follow these four rules:

1. **Missing `schemaVersion` is version 1.** Historical records persisted by releases prior to `schemaVersion` support (`0.2.0` through `0.5.0`) omit `schemaVersion`. Calling `registry.upgrade(raw)` treats `undefined` as `schemaVersion = 1` and marks `migrated = true` so the store can stamp `schemaVersion: 1` lazily on read.
2. **Apply ordered upgrades on read, write back lazily.** Pass every raw deserialized object through `registry.upgrade(raw)`. When `result.migrated` is `true`, atomically persist `result.record` back to storage so subsequent reads do not repeat migration work.
3. **Fail closed on newer versions. Never rewrite.** If `raw.schemaVersion > registry.currentVersion`, `registry.upgrade(raw)` throws `UnsupportedSchemaVersionError`, naming the record kind, encountered version, max supported version, and required `@asctp/parabola` upgrade range. Stores MUST NOT modify or overwrite records written by a newer release.
4. **Stamp on write.** Call `registry.stamp(record)` before persisting in `create()` and `put()`, ensuring newly written records always carry `schemaVersion` and rejecting future-version payloads on HTTP ingress (`422` in `createStoreServer`).

## Registering Future Migrations

When bumping a record kind from version `N` to `N + 1`:

```ts
import { SchemaMigrationRegistry } from "@asctp/parabola/execution";

const registry = new SchemaMigrationRegistry({
  kind: "transfer",
  currentVersion: 2,
  migrations: [
    {
      fromVersion: 1,
      toVersion: 2,
      migrate: (record) => ({
        ...record,
        // transform v1 fields into v2 shape
      }),
    },
  ],
});
```

Steps are validated at registration time to increment contiguously by 1 (`fromVersion -> fromVersion + 1`).

## Offline Directory Migration (`parabola store migrate`)

Operators can eagerly migrate file-backed store directories before or after an upgrade:

```bash
parabola store migrate \
  --store-dir .parabola/transfers \
  --cursor-dir .parabola/cursors \
  --webhook-endpoints-dir .parabola/webhook-endpoints \
  --webhook-deliveries-dir .parabola/webhook-deliveries \
  --json
```

`migrateFileStoreDirectory()` validates every file in phase 1 before modifying disk. If any file has an unsupported future `schemaVersion`, the command exits non-zero and leaves all files untouched. Otherwise it copies each file requiring migration into a backup directory (`.migrations-backup/<timestamp>-<id>` or `--backup-dir`) and atomically rewrites the upgraded file. Running the command again is a no-op (`migratedFiles: 0`).
