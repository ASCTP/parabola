import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../src/execution/contracts.js";
import {
  inFlight,
  settledVolume,
} from "../demos/treasury-dashboard/src/summary.js";

const record = (over: Partial<TransferRecord>): TransferRecord => ({
  idempotencyKey: "k",
  phase: "minted",
  from: "arc",
  to: "stellar",
  network: "testnet",
  amount: "1.5",
  recipient: "G",
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe("treasury summary", () => {
  it("adds settled volume exactly, per day and route", () => {
    expect(
      settledVolume([
        record({ amount: "0.100000" }),
        record({ amount: "0.2" }),
        record({ phase: "failed" }),
      ]),
    ).toEqual([
      {
        day: "1970-01-01",
        route: "arc->stellar",
        count: 2,
        volume: "0.300000",
      },
    ]);
  });

  it("lists unfinished transfers oldest first and marks the quiet ones", () => {
    const rows = inFlight(
      [
        record({
          idempotencyKey: "new",
          phase: "pending",
          createdAt: 900,
          updatedAt: 990,
        }),
        record({
          idempotencyKey: "old",
          phase: "pending",
          createdAt: 100,
          updatedAt: 100,
        }),
        record({}),
      ],
      1000,
      500,
    );
    expect(rows.map((r) => [r.idempotencyKey, r.stuck])).toEqual([
      ["old", true],
      ["new", false],
    ]);
  });
});
