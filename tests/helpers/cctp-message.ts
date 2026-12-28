import { encodeStellarForwardHook } from "../../src/utils/encoding.js";

export function buildBurnMessage(
  options: {
    forwardRecipient?: string;
    amountRaw?: bigint;
    feeExecutedRaw?: bigint;
  } = {},
): `0x${string}` {
  const header = Buffer.alloc(148);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(26, 4);
  header.writeUInt32BE(27, 8);

  const body = Buffer.alloc(228);
  body.writeUInt32BE(1, 0);
  const uint256 = (value: bigint) =>
    Buffer.from(value.toString(16).padStart(64, "0"), "hex");
  uint256(options.amountRaw ?? 0n).copy(body, 68);
  uint256(options.feeExecutedRaw ?? 0n).copy(body, 164);

  const hook =
    options.forwardRecipient === undefined
      ? Buffer.alloc(0)
      : Buffer.from(
          encodeStellarForwardHook(options.forwardRecipient).slice(2),
          "hex",
        );

  return `0x${Buffer.concat([header, body, hook]).toString("hex")}`;
}
