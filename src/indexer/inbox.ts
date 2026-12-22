import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import {
  ARC_DOMAIN,
  STELLAR_DOMAIN,
  arcConfig,
  stellarConfig,
} from "../constants.js";
import type { TransferRecord, TransferStore } from "../execution/contracts.js";
import { TransferNotFoundError } from "../execution/errors.js";
import {
  reconcileTransfer,
  type ReconcileTransferOutcome,
} from "../execution/reconciler.js";
import type { ChainId, Network } from "../types.js";
import { toRawAmount } from "../utils/amount.js";
import {
  encodeStellarForwardHook,
  evmAddressToBytes32,
  stellarAddressToBytes32,
} from "../utils/encoding.js";
import { decodeCctpBurnBody } from "../utils/message.js";
import type { InboxWebhookEvent } from "../webhooks/contracts.js";
import { inboxWebhookEvent } from "../webhooks/inbox-event.js";
import {
  InboxEventMismatchError,
  InboxEventNotFoundError,
  InvalidInboxEventError,
} from "./errors.js";

export type InboxEventKind = "burn" | "mint";
export type InboxEventReason = "unmatched" | "ambiguous";

export interface DecodedArcBurnEvent {
  chain: "arc";
  kind: "burn";
  burnToken: Hex;
  amount: bigint;
  depositor: Hex;
  mintRecipient: Hex;
  destinationDomain: number;
  destinationTokenMessenger: Hex;
  destinationCaller: Hex;
  maxFee: bigint;
  minFinalityThreshold: number;
  hookData: Hex;
}

export interface DecodedArcMintEvent {
  chain: "arc";
  kind: "mint";
  caller: Hex;
  sourceDomain: number;
  nonce: Hex;
  sender: Hex;
  finalityThresholdExecuted: number;
  messageBody: Hex;
}

export interface DecodedStellarBurnEvent {
  chain: "stellar";
  kind: "burn";
  burnToken: string;
  amount: bigint;
  depositor: string;
  mintRecipient: Hex;
  destinationDomain: number;
  hookData: Hex;
}

export interface DecodedStellarMintEvent {
  chain: "stellar";
  kind: "mint";
  forwardRecipient: string;
  token: string;
  amount: bigint;
}

export type DecodedInboxEvent =
  | DecodedArcBurnEvent
  | DecodedArcMintEvent
  | DecodedStellarBurnEvent
  | DecodedStellarMintEvent;

export interface SerializedDecodedArcBurnEvent {
  chain: "arc";
  kind: "burn";
  burnToken: Hex;
  amount: string;
  depositor: Hex;
  mintRecipient: Hex;
  destinationDomain: number;
  destinationTokenMessenger: Hex;
  destinationCaller: Hex;
  maxFee: string;
  minFinalityThreshold: number;
  hookData: Hex;
}

export type SerializedDecodedArcMintEvent = DecodedArcMintEvent;

export interface SerializedDecodedStellarBurnEvent {
  chain: "stellar";
  kind: "burn";
  burnToken: string;
  amount: string;
  depositor: string;
  mintRecipient: Hex;
  destinationDomain: number;
  hookData: Hex;
}

export interface SerializedDecodedStellarMintEvent {
  chain: "stellar";
  kind: "mint";
  forwardRecipient: string;
  token: string;
  amount: string;
}

export type SerializedDecodedInboxEvent =
  | SerializedDecodedArcBurnEvent
  | SerializedDecodedArcMintEvent
  | SerializedDecodedStellarBurnEvent
  | SerializedDecodedStellarMintEvent;

export interface InboxEvent {
  id: string;
  chain: ChainId;
  kind: InboxEventKind;
  network: Network;
  position: bigint;
  transactionHash: string;
  reason: InboxEventReason;
  event: DecodedInboxEvent;
  createdAt: number;
  updatedAt: number;
}

