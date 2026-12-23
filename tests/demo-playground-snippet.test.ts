import { describe, expect, it } from "vitest";
import { codeSnippet } from "../demos/playground/src/snippet.js";

describe("playground snippet", () => {
  it("always targets testnet and cannot be escaped by input", () => {
    const code = codeSnippet({
      from: "arc",
      amount: "1",
      recipient: '", network: "mainnet',
    });
    expect(code.match(/^ {2}network: .*$/gm)).toEqual([
      '  network: "testnet",',
    ]);
    expect(code).toContain('to: "stellar"');
  });
});
