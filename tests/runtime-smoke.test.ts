import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error runtime-smoke.mjs is plain JavaScript without declarations
import { REQUIRED_ENTRY_POINTS } from "../scripts/runtime-smoke.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("runtime support matrix and smoke coverage", () => {
  it("covers every package.json export in the runtime smoke suite", () => {
    const pkg = JSON.parse(
      readFileSync(join(ROOT, "package.json"), "utf8"),
    ) as { name: string; exports: Record<string, unknown> };

    const expectedSpecifiers = Object.keys(pkg.exports).map((key) =>
      key === "." ? pkg.name : `${pkg.name}/${key.slice(2)}`,
    );

    expect(REQUIRED_ENTRY_POINTS).toEqual(expectedSpecifiers);
  });

  it("documents Node 20/22/24, Bun, and Deno in COMPATIBILITY.md", () => {
    const compatibility = readFileSync(join(ROOT, "COMPATIBILITY.md"), "utf8");

    expect(compatibility).toContain("Node.js 20");
    expect(compatibility).toContain("Node.js 22");
    expect(compatibility).toContain("Node.js 24");
    expect(compatibility).toContain("Bun");
    expect(compatibility).toContain("Deno");
  });
});
