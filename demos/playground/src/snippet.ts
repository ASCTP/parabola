/** The code shown beside the playground form. Testnet only: no input can select mainnet. */
export interface PlaygroundForm {
  from: "arc" | "stellar";
  amount: string;
  recipient: string;
}

export function codeSnippet({ from, amount, recipient }: PlaygroundForm): string {
  const to = from === "arc" ? "stellar" : "arc";
  // JSON.stringify keeps a pasted value inside its string literal.
  return [
    'import { transfer } from "@asctp/parabola";',
    "",
    "const result = await transfer({",
    `  from: ${JSON.stringify(from)},`,
    `  to: ${JSON.stringify(to)},`,
    `  amount: ${JSON.stringify(amount)},`,
    `  recipient: ${JSON.stringify(recipient)},`,
    '  network: "testnet",',
    "  // Add the signers for both chains here.",
    "});",
  ].join("\n");
}
