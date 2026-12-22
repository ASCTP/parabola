import { describe, expect, it } from "vitest";
// @ts-expect-error bench-compare.mjs is plain JavaScript without declarations
import { compareBenchmarks } from "../scripts/bench-compare.mjs";

const BASELINE = {
  benchmarks: [
    { name: "decode.cctp-message", meanMs: 0.05 },
    { name: "webhook.sign-payload", meanMs: 0.1 },
    { name: "api.memory-store.get-transfers", meanMs: 1.0 },
  ],
};

describe("benchmark baseline comparison", () => {
  it("reports each benchmark with its percentage change and passes within tolerance", () => {
    const current = {
      benchmarks: [
        { name: "decode.cctp-message", meanMs: 0.04 }, // -20% (FASTER)
        { name: "webhook.sign-payload", meanMs: 0.11 }, // +10% (OK)
        { name: "api.memory-store.get-transfers", meanMs: 1.2 }, // +20% (OK)
        { name: "new.benchmark", meanMs: 0.5 }, // NEW
      ],
    };

    const result = compareBenchmarks(BASELINE, current, { tolerancePct: 25 });

    expect(result.ok).toBe(true);
    expect(result.regressions).toEqual([]);
    expect(result.rows).toHaveLength(4);
    expect(result.rows[0]?.status).toBe("FASTER");
    expect(result.rows[1]?.status).toBe("OK");
    expect(result.rows[3]?.status).toBe("NEW");
    expect(result.markdown).toContain("decode.cctp-message");
    expect(result.markdown).toContain("-20.00%");
    expect(result.markdown).toContain("+10.00%");
  });

  it("fails when a deliberate slowdown exceeds tolerance", () => {
    const slowed = {
      benchmarks: [
        { name: "decode.cctp-message", meanMs: 0.05 },
        { name: "webhook.sign-payload", meanMs: 0.18 }, // +80% regression
        { name: "api.memory-store.get-transfers", meanMs: 1.0 },
      ],
    };

    const result = compareBenchmarks(BASELINE, slowed, { tolerancePct: 25 });

    expect(result.ok).toBe(false);
    expect(result.regressions).toHaveLength(1);
    expect(result.regressions[0]?.name).toBe("webhook.sign-payload");
    expect(result.regressions[0]?.deltaPct).toBe(80);
    expect(result.markdown).toContain("REGRESSION");
  });
});
