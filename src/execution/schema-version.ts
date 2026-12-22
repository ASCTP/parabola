import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

export const PACKAGE_NAME = "@asctp/parabola";
export const PACKAGE_VERSION = "0.5.0";

export const CURRENT_SCHEMA_VERSIONS = {
  transfer: 3,
  cursor: 1,
  webhookEndpoint: 1,
  webhookDelivery: 1,
} as const;

export type VersionedRecordKind = keyof typeof CURRENT_SCHEMA_VERSIONS;

export class UnsupportedSchemaVersionError extends Error {
  readonly kind: VersionedRecordKind;
  readonly foundVersion: number;
  readonly maxSupportedVersion: number;
  readonly packageVersion: string;
  readonly requiredPackageVersion: string;

  constructor(params: {
    kind: VersionedRecordKind;
    foundVersion: number;
    maxSupportedVersion: number;
    packageVersion?: string;
    requiredPackageVersion?: string;
  }) {
    const packageVersion = params.packageVersion ?? PACKAGE_VERSION;
    const requiredPackageVersion =
      params.requiredPackageVersion ?? `>${packageVersion}`;
    super(
      `Unsupported ${params.kind} schemaVersion ${params.foundVersion}: ${PACKAGE_NAME}@${packageVersion} supports up to schemaVersion ${params.maxSupportedVersion}; upgrade to ${PACKAGE_NAME} ${requiredPackageVersion}`,
    );
    this.name = "UnsupportedSchemaVersionError";
    this.kind = params.kind;
    this.foundVersion = params.foundVersion;
    this.maxSupportedVersion = params.maxSupportedVersion;
    this.packageVersion = packageVersion;
    this.requiredPackageVersion = requiredPackageVersion;
  }
}

export class InvalidSchemaVersionError extends Error {
  readonly kind: VersionedRecordKind;
  readonly value: unknown;

  constructor(kind: VersionedRecordKind, value: unknown) {
    super(
      `Invalid ${kind} schemaVersion ${JSON.stringify(value)}: expected a positive integer`,
    );
    this.name = "InvalidSchemaVersionError";
    this.kind = kind;
    this.value = value;
  }
}

export type SchemaMigrationFn = (
  record: Record<string, unknown>,
) => Record<string, unknown>;

export interface SchemaMigrationStep {
  fromVersion: number;
  toVersion: number;
  migrate: SchemaMigrationFn;
}

export interface SchemaUpgradeResult<T> {
  record: T;
  originalVersion: number;
  targetVersion: number;
  /** True when the record was missing `schemaVersion` or upgraded across versions. */
  migrated: boolean;
}

export interface SchemaMigrationRegistryOptions {
  kind: VersionedRecordKind;
  currentVersion: number;
  migrations?: readonly SchemaMigrationStep[];
  packageVersion?: string;
}

/**
 * Ordered migration registry for a versioned record kind.
 *
 * Missing `schemaVersion` fields on historical records are treated as version 1
 * and lazily stamped/upgraded to `currentVersion` when read. Records carrying a
 * `schemaVersion` greater than `currentVersion` are rejected with
 * `UnsupportedSchemaVersionError` and are never rewritten.
 */
export class SchemaMigrationRegistry<T extends { schemaVersion?: number }> {
  readonly kind: VersionedRecordKind;
  readonly currentVersion: number;
  readonly packageVersion: string;
  private readonly steps = new Map<number, SchemaMigrationStep>();

  constructor(options: SchemaMigrationRegistryOptions) {
    if (
      !Number.isInteger(options.currentVersion) ||
      options.currentVersion < 1
    ) {
      throw new RangeError("currentVersion must be a positive integer");
    }
    this.kind = options.kind;
    this.currentVersion = options.currentVersion;
    this.packageVersion = options.packageVersion ?? PACKAGE_VERSION;
    for (const step of options.migrations ?? []) {
      this.register(step);
    }
  }

  register(step: SchemaMigrationStep): void {
    if (
      !Number.isInteger(step.fromVersion) ||
      step.fromVersion < 1 ||
      step.toVersion !== step.fromVersion + 1
    ) {
      throw new RangeError(
        `Invalid migration step ${step.fromVersion} -> ${step.toVersion}: steps must increment by 1 starting from >= 1`,
      );
    }
    if (this.steps.has(step.fromVersion)) {
      throw new Error(
        `Duplicate migration registered for ${this.kind} version ${step.fromVersion}`,
      );
    }
    this.steps.set(step.fromVersion, step);
  }

  readVersion(raw: Record<string, unknown>): {
    version: number;
    wasMissing: boolean;
  } {
    const rawVersion = raw.schemaVersion;
    if (rawVersion === undefined) {
      return { version: 1, wasMissing: true };
    }
    if (
      typeof rawVersion !== "number" ||
      !Number.isInteger(rawVersion) ||
      rawVersion < 1
    ) {
      throw new InvalidSchemaVersionError(this.kind, rawVersion);
    }
    if (rawVersion > this.currentVersion) {
      throw new UnsupportedSchemaVersionError({
        kind: this.kind,
        foundVersion: rawVersion,
        maxSupportedVersion: this.currentVersion,
        packageVersion: this.packageVersion,
      });
    }
    return { version: rawVersion, wasMissing: false };
  }

