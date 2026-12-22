export type ChainId = "arc" | "stellar";

/** What to do with occurrences that came due while no scheduler was running. */
export type MissedPolicy = "run-once" | "skip";

/** Ceilings on what one schedule may send, as decimal USDC strings. */
export interface Limits {
  /** Over any 24 hours. */
  perDay?: string;
  /** Over the life of the schedule. */
  total?: string;
}

export interface ScheduleInput {
  id: string;
  from: ChainId;
  to: ChainId;
  network: "mainnet" | "testnet";
  amount: string;
  recipient: string;
  speed: "fast" | "standard";
  cron: string;
  timeZone: string;
  missed: MissedPolicy;
  limits: Limits;
}

export interface Schedule extends ScheduleInput {
  paused: boolean;
  createdAt: number;
  /** Occurrences up to this instant have been decided. */
  handledUntil: number;
}

export type RunStatus =
  /** Reserved, and being executed or waiting to be retried. */
  | "claimed"
  /** Burned on the source chain; a retry finishes the mint. */
  | "recoverable"
  | "done"
  | "failed"
  | "skipped"
  /** Refused by a spending limit. */
  | "blocked";

export interface Run {
  /** Idempotency key of the transfer: schedule id plus occurrence time. */
  key: string;
  scheduleId: string;
  at: number;
  status: RunStatus;
  amount: string;
  claimedAt: number;
  detail?: string;
  /** For a skipped entry, how many occurrences it stands for. */
  count?: number;
}
