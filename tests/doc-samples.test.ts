import { describe, expect, it } from "vitest";
import {
  extractTsBlocks,
  typecheckDocBlocks,
  // @ts-expect-error the doc sample checker is plain JavaScript without declarations
} from "../scripts/check-doc-samples.mjs";

describe("Documentation TypeScript sample checker", () => {
  it("extracts fenced ts/typescript blocks with line numbers and respects ignore/partial annotations", () => {
    const md = [
      "# Guide",
      "",
      "```ts",
      "const x: number = 1;",
      "```",
      "",
      "```typescript partial",
      "const broken: number = 'nope';",
      "```",
    ].join("\n");

    const blocks = extractTsBlocks(md, "guide.md");
    expect(blocks.length).toBe(2);
    expect(blocks[0]?.startLine).toBe(4);
    expect(blocks[0]?.skipped).toBe(false);
    expect(blocks[1]?.startLine).toBe(8);
    expect(blocks[1]?.skipped).toBe(true);
  });

  it("passes valid snippets against @asctp/parabola and fails with file and line on type errors", () => {
    const validMd = [
      "```ts",
      'import { decimalsForChain } from "@asctp/parabola";',
      'const d: number = decimalsForChain("arc");',
      "console.log(d);",
      "```",
    ].join("\n");

    const brokenMd = [
      "```ts",
      'import { decimalsForChain } from "@asctp/parabola";',
      'const wrong: string = decimalsForChain("arc");',
      "console.log(wrong);",
      "```",
    ].join("\n");

    const res = typecheckDocBlocks([
      ...extractTsBlocks(validMd, "ok.md"),
      ...extractTsBlocks(brokenMd, "broken.md"),
    ]);
    expect(res.checked).toBe(2);
    expect(
      res.diagnostics.filter((d: { file: string }) => d.file === "ok.md"),
    ).toEqual([]);
    const brokenDiags = res.diagnostics.filter(
      (d: { file: string }) => d.file === "broken.md",
    );
    expect(brokenDiags.length).toBeGreaterThan(0);
    expect(brokenDiags[0]?.line).toBe(3);
  }, 30_000);
});
