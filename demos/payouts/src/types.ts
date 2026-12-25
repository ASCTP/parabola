import type { ChainId, Network, TransferSpeed } from "@asctp/parabola";

/** One validated payout row, ready to be simulated and executed. */
export interface PayoutRow {
  /** 1-based row number in the uploaded CSV, header excluded. */
  rowNumber: number;
  from: ChainId;
  to: ChainId;
  amount: string;
  recipient: string;
  speed: TransferSpeed;
  network: Network;
}

/** A problem found while parsing or simulating a row. */
export interface PayoutIssue {
  rowNumber: number;
  code: string;
  message: string;
}

export interface PayoutValidationReport {
  rows: PayoutRow[];
  issues: PayoutIssue[];
  /** True when every row parsed and simulated cleanly. */
  ok: boolean;
}

export type PayoutBatchState =
  | "draft"
  | "pending_approval"
  | "approved"
  | "executing"
  | "complete";

export type PayoutRowStatus =
  | "pending"
  | "executing"
  | "succeeded"
  | "failed";

export interface PayoutRowRecord {
  rowNumber: number;
  from: ChainId;
  to: ChainId;
  amount: string;
  recipient: string;
  speed: TransferSpeed;
  network: Network;
  /** Derived from the batch id and row number, so a retry never pays twice. */
  idempotencyKey: string;
  status: PayoutRowStatus;
  burnTxHash?: string;
  mintTxHash?: string;
  fee?: string;
  error?: string;
  updatedAt: number;
}

export interface PayoutBatch {
  id: string;
  state: PayoutBatchState;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  approvedBy?: string;
  approvedAt?: number;
  rows: PayoutRowRecord[];
}

export interface PayoutProgress {
  batchId: string;
  rowNumber: number;
  status: PayoutRowStatus;
  completed: number;
  total: number;
}

export interface PayoutBatchStore {
  get(id: string): Promise<PayoutBatch | undefined>;
  put(batch: PayoutBatch): Promise<void>;
  list(): Promise<PayoutBatch[]>;
}
