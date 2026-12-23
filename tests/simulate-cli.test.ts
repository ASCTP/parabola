import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo } from "../src/cli.js";
import type { SimulateTransferReport } from "../src/types.js";

const simulateTransfer = vi.fn();

vi.mock("../src/runtime.js", () => ({
  createSettlementRuntime: () => ({
    simulateTransfer,
  }),
}));

const { main } = await import("../src/cli.js");

const RECIPIENT = "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";
const SOURCE = "0x1111111111111111111111111111111111111111";

function capture(): {
  io: CliIo;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: {
        write(chunk: string) {
          stdout.push(String(chunk));
          return true;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr.push(String(chunk));
          return true;
        },
      },
    },
    stdout,
    stderr,
  };
}

function makeReport(
  overrides: Partial<SimulateTransferReport> = {},
): SimulateTransferReport {
  return {
    ok: true,
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10",
    recipient: RECIPIENT,
    transferMode: "fast",
    fee: "0.001",
    minFinalityThreshold: 1000,
    approvalNeeded: true,
    singleCallCompletion: false,
    checks: [
      {
        name: "route",
        status: "pass",
        reason: "Route arc -> stellar is supported on testnet",
      },
      {
        name: "iris",
        status: "pass",
        reason: "Circle Iris API is reachable on testnet",
      },
      {
        name: "fee",
        status: "pass",
        reason: "Fast finality (threshold 1000), protocol fee 0.001 USDC",
      },
      {
        name: "source_balance",
        status: "pass",
        reason: "Source balance 50 USDC covers required 10.001 USDC",
      },
      {
        name: "allowance",
        status: "pass",
        reason: "Arc USDC allowance is below 10 USDC; approval needed",
      },
      {
        name: "destination_recipient",
        status: "pass",
        reason: `Stellar recipient ${RECIPIENT} exists and holds a USDC trustline`,
      },
      {
        name: "destination_signer",
        status: "unknown",
        reason: "No destinationSigner provided",
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("parabola simulate CLI", () => {
  it("prints a readable table and exits 0 when simulation passes", async () => {
    simulateTransfer.mockResolvedValue(makeReport());
    const output = capture();

    const code = await main(
      [
        "simulate",
        "--from",
        "arc",
        "--to",
        "stellar",
        "--amount",
        "10",
        "--recipient",
        RECIPIENT,
        "--speed",
        "fast",
        "--network",
        "testnet",
        "--source-address",
        SOURCE,
        "--max-fee",
        "0.05",
        "--max-wait",
        "30",
        "--arc-rpc-url",
        "https://arc.example/rpc",
        "--stellar-rpc-url",
        "https://stellar.example/rpc",
      ],
      output.io,
    );

    expect(code).toBe(0);
    expect(simulateTransfer).toHaveBeenCalledWith({
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: RECIPIENT,
      speed: "fast",
      network: "testnet",
      sourceAddress: SOURCE,
      options: {
        maxFee: "0.05",
        maxWait: 30,
        arcRpcUrl: "https://arc.example/rpc",
        stellarRpcUrl: "https://stellar.example/rpc",
      },
    });
    const text = output.stdout.join("");
    expect(text).toContain("Result: OK (arc -> stellar on testnet, 10 USDC)");
    expect(text).toContain("Mode: fast (finality 1000)");
    expect(text).toContain("Fee: 0.001 USDC");
    expect(text).toContain("Approval needed: yes");
    expect(text).toContain("CHECK");
    expect(text).toContain("STATUS");
    expect(text).toContain("REASON");
    expect(text).toContain("destination_recipient");
    expect(text).toContain("destination_signer");
  });

  it("prints JSON with --json and exits 1 when simulation fails", async () => {
    const failed = makeReport({
      ok: false,
      transferMode: null,
      fee: null,
      minFinalityThreshold: null,
      approvalNeeded: null,
      checks: [
        {
          name: "route",
          status: "fail",
          reason: "Unsupported route arc -> arc",
        },
      ],
    });
    simulateTransfer.mockResolvedValue(failed);
    const output = capture();

    const code = await main(
      [
        "simulate",
        "--from",
        "arc",
        "--to",
        "arc",
        "--amount",
        "10",
        "--recipient",
        RECIPIENT,
        "--json",
      ],
      output.io,
    );

    expect(code).toBe(1);
    const parsed = JSON.parse(output.stdout.join("")) as SimulateTransferReport;
    expect(parsed).toEqual(failed);
  });

  it("prints FAILED table with unknown summary fields when checks fail", async () => {
    simulateTransfer.mockResolvedValue(
      makeReport({
        ok: false,
        transferMode: null,
        fee: null,
        minFinalityThreshold: null,
        approvalNeeded: null,
        singleCallCompletion: false,
      }),
    );
    const output = capture();

    const code = await main(
      [
        "simulate",
        "--from",
        "arc",
        "--to",
        "stellar",
        "--amount",
        "10",
        "--recipient",
        RECIPIENT,
      ],
      output.io,
    );

    expect(code).toBe(1);
    const text = output.stdout.join("");
    expect(text).toContain("Result: FAILED");
    expect(text).toContain(
      "Mode: unknown | Fee: unknown | Approval needed: unknown | Single-call: no",
    );
  });

  it("validates required options and speed/network values", async () => {
    const missing = capture();
    expect(await main(["simulate", "--from", "arc"], missing.io)).toBe(1);
    expect(missing.stderr.join("")).toContain("Missing required option --to");

    const badSpeed = capture();
    expect(
      await main(
        [
          "simulate",
          "--from",
          "arc",
          "--to",
          "stellar",
          "--amount",
          "10",
          "--recipient",
          RECIPIENT,
          "--speed",
          "instant",
        ],
        badSpeed.io,
      ),
    ).toBe(1);
    expect(badSpeed.stderr.join("")).toContain(
      "--speed must be standard or fast",
    );
  });
});
