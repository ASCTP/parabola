import { describe, it, expect } from "vitest";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type {
  ArcSigner,
  ChainId,
  CompleteMintParams,
  SimulateTransferParams,
  StellarSigner,
  TransferParams,
} from "../src/types.js";
import type { Keypair } from "@stellar/stellar-sdk";

const STELLAR_ACCOUNT =
  "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";
const EVM_ACCOUNT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SOLANA_ACCOUNT = "11111111111111111111111111111111";

const arcSigner = {} as ArcSigner;
const keypairSigner = {
  publicKey: STELLAR_ACCOUNT,
  keypair: {} as Keypair,
} satisfies StellarSigner;
const customSigner = {
  publicKey: STELLAR_ACCOUNT,
  signTransaction: async (xdr: string) => xdr,
} satisfies StellarSigner;
const solanaSigner = {
  publicKey: SOLANA_ACCOUNT,
  signTransaction: async (tx: Uint8Array) => tx,
} satisfies SolanaSigner;

/**
 * These cases assert the compiler's behavior rather than the runtime's. `pnpm typecheck`
 * compiles this file, so each @ts-expect-error below fails the build if the expression it
 * guards ever starts compiling, which is what makes a mismatched signer or an unbuildable
 * signer a build error for callers instead of a throw after a chain round trip.
 */
describe("signer shape", () => {
  it("builds a Stellar signer from either a keypair or a custom sign function", () => {
    expect([keypairSigner.publicKey, customSigner.publicKey]).toEqual([
      STELLAR_ACCOUNT,
      STELLAR_ACCOUNT,
    ]);
  });

  it("allows a signer that carries both routes, preferring the custom function", () => {
    const both = {
      publicKey: STELLAR_ACCOUNT,
      keypair: {} as Keypair,
      signTransaction: async (xdr: string) => xdr,
    } satisfies StellarSigner;

    expect(both.publicKey).toBe(STELLAR_ACCOUNT);
  });

  it("rejects a Stellar signer with no signing route", () => {
    // @ts-expect-error a StellarSigner must carry a keypair or a signTransaction function
    const noRoute: StellarSigner = { publicKey: STELLAR_ACCOUNT };

    expect(noRoute.publicKey).toBe(STELLAR_ACCOUNT);
  });

  it("builds a Solana signer and includes it in the Signer union", () => {
    const signer: Signer = solanaSigner;
    expect(signer).toBe(solanaSigner);
  });

  it("rejects a Solana signer without signTransaction", () => {
    // @ts-expect-error a SolanaSigner must carry a signTransaction function
    const incomplete: SolanaSigner = { publicKey: SOLANA_ACCOUNT };

    expect(incomplete.publicKey).toBe(SOLANA_ACCOUNT);
  });
});

describe("transfer direction and signer", () => {
  it("accepts a signer native to the source chain in all six valid directions", () => {
    const arcToStellar = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
    } satisfies TransferParams;

    const arcToSolana = {
      from: "arc",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
    } satisfies TransferParams;

    const stellarToArc = {
      from: "stellar",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
    } satisfies TransferParams;

    const stellarToSolana = {
      from: "stellar",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
    } satisfies TransferParams;

    const solanaToArc = {
      from: "solana",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
    } satisfies TransferParams;

    const solanaToStellar = {
      from: "solana",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
    } satisfies TransferParams;

    expect([
      arcToStellar.from,
      arcToSolana.from,
      stellarToArc.from,
      stellarToSolana.from,
      solanaToArc.from,
      solanaToStellar.from,
    ]).toEqual(["arc", "arc", "stellar", "stellar", "solana", "solana"]);
  });

  it("rejects same-chain transfers for every chain", () => {
    // @ts-expect-error Arc to Arc is not a valid CCTP transfer direction
    const arcToArc: TransferParams = {
      from: "arc",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
    };

    // @ts-expect-error Stellar to Stellar is not a valid CCTP transfer direction
    const stellarToStellar: TransferParams = {
      from: "stellar",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
    };

    // @ts-expect-error Solana to Solana is not a valid CCTP transfer direction
    const solanaToSolana: TransferParams = {
      from: "solana",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
    };

    expect([arcToArc.from, stellarToStellar.from, solanaToSolana.from]).toEqual(
      ["arc", "stellar", "solana"],
    );
  });

  it("rejects a wrong-chain signer on an Arc-sourced transfer", () => {
    // @ts-expect-error an Arc-sourced transfer burns on Arc, so the signer must be an ArcSigner
    const wrongStellar: TransferParams = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
    };

    // @ts-expect-error an Arc-sourced transfer burns on Arc, so the signer must be an ArcSigner
    const wrongSolana: TransferParams = {
      from: "arc",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
    };

    expect([wrongStellar.from, wrongSolana.from]).toEqual(["arc", "arc"]);
  });

  it("rejects a wrong-chain signer on a Stellar-sourced transfer", () => {
    // @ts-expect-error a Stellar-sourced transfer burns on Stellar, so the signer must be a StellarSigner
    const wrongArc: TransferParams = {
      from: "stellar",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
    };

    // @ts-expect-error a Stellar-sourced transfer burns on Stellar, so the signer must be a StellarSigner
    const wrongSolana: TransferParams = {
      from: "stellar",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
    };

    expect([wrongArc.from, wrongSolana.from]).toEqual(["stellar", "stellar"]);
  });

  it("rejects a wrong-chain signer on a Solana-sourced transfer", () => {
    // @ts-expect-error a Solana-sourced transfer burns on Solana, so the signer must be a SolanaSigner
    const wrongArc: TransferParams = {
      from: "solana",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
    };

    // @ts-expect-error a Solana-sourced transfer burns on Solana, so the signer must be a SolanaSigner
    const wrongStellar: TransferParams = {
      from: "solana",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
    };

    expect([wrongArc.from, wrongStellar.from]).toEqual(["solana", "solana"]);
  });
});