  upgrade(raw: Record<string, unknown>): SchemaUpgradeResult<T> {
    const { version: originalVersion, wasMissing } = this.readVersion(raw);
    let current: Record<string, unknown> = { ...raw };
    let version = originalVersion;

    while (version < this.currentVersion) {
      const step = this.steps.get(version);
      if (!step) {
        throw new Error(
          `Missing schema migration step for ${this.kind} from version ${version} to ${version + 1}`,
        );
      }
      current = { ...step.migrate(current), schemaVersion: step.toVersion };
      version = step.toVersion;
    }

    current.schemaVersion = this.currentVersion;
    const migrated = wasMissing || originalVersion < this.currentVersion;
    return {
      record: current as T,
      originalVersion,
      targetVersion: this.currentVersion,
      migrated,
    };
  }

  stamp(record: T): T {
    const upgraded = this.upgrade(record as unknown as Record<string, unknown>);
    return upgraded.record;
  }
}

export const transferSchemaRegistry = new SchemaMigrationRegistry<{
  schemaVersion?: number;
}>({
  kind: "transfer",
  currentVersion: CURRENT_SCHEMA_VERSIONS.transfer,
  // Each version only added optional fields, so older records upgrade unchanged:
  // version 2 added metadata and tags, and version 3 added costs.
  migrations: [
    { fromVersion: 1, toVersion: 2, migrate: (record) => record },
    { fromVersion: 2, toVersion: 3, migrate: (record) => record },
  ],
});

export const cursorSchemaRegistry = new SchemaMigrationRegistry<{
  schemaVersion?: number;
}>({
  kind: "cursor",
  currentVersion: CURRENT_SCHEMA_VERSIONS.cursor,
});

export const webhookEndpointSchemaRegistry = new SchemaMigrationRegistry<{
  schemaVersion?: number;
}>({
  kind: "webhookEndpoint",
  currentVersion: CURRENT_SCHEMA_VERSIONS.webhookEndpoint,
});

export const webhookDeliverySchemaRegistry = new SchemaMigrationRegistry<{
  schemaVersion?: number;
}>({
  kind: "webhookDelivery",
  currentVersion: CURRENT_SCHEMA_VERSIONS.webhookDelivery,
});

export function defaultRegistryForKind(
  kind: VersionedRecordKind,
): SchemaMigrationRegistry<{ schemaVersion?: number }> {
  switch (kind) {
    case "transfer":
      return transferSchemaRegistry;
    case "cursor":
      return cursorSchemaRegistry;
    case "webhookEndpoint":
      return webhookEndpointSchemaRegistry;
    case "webhookDelivery":
      return webhookDeliverySchemaRegistry;
  }
}

export interface MigrateDirectoryOptions {
  directory: string;
  kind: VersionedRecordKind;
  backupDir?: string;
  registry?: SchemaMigrationRegistry<{ schemaVersion?: number }>;
}

export interface MigrateDirectoryResult {
  directory: string;
  kind: VersionedRecordKind;
  totalFiles: number;
  migratedFiles: number;
  alreadyCurrentFiles: number;
  backupDir?: string;
}

function isNotFound(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}

async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(value, null, 2), "utf8");
    await rename(temporaryPath, path);
  } catch (err) {
    await unlink(temporaryPath).catch(() => undefined);
    throw err;
  }
}

/**
 * Upgrade every JSON record in a file store directory in place, creating a
 * backup copy before modifying any file. Rejects newer unsupported versions
 * before writing anything so future records are never rewritten.
 */
export async function migrateFileStoreDirectory(
  options: MigrateDirectoryOptions,
): Promise<MigrateDirectoryResult> {
  const registry = options.registry ?? defaultRegistryForKind(options.kind);
  let names: string[];
  try {
    names = await readdir(options.directory);
  } catch (err) {
    if (isNotFound(err)) {
      return {
        directory: options.directory,
        kind: options.kind,
        totalFiles: 0,
        migratedFiles: 0,
        alreadyCurrentFiles: 0,
      };
    }
    throw err;
  }

  const suffix = options.kind === "cursor" ? ".cursor.json" : ".json";
  const recordFiles = names
    .filter((name) => name.endsWith(suffix))
    .sort((a, b) => a.localeCompare(b));

  const planned: Array<{
    name: string;
    path: string;
    upgraded: SchemaUpgradeResult<{ schemaVersion?: number }>;
  }> = [];

  // Phase 1: Validate and compute upgrades for every record before writing anything.
  for (const name of recordFiles) {
    const filePath = join(options.directory, name);
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Record<
      string,
      unknown
    >;
    const upgraded = registry.upgrade(raw);
    planned.push({ name, path: filePath, upgraded });
  }

  const toMigrate = planned.filter((entry) => entry.upgraded.migrated);
  if (toMigrate.length === 0) {
    return {
      directory: options.directory,
      kind: options.kind,
      totalFiles: planned.length,
      migratedFiles: 0,
      alreadyCurrentFiles: planned.length,
    };
  }

  // Phase 2: Copy original files into backup directory, then rewrite atomically.
  const backupDir =
    options.backupDir ??
    join(
      options.directory,
      ".migrations-backup",
      `${Date.now()}-${randomUUID().slice(0, 8)}`,
    );
  await mkdir(backupDir, { recursive: true });

  for (const entry of toMigrate) {
    await copyFile(entry.path, join(backupDir, entry.name));
    await writeAtomicJson(entry.path, entry.upgraded.record);
  }

  return {
    directory: options.directory,
    kind: options.kind,
    totalFiles: planned.length,
    migratedFiles: toMigrate.length,
    alreadyCurrentFiles: planned.length - toMigrate.length,
    backupDir,
  };
}