export interface SerializedInboxEvent {
  id: string;
  chain: ChainId;
  kind: InboxEventKind;
  network: Network;
  position: string;
  transactionHash: string;
  reason: InboxEventReason;
  event: SerializedDecodedInboxEvent;
  createdAt: number;
  updatedAt: number;
}

export interface EventInboxStore {
  get(id: string): Promise<InboxEvent | undefined>;
  list(): Promise<InboxEvent[]>;
  put(entry: InboxEvent): Promise<boolean>;
  delete(id: string): Promise<void>;
  deleteByTx(chain: ChainId, transactionHash: string): Promise<void>;
}

export interface AttachInboxEventOptions {
  store: TransferStore;
  inboxStore: EventInboxStore;
  eventId: string;
  idempotencyKey: string;
  owner?: string;
  leaseMs?: number;
}

export interface AttachInboxEventResult {
  event: InboxEvent;
  outcome: ReconcileTransferOutcome;
}

export function inboxEventId(chain: ChainId, transactionHash: string): string {
  const normalized = transactionHash.trim().toLowerCase();
  if (normalized === "") {
    throw new InvalidInboxEventError("transactionHash must be non-empty");
  }
  return `${chain}:${normalized}`;
}

function sameHex(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidInboxEventError(`${field} must be a non-empty string`);
  }
  return value;
}

function requireHex(value: unknown, field: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/.test(value)) {
    throw new InvalidInboxEventError(`${field} must be a hex string`);
  }
  return value as Hex;
}

function requireNonNegativeBigInt(value: unknown, field: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new InvalidInboxEventError(`${field} must not be negative`);
    }
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  throw new InvalidInboxEventError(`${field} must be a non-negative integer`);
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new InvalidInboxEventError(`${field} must be a non-negative integer`);
  }
  return value;
}

function requireFiniteTimestamp(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new InvalidInboxEventError(
      `${field} must be a non-negative finite number`,
    );
  }
  return value;
}

function cloneDecodedEvent(event: DecodedInboxEvent): DecodedInboxEvent {
  return { ...event };
}

function cloneEntry(entry: InboxEvent): InboxEvent {
  return {
    ...entry,
    event: cloneDecodedEvent(entry.event),
  };
}

function validateEntry(entry: InboxEvent): void {
  if (entry.chain !== "arc" && entry.chain !== "stellar") {
    throw new InvalidInboxEventError("chain must be arc or stellar");
  }
  if (entry.kind !== "burn" && entry.kind !== "mint") {
    throw new InvalidInboxEventError("kind must be burn or mint");
  }
  if (entry.network !== "mainnet" && entry.network !== "testnet") {
    throw new InvalidInboxEventError("network must be mainnet or testnet");
  }
  if (entry.reason !== "unmatched" && entry.reason !== "ambiguous") {
    throw new InvalidInboxEventError("reason must be unmatched or ambiguous");
  }
  const txHash = requireNonEmptyString(
    entry.transactionHash,
    "transactionHash",
  );
  const expectedId = inboxEventId(entry.chain, txHash);
  if (entry.id !== expectedId) {
    throw new InvalidInboxEventError(
      `id must match ${expectedId}, received ${entry.id}`,
    );
  }
  requireNonNegativeBigInt(entry.position, "position");
  requireFiniteTimestamp(entry.createdAt, "createdAt");
  requireFiniteTimestamp(entry.updatedAt, "updatedAt");
  if (entry.event.chain !== entry.chain || entry.event.kind !== entry.kind) {
    throw new InvalidInboxEventError(
      "event chain and kind must match the inbox entry",
    );
  }
  deserializeDecodedEvent(entry.event);
}