describe("transfer destination signer", () => {
  it("accepts a destination signer native to the destination chain in all directions", () => {
    const mintOnStellar = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
      options: { destinationSigner: keypairSigner },
    } satisfies TransferParams;

    const mintOnArc = {
      from: "stellar",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
      options: { destinationSigner: arcSigner },
    } satisfies TransferParams;

    const mintOnSolanaFromArc = {
      from: "arc",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
      options: { destinationSigner: solanaSigner },
    } satisfies TransferParams;

    const mintOnSolanaFromStellar = {
      from: "stellar",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
      options: { destinationSigner: solanaSigner },
    } satisfies TransferParams;

    const mintOnArcFromSolana = {
      from: "solana",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
      options: { destinationSigner: arcSigner },
    } satisfies TransferParams;

    const mintOnStellarFromSolana = {
      from: "solana",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
      options: { destinationSigner: keypairSigner },
    } satisfies TransferParams;

    expect([
      mintOnStellar.to,
      mintOnArc.to,
      mintOnSolanaFromArc.to,
      mintOnSolanaFromStellar.to,
      mintOnArcFromSolana.to,
      mintOnStellarFromSolana.to,
    ]).toEqual(["stellar", "arc", "solana", "solana", "arc", "stellar"]);
  });

  it("rejects a wrong-chain destination signer for a Stellar mint", () => {
    // @ts-expect-error the mint runs on Stellar, so destinationSigner must be a StellarSigner
    const wrongArc: TransferParams = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
      options: { destinationSigner: arcSigner },
    };

    // @ts-expect-error the mint runs on Stellar, so destinationSigner must be a StellarSigner
    const wrongSolana: TransferParams = {
      from: "solana",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
      options: { destinationSigner: solanaSigner },
    };

    expect([wrongArc.to, wrongSolana.to]).toEqual(["stellar", "stellar"]);
  });

  it("rejects a wrong-chain destination signer for an Arc mint", () => {
    // @ts-expect-error the mint runs on Arc, so destinationSigner must be an ArcSigner
    const wrongStellar: TransferParams = {
      from: "stellar",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
      options: { destinationSigner: keypairSigner },
    };

    // @ts-expect-error the mint runs on Arc, so destinationSigner must be an ArcSigner
    const wrongSolana: TransferParams = {
      from: "solana",
      to: "arc",
      amount: "10",
      recipient: EVM_ACCOUNT,
      speed: "standard",
      signer: solanaSigner,
      options: { destinationSigner: solanaSigner },
    };

    expect([wrongStellar.to, wrongSolana.to]).toEqual(["arc", "arc"]);
  });

  it("rejects a wrong-chain destination signer for a Solana mint", () => {
    // @ts-expect-error the mint runs on Solana, so destinationSigner must be a SolanaSigner
    const wrongArc: TransferParams = {
      from: "arc",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: arcSigner,
      options: { destinationSigner: arcSigner },
    };

    // @ts-expect-error the mint runs on Solana, so destinationSigner must be a SolanaSigner
    const wrongStellar: TransferParams = {
      from: "stellar",
      to: "solana",
      amount: "10",
      recipient: SOLANA_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
      options: { destinationSigner: keypairSigner },
    };

    expect([wrongArc.to, wrongStellar.to]).toEqual(["solana", "solana"]);
  });
});

