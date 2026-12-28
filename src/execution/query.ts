import type { TransferPhase } from "../kernel/state.js";
import type { ChainId, Network } from "../types.js";
import type {
  TransferListQuery,
  TransferRecord,
  TransferStore,
} from "./contracts.js";
import { parseTransferListQuery } from "./record.js";

/** Default page size for `TransferStore.query()`. */
export const DEFAULT_TRANSFER_PAGE_LIMIT = 50;

/** Maximum page size enforced across all stores, API routes, and CLI queries. */
export const MAX_TRANSFER_PAGE_LIMIT = 200;

export type TransferSortOrder = "asc" | "desc";

export interface TransferQuery {
  phase?: TransferPhase | readonly TransferPhase[];
  from?: ChainId;
  to?: ChainId;
  network?: Network;
  recipient?: string;
  sourceAddress?: string;
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
  /** Inclusive lower bound on `createdAt` (epoch ms). */
  createdAfter?: number;
  /** Inclusive upper bound on `createdAt` (epoch ms). */
  createdBefore?: number;
}

export interface TransferPageOptions {
  /** Number of records per page (1..200). Defaults to 50. */
  limit?: number;
  /** Sort order by `(createdAt, idempotencyKey)`. Defaults to `"asc"`. */
  order?: TransferSortOrder;
  /** Opaque continuation cursor returned by a previous `TransferPage`. */
  cursor?: string;
}

export interface TransferPage {
  transfers: TransferRecord[];
  nextCursor?: string;
}

interface DecodedCursor {
  createdAt: number;
  idempotencyKey: string;
  order: TransferSortOrder;
}

const VALID_PHASES: ReadonlySet<string> = new Set<TransferPhase>([
  "awaiting_approval",
  "planned",
  "burning",
  "burned",
  "attesting",
  "attested",
  "minting",
  "minted",
  "pending",
  "recoverable",
  "failed",
]);

function encodeCursor(cursor: DecodedCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): DecodedCursor {
  let parsed: unknown;
  try {
    const json = Buffer.from(raw, "base64url").toString("utf8");
    parsed = JSON.parse(json);
  } catch {
    throw new RangeError("Invalid pagination cursor");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as DecodedCursor).createdAt !== "number" ||
    !Number.isFinite((parsed as DecodedCursor).createdAt) ||
    typeof (parsed as DecodedCursor).idempotencyKey !== "string" ||
    ((parsed as DecodedCursor).order !== "asc" &&
      (parsed as DecodedCursor).order !== "desc")
  ) {
    throw new RangeError("Invalid pagination cursor");
  }
  return parsed as DecodedCursor;
}

function normalizePhases(
  phase: TransferQuery["phase"],
): ReadonlySet<TransferPhase> | undefined {
  if (phase === undefined) {
    return undefined;
  }
  const list = Array.isArray(phase) ? phase : [phase];
  if (list.length === 0) {
    return undefined;
  }
  for (const item of list) {
    if (!VALID_PHASES.has(item)) {
      throw new RangeError(`Invalid transfer phase: ${String(item)}`);
    }
  }
  return new Set(list as readonly TransferPhase[]);
}

export function validateTransferQuery(
  filter: TransferQuery = {},
  page: TransferPageOptions = {},
): {
  limit: number;
  order: TransferSortOrder;
  cursor?: DecodedCursor;
  phases?: ReadonlySet<TransferPhase>;
} {
  if (
    filter.from !== undefined &&
    filter.from !== "arc" &&
    filter.from !== "stellar"
  ) {
    throw new RangeError(`Invalid from chain: ${String(filter.from)}`);
  }
  if (
    filter.to !== undefined &&
    filter.to !== "arc" &&
    filter.to !== "stellar"
  ) {
    throw new RangeError(`Invalid to chain: ${String(filter.to)}`);
  }
  if (
    filter.network !== undefined &&
    filter.network !== "mainnet" &&
    filter.network !== "testnet"
  ) {
    throw new RangeError(`Invalid network: ${String(filter.network)}`);
  }
  if (
    filter.createdAfter !== undefined &&
    !Number.isFinite(filter.createdAfter)
  ) {
    throw new RangeError("createdAfter must be a finite number");
  }
  if (
    filter.createdBefore !== undefined &&
    !Number.isFinite(filter.createdBefore)
  ) {
    throw new RangeError("createdBefore must be a finite number");
  }
  if (
    filter.createdAfter !== undefined &&
    filter.createdBefore !== undefined &&
    filter.createdAfter > filter.createdBefore
  ) {
    throw new RangeError("createdAfter must not be greater than createdBefore");
  }

  const phases = normalizePhases(filter.phase);

  const limit = page.limit ?? DEFAULT_TRANSFER_PAGE_LIMIT;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_TRANSFER_PAGE_LIMIT
  ) {
    throw new RangeError(
      `limit must be an integer between 1 and ${MAX_TRANSFER_PAGE_LIMIT}`,
    );
  }

  const order: TransferSortOrder = page.order ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new RangeError(`Invalid sort order: ${String(order)}`);
  }

  let cursor: DecodedCursor | undefined;
  if (page.cursor !== undefined) {
    cursor = decodeCursor(page.cursor);
    if (cursor.order !== order) {
      throw new RangeError(
        `Pagination cursor order (${cursor.order}) does not match requested order (${order})`,
      );
    }
  }

  return { limit, order, cursor, phases };
}

