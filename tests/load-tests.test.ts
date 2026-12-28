import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateLoadThresholds,
  LOAD_THRESHOLDS,
  // @ts-expect-error run-load-tests.mjs is plain JavaScript without declarations
} from "../scripts/run-load-tests.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("HTTP API and store server load tests", () => {
  it("provides k6 scenarios with latency and error-rate thresholds", () => {
    for (const name of Object.keys(LOAD_THRESHOLDS)) {
      const path = join(ROOT, "load-tests", "k6", `${name}.js`);
      expect(existsSync(path), `missing k6 scenario ${name}`).toBe(true);
      const source = readFileSync(path, "utf8");
      expect(source).toContain("thresholds");
      expect(source).toContain("http_req_failed");
      expect(source).toContain("http_req_duration");
    }
  });

  it("evaluates latency and error-rate thresholds accurately", () => {
    const passing = evaluateLoadThresholds([
      {
        scenario: "api-reads",
        concurrency: 20,
        errorRate: 0,
        p95Ms: 25,
        p99Ms: 40,
      },
      {
        scenario: "store-leases",
        concurrency: 15,
        errorRate: 0,
        p95Ms: 15,
        p99Ms: 25,
      },
    ]);
    expect(passing).toEqual({ ok: true, failures: [] });

    const failing = evaluateLoadThresholds([
      {
        scenario: "api-reads",
        concurrency: 40,
        errorRate: 0.05,
        p95Ms: 320,
        p99Ms: 650,
      },
    ]);
    expect(failing.ok).toBe(false);
    expect(failing.failures).toHaveLength(3);
  });

  it("documents measured capacity and hardware in docs/LOAD_TESTING.md", () => {
    const doc = readFileSync(join(ROOT, "docs", "LOAD_TESTING.md"), "utf8");
    expect(doc).toContain("Measured Capacity Baseline");
    expect(doc).toContain("Hardware:");
    expect(doc).toContain("store-leases");
    expect(doc).toContain("api-reads");
  });
});