describe("completeMint direction and signer", () => {
  it("accepts a signer native to the destination chain in all six valid directions", () => {
    const arcToStellar = {
      from: "arc",
      to: "stellar",
      burnTxHash: "0xburn",
      signer: keypairSigner,
    } satisfies CompleteMintParams;

    const arcToSolana = {
      from: "arc",
      to: "solana",
      burnTxHash: "0xburn",
      signer: solanaSigner,
    } satisfies CompleteMintParams;

    const stellarToArc = {
      from: "stellar",
      to: "arc",
      burnTxHash: "0xburn",
      signer: arcSigner,
    } satisfies CompleteMintParams;

    const stellarToSolana = {
      from: "stellar",
      to: "solana",
      burnTxHash: "0xburn",
      signer: solanaSigner,
    } satisfies CompleteMintParams;

    const solanaToArc = {
      from: "solana",
      to: "arc",
      burnTxHash: "0xburn",
      signer: arcSigner,
    } satisfies CompleteMintParams;

    const solanaToStellar = {
      from: "solana",
      to: "stellar",
      burnTxHash: "0xburn",
      signer: keypairSigner,
    } satisfies CompleteMintParams;

    expect([
      arcToStellar.to,
      arcToSolana.to,
      stellarToArc.to,
      stellarToSolana.to,
      solanaToArc.to,
      solanaToStellar.to,
    ]).toEqual(["stellar", "solana", "arc", "solana", "arc", "stellar"]);
  });

  it("rejects same-chain completeMint directions", () => {
    // @ts-expect-error Solana to Solana is not a valid completeMint direction
    const same: CompleteMintParams = {
      from: "solana",
      to: "solana",
      burnTxHash: "0xburn",
      signer: solanaSigner,
    };

    expect(same.to).toBe("solana");
  });

  it("rejects a wrong-chain signer for a Stellar mint", () => {
    // @ts-expect-error the mint runs on Stellar, so the signer must be a StellarSigner
    const wrongArc: CompleteMintParams = {
      from: "arc",
      to: "stellar",
      burnTxHash: "0xburn",
      signer: arcSigner,
    };

    // @ts-expect-error the mint runs on Stellar, so the signer must be a StellarSigner
    const wrongSolana: CompleteMintParams = {
      from: "solana",
      to: "stellar",
      burnTxHash: "0xburn",
      signer: solanaSigner,
    };

    expect([wrongArc.to, wrongSolana.to]).toEqual(["stellar", "stellar"]);
  });

  it("rejects a wrong-chain signer for an Arc mint", () => {
    // @ts-expect-error the mint runs on Arc, so the signer must be an ArcSigner
    const wrongStellar: CompleteMintParams = {
      from: "stellar",
      to: "arc",
      burnTxHash: "0xburn",
      signer: keypairSigner,
    };

    // @ts-expect-error the mint runs on Arc, so the signer must be an ArcSigner
    const wrongSolana: CompleteMintParams = {
      from: "solana",
      to: "arc",
      burnTxHash: "0xburn",
      signer: solanaSigner,
    };

    expect([wrongStellar.to, wrongSolana.to]).toEqual(["arc", "arc"]);
  });

  it("rejects a wrong-chain signer for a Solana mint", () => {
    // @ts-expect-error the mint runs on Solana, so the signer must be a SolanaSigner
    const wrongArc: CompleteMintParams = {
      from: "arc",
      to: "solana",
      burnTxHash: "0xburn",
      signer: arcSigner,
    };

    // @ts-expect-error the mint runs on Solana, so the signer must be a SolanaSigner
    const wrongStellar: CompleteMintParams = {
      from: "stellar",
      to: "solana",
      burnTxHash: "0xburn",
      signer: keypairSigner,
    };

    expect([wrongArc.to, wrongStellar.to]).toEqual(["solana", "solana"]);
  });
});

describe("estimateFee and resolveBurn params", () => {
  it("accepts Solana in ChainId, EstimateFeeParams, and ResolveBurnParams", () => {
    const chains: ChainId[] = ["arc", "stellar", "solana"];
    const feeParams = {
      from: "solana",
      to: "arc",
      amount: "10",
      speed: "fast",
    } satisfies EstimateFeeParams;
    const resolveParams = {
      from: "solana",
      burnTxHash: "5sig",
    } satisfies ResolveBurnParams;

    expect([chains.length, feeParams.from, resolveParams.from]).toEqual([
      3,
      "solana",
      "solana",
    ]);
  });
});

describe("runtime event subscription types", () => {
  it("accepts known event names and rejects unknown ones", () => {
    const runtime = createSettlementRuntime(new MemoryTransferStore());

    runtime.on("transfer.minted", (event) => {
      expect(event.type).toBeTypeOf("string");
      expect(event.data.idempotencyKey).toBeTypeOf("string");
    });
    runtime.once("transfer.updated", () => {});
    runtime.off("transfer.pending", () => {});

    // @ts-expect-error unknown event names are rejected by the typed emitter
    runtime.on("transfer.unknown", () => {});

    expect(runtime.on).toBeTypeOf("function");
  });
});

describe("simulateTransfer params", () => {
  it("accepts TransferParams directly and also allows omitting signer", () => {
    const fullTransfer: TransferParams = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "fast",
      signer: arcSigner,
      options: { destinationSigner: keypairSigner },
    };
    const fromTransfer: SimulateTransferParams = fullTransfer;
    const withoutSigner: SimulateTransferParams = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      sourceAddress: EVM_ACCOUNT,
    };

    expect([fromTransfer.from, withoutSigner.from]).toEqual(["arc", "arc"]);
  });

  it("rejects a mismatched signer on simulateTransfer", () => {
    // @ts-expect-error an Arc-sourced simulation cannot use a StellarSigner
    const wrong: SimulateTransferParams = {
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: STELLAR_ACCOUNT,
      speed: "standard",
      signer: keypairSigner,
    };

    expect(wrong.from).toBe("arc");
  });
});
