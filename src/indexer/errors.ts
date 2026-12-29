export class InvalidIndexerRangeError extends Error {
  constructor(fromBlock: bigint, toBlock: bigint) {
    super(
      `Invalid indexer block range: fromBlock ${fromBlock} is greater than toBlock ${toBlock}`,
    );
    this.name = new.target.name;
  }
}

export class InvalidLedgerRangeError extends Error {
  constructor(startLedger: number, endLedger: number) {
    super(
      `Invalid indexer ledger range: startLedger ${startLedger} is greater than endLedger ${endLedger}`,
    );
    this.name = new.target.name;
  }
}

export class InvalidIndexerCursorError extends Error {
  constructor(message: string) {
    super(`Invalid indexer cursor: ${message}`);
    this.name = new.target.name;
  }
}

export class IndexerCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class LedgerRangeUnavailableError extends Error {
  readonly startLedger: number;
  readonly endLedger: number;
  readonly reason: string;

  constructor(startLedger: number, endLedger: number, reason: string) {
    super(
      `Ledger range ${startLedger}..${endLedger} is unavailable: ${reason}`,
    );
    this.name = new.target.name;
    this.startLedger = startLedger;
    this.endLedger = endLedger;
    this.reason = reason;
  }
}

export class InvalidInboxEventError extends Error {
  constructor(message: string) {
    super(`Invalid inbox event: ${message}`);
    this.name = new.target.name;
  }
}

export class InboxEventNotFoundError extends Error {
  readonly eventId: string;

  constructor(eventId: string) {
    super(`Inbox event ${eventId} was not found`);
    this.name = new.target.name;
    this.eventId = eventId;
  }
}

export class InboxEventMismatchError extends Error {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly differences: readonly string[];

  constructor(
    eventId: string,
    idempotencyKey: string,
    differences: readonly string[],
  ) {
    super(
      `Inbox event ${eventId} does not match transfer ${idempotencyKey}: ${differences.join("; ")}`,
    );
    this.name = new.target.name;
    this.eventId = eventId;
    this.idempotencyKey = idempotencyKey;
    this.differences = [...differences];
  }
}