function matchesFilter(
  record: TransferRecord,
  filter: TransferQuery,
  phases: ReadonlySet<TransferPhase> | undefined,
): boolean {
  if (phases && !phases.has(record.phase)) {
    return false;
  }
  if (filter.from !== undefined && record.from !== filter.from) {
    return false;
  }
  if (filter.to !== undefined && record.to !== filter.to) {
    return false;
  }
  if (filter.network !== undefined && record.network !== filter.network) {
    return false;
  }
  if (
    filter.recipient !== undefined &&
    record.recipient.toLowerCase() !== filter.recipient.toLowerCase()
  ) {
    return false;
  }
  if (
    filter.sourceAddress !== undefined &&
    (record.sourceAddress === undefined ||
      record.sourceAddress.toLowerCase() !== filter.sourceAddress.toLowerCase())
  ) {
    return false;
  }
  if (
    filter.burnTxHash !== undefined &&
    (record.burnTxHash === undefined ||
      record.burnTxHash.toLowerCase() !== filter.burnTxHash.toLowerCase())
  ) {
    return false;
  }
  if (
    filter.attestationHash !== undefined &&
    (record.attestationHash === undefined ||
      record.attestationHash.toLowerCase() !==
        filter.attestationHash.toLowerCase())
  ) {
    return false;
  }
  if (
    filter.mintTxHash !== undefined &&
    (record.mintTxHash === undefined ||
      record.mintTxHash.toLowerCase() !== filter.mintTxHash.toLowerCase())
  ) {
    return false;
  }
  if (
    filter.createdAfter !== undefined &&
    record.createdAt < filter.createdAfter
  ) {
    return false;
  }
  if (
    filter.createdBefore !== undefined &&
    record.createdAt > filter.createdBefore
  ) {
    return false;
  }
  return true;
}

function compareRecords(
  a: TransferRecord,
  b: TransferRecord,
  order: TransferSortOrder,
): number {
  const diff =
    a.createdAt - b.createdAt ||
    a.idempotencyKey.localeCompare(b.idempotencyKey);
  return order === "asc" ? diff : -diff;
}

function afterCursor(record: TransferRecord, cursor: DecodedCursor): boolean {
  if (cursor.order === "asc") {
    return (
      record.createdAt > cursor.createdAt ||
      (record.createdAt === cursor.createdAt &&
        record.idempotencyKey.localeCompare(cursor.idempotencyKey) > 0)
    );
  }
  return (
    record.createdAt < cursor.createdAt ||
    (record.createdAt === cursor.createdAt &&
      record.idempotencyKey.localeCompare(cursor.idempotencyKey) < 0)
  );
}

/**
 * Filter, sort, and keyset-paginate an in-memory array of `TransferRecord`s.
 */
export function queryTransferRecords(
  records: readonly TransferRecord[],
  filter: TransferQuery = {},
  page: TransferPageOptions = {},
): TransferPage {
  const { limit, order, cursor, phases } = validateTransferQuery(filter, page);

  const matched = records
    .filter((record) => matchesFilter(record, filter, phases))
    .sort((a, b) => compareRecords(a, b, order));

  const windowed = cursor
    ? matched.filter((record) => afterCursor(record, cursor))
    : matched;

  const slice = windowed.slice(0, limit).map((r) => structuredClone(r));
  const hasMore = windowed.length > limit;
  const last = slice[slice.length - 1];

  return {
    transfers: slice,
    ...(hasMore && last
      ? {
          nextCursor: encodeCursor({
            createdAt: last.createdAt,
            idempotencyKey: last.idempotencyKey,
            order,
          }),
        }
      : {}),
  };
}

/**
 * Query a `TransferStore`, calling its native `query()` method when available
 * and falling back to `list()` + in-memory filtering for older stores.
 */
export async function queryTransferStore(
  store: TransferStore,
  filter: TransferQuery = {},
  page: TransferPageOptions = {},
): Promise<TransferPage> {
  if (typeof store.query === "function") {
    return await store.query(filter, page);
  }
  validateTransferQuery(filter, page);
  const all = await store.list();
  return queryTransferRecords(all, filter, page);
}

