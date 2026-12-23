import type { ChainId, Network, TransferSpeed } from "@asctp/parabola";
import { parseCsv } from "./csv.js";
import type { PayoutIssue, PayoutRow, PayoutValidationReport } from "./types.js";

const REQUIRED_COLUMNS = [
  "from",
  "to",
  "amount",
  "recipient",
  "speed",
] as const;

const CHAINS: readonly ChainId[] = ["arc", "stellar"];
const SPEEDS: readonly TransferSpeed[] = ["standard", "fast"];
const NETWORKS: readonly Network[] = ["mainnet", "testnet"];

function isChain(value: string): value is ChainId {
  return (CHAINS as readonly string[]).includes(value);
}

function isSpeed(value: string): value is TransferSpeed {
  return (SPEEDS as readonly string[]).includes(value);
}

function isNetwork(value: string): value is Network {
  return (NETWORKS as readonly string[]).includes(value);
}

function isPositiveAmount(value: string): boolean {
  if (!/^\d+(\.\d+)?$/.test(value)) {
    return false;
  }
  return Number(value) > 0;
}

/**
 * Parses a payout CSV into rows and reports every problem with the row number
 * it came from. Row numbers are 1-based and count data rows only, so they line
 * up with what a spreadsheet shows minus the header.
 */
export function parsePayoutCsv(
  csv: string,
  defaults: { network?: Network } = {},
): PayoutValidationReport {
  const network = defaults.network ?? "mainnet";
  const table = parseCsv(csv);
  const issues: PayoutIssue[] = [];

  if (table.length === 0) {
    return {
      rows: [],
      issues: [{ rowNumber: 0, code: "empty_csv", message: "CSV is empty" }],
      ok: false,
    };
  }

  const header = (table[0] ?? []).map((cell) => cell.trim().toLowerCase());
  const missing = REQUIRED_COLUMNS.filter(
    (column) => !header.includes(column),
  );
  if (missing.length > 0) {
    return {
      rows: [],
      issues: [
        {
          rowNumber: 0,
          code: "missing_columns",
          message: `CSV header is missing: ${missing.join(", ")}`,
        },
      ],
      ok: false,
    };
  }

  const columnIndex = (name: string): number => header.indexOf(name);
  const rows: PayoutRow[] = [];

  for (let i = 1; i < table.length; i += 1) {
    const cells = table[i] ?? [];
    const rowNumber = i;
    const cell = (name: string): string =>
      (cells[columnIndex(name)] ?? "").trim();

    const from = cell("from").toLowerCase();
    const to = cell("to").toLowerCase();
    const amount = cell("amount");
    const recipient = cell("recipient");
    const speed = cell("speed").toLowerCase();
    const rowNetwork = cell("network").toLowerCase() || network;

    let rowOk = true;

    if (!isChain(from)) {
      issues.push({
        rowNumber,
        code: "invalid_from",
        message: `Unknown source chain "${from}"`,
      });
      rowOk = false;
    }
    if (!isChain(to)) {
      issues.push({
        rowNumber,
        code: "invalid_to",
        message: `Unknown destination chain "${to}"`,
      });
      rowOk = false;
    }
    if (rowOk && from === to) {
      issues.push({
        rowNumber,
        code: "same_chain",
        message: `Source and destination are both "${from}"`,
      });
      rowOk = false;
    }
    if (!isPositiveAmount(amount)) {
      issues.push({
        rowNumber,
        code: "invalid_amount",
        message: `Amount "${amount}" is not a positive decimal`,
      });
      rowOk = false;
    }
    if (recipient === "") {
      issues.push({
        rowNumber,
        code: "missing_recipient",
        message: "Recipient is empty",
      });
      rowOk = false;
    }
    if (!isSpeed(speed)) {
      issues.push({
        rowNumber,
        code: "invalid_speed",
        message: `Unknown speed "${speed}"`,
      });
      rowOk = false;
    }
    if (!isNetwork(rowNetwork)) {
      issues.push({
        rowNumber,
        code: "invalid_network",
        message: `Unknown network "${rowNetwork}"`,
      });
      rowOk = false;
    }

    if (!rowOk) {
      continue;
    }

    rows.push({
      rowNumber,
      from: from as ChainId,
      to: to as ChainId,
      amount,
      recipient,
      speed: speed as TransferSpeed,
      network: rowNetwork as Network,
    });
  }

  if (rows.length === 0 && issues.length === 0) {
    issues.push({
      rowNumber: 0,
      code: "no_rows",
      message: "CSV has a header but no payout rows",
    });
  }

  return { rows, issues, ok: issues.length === 0 };
}
