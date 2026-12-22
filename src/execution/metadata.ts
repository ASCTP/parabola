import type { TransferMetadata } from "./contracts.js";
import { InvalidTransferMetadataError } from "./errors.js";

export type { TransferMetadata };

export const MAX_METADATA_ENTRIES = 32;
export const MAX_METADATA_KEY_LENGTH = 64;
export const MAX_METADATA_VALUE_LENGTH = 256;
export const MAX_TRANSFER_TAGS = 32;
export const MAX_TAG_LENGTH = 64;

const METADATA_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;
const TAG_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const PRINTABLE_VALUE_PATTERN = /^[\x20-\x7E]*$/;

const SECRET_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: "Stellar secret seed", pattern: /\bS[A-Z2-7]{55}\b/ },
  {
    label: "PEM private key block",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i,
  },
  {
    label: "secret or token assignment",
    pattern:
      /(?:^|[^A-Za-z0-9])(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|auth|credential)s?\s*[:=]\s*\S+/i,
  },
  {
    label: "API key token",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+\b/,
  },
  { label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    label: "JWT",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
];

function assertNoSecret(label: string, field: string, value: string): void {
  for (const { label: secretLabel, pattern } of SECRET_PATTERNS) {
    if (pattern.test(value)) {
      throw new InvalidTransferMetadataError(
        `${field} ${label} looks like a ${secretLabel}`,
      );
    }
  }
}

function validateMetadataEntry(key: string, value: unknown): string {
  if (key.length === 0 || key.length > MAX_METADATA_KEY_LENGTH) {
    throw new InvalidTransferMetadataError(
      `metadata key must be 1-${MAX_METADATA_KEY_LENGTH} characters`,
    );
  }
  if (!METADATA_KEY_PATTERN.test(key)) {
    throw new InvalidTransferMetadataError(
      "metadata key contains characters outside A-Za-z0-9._-",
    );
  }
  assertNoSecret("name", "metadata key", key);
  if (typeof value !== "string") {
    throw new InvalidTransferMetadataError(
      `metadata value for "${key}" must be a string`,
    );
  }
  if (value.length > MAX_METADATA_VALUE_LENGTH) {
    throw new InvalidTransferMetadataError(
      `metadata value for "${key}" must be at most ${MAX_METADATA_VALUE_LENGTH} characters`,
    );
  }
  if (!PRINTABLE_VALUE_PATTERN.test(value)) {
    throw new InvalidTransferMetadataError(
      `metadata value for "${key}" must contain only printable ASCII characters`,
    );
  }
  assertNoSecret("value", `metadata value for "${key}"`, value);
  return value;
}

export function validateTransferMetadata(
  metadata: unknown,
): TransferMetadata | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    throw new InvalidTransferMetadataError("metadata must be an object");
  }
  const entries = Object.entries(metadata as Record<string, unknown>);
  if (entries.length > MAX_METADATA_ENTRIES) {
    throw new InvalidTransferMetadataError(
      `metadata must have at most ${MAX_METADATA_ENTRIES} entries`,
    );
  }
  const normalized: TransferMetadata = {};
  for (const [key, value] of entries) {
    if (key === "__proto__") {
      throw new InvalidTransferMetadataError(
        "metadata key __proto__ is reserved",
      );
    }
    normalized[key] = validateMetadataEntry(key, value);
  }
  return normalized;
}

export function validateTransferTags(tags: unknown): string[] | undefined {
  if (tags === undefined) {
    return undefined;
  }
  if (!Array.isArray(tags)) {
    throw new InvalidTransferMetadataError("tags must be an array");
  }
  if (tags.length > MAX_TRANSFER_TAGS) {
    throw new InvalidTransferMetadataError(
      `tags must have at most ${MAX_TRANSFER_TAGS} entries`,
    );
  }
  const seen = new Set<string>();
  return tags.map((tag: unknown) => {
    if (typeof tag !== "string") {
      throw new InvalidTransferMetadataError("each tag must be a string");
    }
    if (tag.length === 0 || tag.length > MAX_TAG_LENGTH) {
      throw new InvalidTransferMetadataError(
        `tag must be 1-${MAX_TAG_LENGTH} characters`,
      );
    }
    if (!TAG_PATTERN.test(tag)) {
      throw new InvalidTransferMetadataError(
        "tag contains characters outside A-Za-z0-9._:/-",
      );
    }
    assertNoSecret("value", "tag", tag);
    if (seen.has(tag)) {
      throw new InvalidTransferMetadataError(`duplicate tag "${tag}"`);
    }
    seen.add(tag);
    return tag;
  });
}

export function validateTransferMetadataAndTags(
  metadata: unknown,
  tags: unknown,
): { metadata?: TransferMetadata; tags?: string[] } {
  return {
    metadata: validateTransferMetadata(metadata),
    tags: validateTransferTags(tags),
  };
}