export function serializeTransferQueryParams(
  filter: TransferQuery = {},
  page: TransferPageOptions = {},
): URLSearchParams {
  validateTransferQuery(filter, page);
  const params = new URLSearchParams();
  if (filter.phase !== undefined) {
    const list = Array.isArray(filter.phase) ? filter.phase : [filter.phase];
    if (list.length > 0) {
      params.set("phase", list.join(","));
    }
  }
  if (filter.from !== undefined) params.set("from", filter.from);
  if (filter.to !== undefined) params.set("to", filter.to);
  if (filter.network !== undefined) params.set("network", filter.network);
  if (filter.recipient !== undefined) params.set("recipient", filter.recipient);
  if (filter.sourceAddress !== undefined) {
    params.set("sourceAddress", filter.sourceAddress);
  }
  if (filter.burnTxHash !== undefined) {
    params.set("burnTxHash", filter.burnTxHash);
  }
  if (filter.attestationHash !== undefined) {
    params.set("attestationHash", filter.attestationHash);
  }
  if (filter.mintTxHash !== undefined) {
    params.set("mintTxHash", filter.mintTxHash);
  }
  if (filter.createdAfter !== undefined) {
    params.set("createdAfter", String(filter.createdAfter));
  }
  if (filter.createdBefore !== undefined) {
    params.set("createdBefore", String(filter.createdBefore));
  }
  if (page.limit !== undefined) params.set("limit", String(page.limit));
  if (page.order !== undefined) params.set("order", page.order);
  if (page.cursor !== undefined) params.set("cursor", page.cursor);
  return params;
}

const KNOWN_QUERY_PARAMS = new Set([
  "phase",
  "from",
  "to",
  "network",
  "recipient",
  "sourceAddress",
  "burnTxHash",
  "attestationHash",
  "mintTxHash",
  "createdAfter",
  "createdBefore",
  "limit",
  "order",
  "cursor",
]);

function parseTimestampParam(raw: string, name: string): number {
  if (/^-?\d+$/.test(raw)) {
    const numeric = Number(raw);
    if (Number.isSafeInteger(numeric)) {
      return numeric;
    }
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  throw new RangeError(`${name} must be an epoch timestamp or ISO date string`);
}

export function parseTransferQueryParams(params: URLSearchParams): {
  hasQuery: boolean;
  filter: TransferQuery;
  page: TransferPageOptions;
} {
  const keys = Array.from(params.keys());
  if (keys.length === 0) {
    return { hasQuery: false, filter: {}, page: {} };
  }
  for (const key of keys) {
    if (!KNOWN_QUERY_PARAMS.has(key)) {
      throw new RangeError(`Unknown query parameter: ${key}`);
    }
  }

  const filter: TransferQuery = {};
  const page: TransferPageOptions = {};

  const phaseRaw = params.get("phase");
  if (phaseRaw !== null && phaseRaw !== "") {
    const list = phaseRaw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean) as TransferPhase[];
    if (list.length === 0) {
      throw new RangeError("phase must list at least one transfer phase");
    }
    filter.phase = list.length === 1 ? list[0] : list;
  }

  const from = params.get("from");
  if (from !== null) filter.from = from as ChainId;

  const to = params.get("to");
  if (to !== null) filter.to = to as ChainId;

  const network = params.get("network");
  if (network !== null) filter.network = network as Network;

  const recipient = params.get("recipient");
  if (recipient !== null) filter.recipient = recipient;

  const sourceAddress = params.get("sourceAddress");
  if (sourceAddress !== null) filter.sourceAddress = sourceAddress;

  const burnTxHash = params.get("burnTxHash");
  if (burnTxHash !== null) filter.burnTxHash = burnTxHash;

  const attestationHash = params.get("attestationHash");
  if (attestationHash !== null) filter.attestationHash = attestationHash;

  const mintTxHash = params.get("mintTxHash");
  if (mintTxHash !== null) filter.mintTxHash = mintTxHash;

  const createdAfter = params.get("createdAfter");
  if (createdAfter !== null) {
    filter.createdAfter = parseTimestampParam(createdAfter, "createdAfter");
  }

  const createdBefore = params.get("createdBefore");
  if (createdBefore !== null) {
    filter.createdBefore = parseTimestampParam(createdBefore, "createdBefore");
  }

  const limitRaw = params.get("limit");
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new RangeError("limit must be a positive integer");
    }
    page.limit = Number(limitRaw);
  }

  const order = params.get("order");
  if (order !== null) page.order = order as TransferSortOrder;

  const cursor = params.get("cursor");
  if (cursor !== null) page.cursor = cursor;

  validateTransferQuery(filter, page);
  return { hasQuery: true, filter, page };
}

/**
 * Splits request query parameters into indexed page options and list filters.
 * Metadata, tag, and q filters are answered by the list path only, so they
 * cannot be combined with paging or field filter parameters.
 */
export function parseTransferRequest(params: URLSearchParams): {
  hasQuery: boolean;
  filter: TransferQuery;
  page: TransferPageOptions;
  list: TransferListQuery;
} {
  const list = parseTransferListQuery(params);
  const pageParams = new URLSearchParams();
  for (const [name, value] of params) {
    if (name === "tag" || name === "q" || name.startsWith("metadata.")) {
      continue;
    }
    pageParams.append(name, value);
  }
  const page = parseTransferQueryParams(pageParams);
  if (page.hasQuery && Object.keys(list).length > 0) {
    throw new RangeError(
      "metadata, tag, and q filters cannot be combined with paging or field filter parameters",
    );
  }
  return { ...page, list };
}