export function serializeInboxEvent(entry: InboxEvent): SerializedInboxEvent {
  validateEntry(entry);
  let serializedEvent: SerializedDecodedInboxEvent;
  if (entry.event.chain === "arc" && entry.event.kind === "burn") {
    serializedEvent = {
      ...entry.event,
      amount: entry.event.amount.toString(),
      maxFee: entry.event.maxFee.toString(),
    };
  } else if (entry.event.chain === "arc" && entry.event.kind === "mint") {
    serializedEvent = { ...entry.event };
  } else if (entry.event.chain === "stellar" && entry.event.kind === "burn") {
    serializedEvent = {
      ...entry.event,
      amount: entry.event.amount.toString(),
    };
  } else {
    serializedEvent = {
      ...entry.event,
      amount: entry.event.amount.toString(),
    };
  }

  return {
    id: entry.id,
    chain: entry.chain,
    kind: entry.kind,
    network: entry.network,
    position: entry.position.toString(),
    transactionHash: entry.transactionHash,
    reason: entry.reason,
    event: serializedEvent,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function deserializeDecodedEvent(raw: unknown): DecodedInboxEvent {
  if (!isRecord(raw)) {
    throw new InvalidInboxEventError("event must be an object");
  }
  const chain = raw.chain;
  const kind = raw.kind;

  if (chain === "arc" && kind === "burn") {
    return {
      chain: "arc",
      kind: "burn",
      burnToken: requireHex(raw.burnToken, "event.burnToken"),
      amount: requireNonNegativeBigInt(raw.amount, "event.amount"),
      depositor: requireHex(raw.depositor, "event.depositor"),
      mintRecipient: requireHex(raw.mintRecipient, "event.mintRecipient"),
      destinationDomain: requireNonNegativeInteger(
        raw.destinationDomain,
        "event.destinationDomain",
      ),
      destinationTokenMessenger: requireHex(
        raw.destinationTokenMessenger,
        "event.destinationTokenMessenger",
      ),
      destinationCaller: requireHex(
        raw.destinationCaller,
        "event.destinationCaller",
      ),
      maxFee: requireNonNegativeBigInt(raw.maxFee, "event.maxFee"),
      minFinalityThreshold: requireNonNegativeInteger(
        raw.minFinalityThreshold,
        "event.minFinalityThreshold",
      ),
      hookData: requireHex(raw.hookData, "event.hookData"),
    };
  }

  if (chain === "arc" && kind === "mint") {
    return {
      chain: "arc",
      kind: "mint",
      caller: requireHex(raw.caller, "event.caller"),
      sourceDomain: requireNonNegativeInteger(
        raw.sourceDomain,
        "event.sourceDomain",
      ),
      nonce: requireHex(raw.nonce, "event.nonce"),
      sender: requireHex(raw.sender, "event.sender"),
      finalityThresholdExecuted: requireNonNegativeInteger(
        raw.finalityThresholdExecuted,
        "event.finalityThresholdExecuted",
      ),
      messageBody: requireHex(raw.messageBody, "event.messageBody"),
    };
  }

  if (chain === "stellar" && kind === "burn") {
    return {
      chain: "stellar",
      kind: "burn",
      burnToken: requireNonEmptyString(raw.burnToken, "event.burnToken"),
      amount: requireNonNegativeBigInt(raw.amount, "event.amount"),
      depositor: requireNonEmptyString(raw.depositor, "event.depositor"),
      mintRecipient: requireHex(raw.mintRecipient, "event.mintRecipient"),
      destinationDomain: requireNonNegativeInteger(
        raw.destinationDomain,
        "event.destinationDomain",
      ),
      hookData: requireHex(raw.hookData, "event.hookData"),
    };
  }

  if (chain === "stellar" && kind === "mint") {
    return {
      chain: "stellar",
      kind: "mint",
      forwardRecipient: requireNonEmptyString(
        raw.forwardRecipient,
        "event.forwardRecipient",
      ),
      token: requireNonEmptyString(raw.token, "event.token"),
      amount: requireNonNegativeBigInt(raw.amount, "event.amount"),
    };
  }

  throw new InvalidInboxEventError(
    "event must have a valid chain (arc|stellar) and kind (burn|mint)",
  );
}

export function deserializeInboxEvent(raw: unknown): InboxEvent {
  if (!isRecord(raw)) {
    throw new InvalidInboxEventError("entry must be an object");
  }
  const chain = raw.chain;
  if (chain !== "arc" && chain !== "stellar") {
    throw new InvalidInboxEventError("chain must be arc or stellar");
  }
  const kind = raw.kind;
  if (kind !== "burn" && kind !== "mint") {
    throw new InvalidInboxEventError("kind must be burn or mint");
  }
  const network = raw.network;
  if (network !== "mainnet" && network !== "testnet") {
    throw new InvalidInboxEventError("network must be mainnet or testnet");
  }
  const reason = raw.reason;
  if (reason !== "unmatched" && reason !== "ambiguous") {
    throw new InvalidInboxEventError("reason must be unmatched or ambiguous");
  }

  const transactionHash = requireNonEmptyString(
    raw.transactionHash,
    "transactionHash",
  );
  const id = requireNonEmptyString(raw.id, "id");
  const decoded = deserializeDecodedEvent(raw.event);

  const entry: InboxEvent = {
    id,
    chain,
    kind,
    network,
    position: requireNonNegativeBigInt(raw.position, "position"),
    transactionHash,
    reason,
    event: decoded,
    createdAt: requireFiniteTimestamp(raw.createdAt, "createdAt"),
    updatedAt: requireFiniteTimestamp(raw.updatedAt, "updatedAt"),
  };
  validateEntry(entry);
  return entry;
}

function compareEntries(left: InboxEvent, right: InboxEvent): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt - right.createdAt;
  }
  return left.id.localeCompare(right.id);
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function isNotFound(err: unknown): boolean {
  return isNodeError(err) && err.code === "ENOENT";
}

export class MemoryEventInboxStore implements EventInboxStore {
  private readonly entries = new Map<string, InboxEvent>();

  async get(id: string): Promise<InboxEvent | undefined> {
    const entry = this.entries.get(id);
    return entry ? cloneEntry(entry) : undefined;
  }

  async list(): Promise<InboxEvent[]> {
    return [...this.entries.values()].sort(compareEntries).map(cloneEntry);
  }

  async put(entry: InboxEvent): Promise<boolean> {
    validateEntry(entry);
    const existing = this.entries.get(entry.id);
    if (existing) {
      this.entries.set(entry.id, {
        ...cloneEntry(entry),
        createdAt: existing.createdAt,
      });
      return false;
    }
    this.entries.set(entry.id, cloneEntry(entry));
    return true;
  }

  async delete(id: string): Promise<void> {
    this.entries.delete(id);
  }

  async deleteByTx(chain: ChainId, transactionHash: string): Promise<void> {
    this.entries.delete(inboxEventId(chain, transactionHash));
  }
}

export class FileEventInboxStore implements EventInboxStore {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  private pathFor(id: string): string {
    return join(this.directory, `${encodeURIComponent(id)}.inbox.json`);
  }

  async get(id: string): Promise<InboxEvent | undefined> {
    try {
      const raw = await readFile(this.pathFor(id), "utf8");
      return deserializeInboxEvent(JSON.parse(raw));
    } catch (err) {
      if (isNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  async list(): Promise<InboxEvent[]> {
    let files: string[];
    try {
      files = await readdir(this.directory);
    } catch (err) {
      if (isNotFound(err)) {
        return [];
      }
      throw err;
    }

    const entries: InboxEvent[] = [];
    for (const file of files) {
      if (!file.endsWith(".inbox.json")) {
        continue;
      }
      try {
        const raw = await readFile(join(this.directory, file), "utf8");
        entries.push(deserializeInboxEvent(JSON.parse(raw)));
      } catch (err) {
        if (!isNotFound(err)) {
          throw err;
        }
      }
    }
    return entries.sort(compareEntries);
  }

  async put(entry: InboxEvent): Promise<boolean> {
    validateEntry(entry);
    await mkdir(this.directory, { recursive: true });
    const existing = await this.get(entry.id);
    const next: InboxEvent = existing
      ? { ...cloneEntry(entry), createdAt: existing.createdAt }
      : cloneEntry(entry);
    const path = this.pathFor(next.id);
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        temporaryPath,
        JSON.stringify(serializeInboxEvent(next), null, 2),
        "utf8",
      );
      await rename(temporaryPath, path);
    } catch (err) {
      await unlink(temporaryPath).catch(() => undefined);
      throw err;
    }
    return existing === undefined;
  }

  async delete(id: string): Promise<void> {
    try {
      await unlink(this.pathFor(id));
    } catch (err) {
      if (!isNotFound(err)) {
        throw err;
      }
    }
  }

  async deleteByTx(chain: ChainId, transactionHash: string): Promise<void> {
    await this.delete(inboxEventId(chain, transactionHash));
  }
}

export function verifyInboxEventForRecord(
  entry: InboxEvent,
  record: TransferRecord,
): string[] {
  const differences: string[] = [];

  if (record.network !== entry.network) {
    differences.push(
      `network mismatch: event is ${entry.network}, transfer is ${record.network}`,
    );
  }
  if (record.phase === "failed") {
    differences.push("transfer is in terminal failed phase");
  }

  if (entry.kind === "burn") {
    if (
      record.burnTxHash !== undefined &&
      record.burnTxHash.toLowerCase() !== entry.transactionHash.toLowerCase()
    ) {
      differences.push(
        `burnTxHash conflicts with existing ${record.burnTxHash}`,
      );
    }
  } else {
    if (record.burnTxHash === undefined) {
      differences.push(
        "mint event cannot be attached before transfer has a burnTxHash",
      );
    }
    if (
      record.mintTxHash !== undefined &&
      record.mintTxHash.toLowerCase() !== entry.transactionHash.toLowerCase()
    ) {
      differences.push(
        `mintTxHash conflicts with existing ${record.mintTxHash}`,
      );
    }
  }

  const decoded = entry.event;
  if (decoded.chain === "arc" && decoded.kind === "burn") {
    if (record.from !== "arc" || record.to !== "stellar") {
      differences.push(
        `route mismatch: arc burn requires arc->stellar, transfer is ${record.from}->${record.to}`,
      );
      return differences;
    }

    const expectedToken = arcConfig(record.network).usdc;
    if (!sameHex(decoded.burnToken, expectedToken)) {
      differences.push(
        `burnToken mismatch: expected ${expectedToken}, got ${decoded.burnToken}`,
      );
    }
    if (!record.sourceAddress) {
      differences.push(
        "transfer is missing sourceAddress required to verify depositor",
      );
    } else if (!sameHex(decoded.depositor, record.sourceAddress)) {
      differences.push(
        `depositor mismatch: expected ${record.sourceAddress}, got ${decoded.depositor}`,
      );
    }
    const expectedMintRecipient = stellarAddressToBytes32(
      stellarConfig(record.network).cctpForwarder,
    );
    if (!sameHex(decoded.mintRecipient, expectedMintRecipient)) {
      differences.push(
        `mintRecipient mismatch: expected ${expectedMintRecipient}, got ${decoded.mintRecipient}`,
      );
    }
    const expectedHookData = encodeStellarForwardHook(record.recipient);
    if (!sameHex(decoded.hookData, expectedHookData)) {
      differences.push(
        `hookData mismatch: expected ${expectedHookData}, got ${decoded.hookData}`,
      );
    }
    const expectedAmount = toRawAmount(record.amount, "arc");
    if (decoded.amount !== expectedAmount) {
      differences.push(
        `amount mismatch: expected ${expectedAmount}, got ${decoded.amount}`,
      );
    }
    if (decoded.destinationDomain !== STELLAR_DOMAIN) {
      differences.push(
        `destinationDomain mismatch: expected ${STELLAR_DOMAIN}, got ${decoded.destinationDomain}`,
      );
    }
    return differences;
  }

  if (decoded.chain === "arc" && decoded.kind === "mint") {
    if (record.from !== "stellar" || record.to !== "arc") {
      differences.push(
        `route mismatch: arc mint requires stellar->arc, transfer is ${record.from}->${record.to}`,
      );
      return differences;
    }

    const stellar = stellarConfig(record.network);
    if (decoded.sourceDomain !== STELLAR_DOMAIN) {
      differences.push(
        `sourceDomain mismatch: expected ${STELLAR_DOMAIN}, got ${decoded.sourceDomain}`,
      );
    }
    const expectedSender = stellarAddressToBytes32(
      stellar.tokenMessengerMinter,
    );
    if (!sameHex(decoded.sender, expectedSender)) {
      differences.push(
        `sender mismatch: expected ${expectedSender}, got ${decoded.sender}`,
      );
    }
    let body: ReturnType<typeof decodeCctpBurnBody>;
    try {
      body = decodeCctpBurnBody(decoded.messageBody);
    } catch {
      differences.push("messageBody is not a valid CCTP burn body");
      return differences;
    }
    const expectedBurnToken = stellarAddressToBytes32(stellar.usdc);
    if (!sameHex(body.burnToken, expectedBurnToken)) {
      differences.push(
        `burnToken mismatch: expected ${expectedBurnToken}, got ${body.burnToken}`,
      );
    }
    const expectedMintRecipient = evmAddressToBytes32(record.recipient);
    if (!sameHex(body.mintRecipient, expectedMintRecipient)) {
      differences.push(
        `mintRecipient mismatch: expected ${expectedMintRecipient}, got ${body.mintRecipient}`,
      );
    }
    const expectedAmount = toRawAmount(record.amount, "stellar") / 10n;
    if (body.amountRaw !== expectedAmount) {
      differences.push(
        `amount mismatch: expected ${expectedAmount}, got ${body.amountRaw}`,
      );
    }
    if (body.hookData !== null) {
      differences.push("hookData mismatch: expected empty hookData");
    }
    return differences;
  }

  if (decoded.chain === "stellar" && decoded.kind === "burn") {
    if (record.from !== "stellar" || record.to !== "arc") {
      differences.push(
        `route mismatch: stellar burn requires stellar->arc, transfer is ${record.from}->${record.to}`,
      );
      return differences;
    }

    const expectedToken = stellarConfig(record.network).usdc;
    if (decoded.burnToken !== expectedToken) {
      differences.push(
        `burnToken mismatch: expected ${expectedToken}, got ${decoded.burnToken}`,
      );
    }
    if (!record.sourceAddress) {
      differences.push(
        "transfer is missing sourceAddress required to verify depositor",
      );
    } else if (decoded.depositor !== record.sourceAddress) {
      differences.push(
        `depositor mismatch: expected ${record.sourceAddress}, got ${decoded.depositor}`,
      );
    }
    const expectedMintRecipient = evmAddressToBytes32(record.recipient);
    if (!sameHex(decoded.mintRecipient, expectedMintRecipient)) {
      differences.push(
        `mintRecipient mismatch: expected ${expectedMintRecipient}, got ${decoded.mintRecipient}`,
      );
    }
    if (!sameHex(decoded.hookData, "0x")) {
      differences.push(
        `hookData mismatch: expected 0x, got ${decoded.hookData}`,
      );
    }
    const expectedAmount = toRawAmount(record.amount, "stellar") / 10n;
    if (decoded.amount !== expectedAmount) {
      differences.push(
        `amount mismatch: expected ${expectedAmount}, got ${decoded.amount}`,
      );
    }
    if (decoded.destinationDomain !== ARC_DOMAIN) {
      differences.push(
        `destinationDomain mismatch: expected ${ARC_DOMAIN}, got ${decoded.destinationDomain}`,
      );
    }
    return differences;
  }

  if (record.from !== "arc" || record.to !== "stellar") {
    differences.push(
      `route mismatch: stellar mint requires arc->stellar, transfer is ${record.from}->${record.to}`,
    );
    return differences;
  }

  if (decoded.forwardRecipient !== record.recipient) {
    differences.push(
      `forwardRecipient mismatch: expected ${record.recipient}, got ${decoded.forwardRecipient}`,
    );
  }
  const expectedToken = stellarConfig(record.network).usdc;
  if (decoded.token !== expectedToken) {
    differences.push(
      `token mismatch: expected ${expectedToken}, got ${decoded.token}`,
    );
  }
  const expectedAmount = toRawAmount(record.amount, "stellar");
  if (decoded.amount !== expectedAmount) {
    differences.push(
      `amount mismatch: expected ${expectedAmount}, got ${decoded.amount}`,
    );
  }
  return differences;
}

export async function attachInboxEvent(
  options: AttachInboxEventOptions,
): Promise<AttachInboxEventResult> {
  const entry = await options.inboxStore.get(options.eventId);
  if (!entry) {
    throw new InboxEventNotFoundError(options.eventId);
  }
  const record = await options.store.get(options.idempotencyKey);
  if (!record) {
    throw new TransferNotFoundError(options.idempotencyKey);
  }

  const differences = verifyInboxEventForRecord(entry, record);
  if (differences.length > 0) {
    throw new InboxEventMismatchError(
      entry.id,
      options.idempotencyKey,
      differences,
    );
  }

  const evidence =
    entry.kind === "burn"
      ? { burnTxHash: entry.transactionHash }
      : { mintTxHash: entry.transactionHash };
  const outcome = await reconcileTransfer(options.store, {
    idempotencyKey: options.idempotencyKey,
    evidence,
    owner: options.owner,
    leaseMs: options.leaseMs,
  });

  await options.inboxStore.delete(entry.id);
  return { event: entry, outcome };
}

export interface RecordInboxOutcomesOptions {
  inboxStore: EventInboxStore;
  onInboxEvent?: (event: InboxWebhookEvent) => void | Promise<void>;
  chain: ChainId;
  kind: InboxEventKind;
  network: Network;
  observed: ReadonlyArray<{
    transactionHash: string;
    position: bigint;
    event: DecodedInboxEvent;
  }>;
  matchedTxHashes: ReadonlySet<string>;
  ambiguousTxHashes: ReadonlySet<string>;
  knownTxHashes: ReadonlySet<string>;
}

export async function recordInboxOutcomes(
  options: RecordInboxOutcomesOptions,
): Promise<void> {
  const handled = new Set<string>([
    ...options.matchedTxHashes,
    ...options.knownTxHashes,
  ]);
  for (const txHash of handled) {
    await options.inboxStore.deleteByTx(options.chain, txHash);
  }

  const now = Date.now();
  for (const item of options.observed) {
    const normalizedTx = item.transactionHash.toLowerCase();
    if (handled.has(normalizedTx)) {
      continue;
    }

    const reason: InboxEventReason = options.ambiguousTxHashes.has(normalizedTx)
      ? "ambiguous"
      : "unmatched";
    const entry: InboxEvent = {
      id: inboxEventId(options.chain, item.transactionHash),
      chain: options.chain,
      kind: options.kind,
      network: options.network,
      position: item.position,
      transactionHash: item.transactionHash,
      reason,
      event: item.event,
      createdAt: now,
      updatedAt: now,
    };

    const created = await options.inboxStore.put(entry);
    if (created && options.onInboxEvent) {
      await options.onInboxEvent(inboxWebhookEvent(entry));
    }
  }
}
