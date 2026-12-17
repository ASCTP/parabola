import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  StellarSignerError,
  stellarSignerFromKit,
  type StellarWalletsKitLike,
} from "../src/index.js";
import {
  burnUsdcOnStellar,
  mintAndForwardOnStellar,
} from "../src/chains/stellar.js";
import { stellarAddressToBytes32 } from "../src/utils/encoding.js";

const keypair = Keypair.random();
const address = keypair.publicKey();

function buildTransaction(passphrase: string, sequence = "1"): Transaction {
  return new TransactionBuilder(new Account(address, sequence), {
    fee: BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({
        destination: address,
        asset: Asset.native(),
        amount: "1",
      }),
    )
    .setTimeout(30)
    .build();
}

function signWith(
  xdr: string,
  passphrase: string,
  signer: Keypair = keypair,
): string {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase);
  tx.sign(signer);
  return tx.toXDR();
}

interface FakeKit extends StellarWalletsKitLike {
  calls: Array<{
    xdr: string;
    options: { networkPassphrase: string; address: string };
  }>;
}

function fakeKit(
  handler: (
    xdr: string,
    options: { networkPassphrase: string; address: string },
  ) =>
    | Promise<string | { signedTxXdr: string }>
    | string
    | { signedTxXdr: string },
): FakeKit {
  const calls: FakeKit["calls"] = [];
  return {
    calls,
    async signTransaction(xdr, options) {
      calls.push({ xdr, options });
      return handler(xdr, options);
    },
  };
}

function verifyFirstSignature(
  tx: Transaction | FeeBumpTransaction,
  signer: Keypair,
): boolean {
  const signature = tx.signatures[0];
  return (
    signature !== undefined && signer.verify(tx.hash(), signature.signature)
  );
}

async function expectSignerError(
  promise: Promise<unknown>,
  code: string,
): Promise<StellarSignerError> {
  const error = await promise.then(
    () => {
      throw new Error("expected signing to fail");
    },
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(StellarSignerError);
  expect((error as StellarSignerError).code).toBe(code);
  return error as StellarSignerError;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("stellarSignerFromKit", () => {
  it("calls the kit with the network passphrase and address and accepts an object response", async () => {
    const kit = fakeKit((xdr, { networkPassphrase }) => ({
      signedTxXdr: signWith(xdr, networkPassphrase),
    }));
    const signer = stellarSignerFromKit(kit, address);
    const unsigned = buildTransaction(Networks.TESTNET).toXDR();

    expect(signer.publicKey).toBe(address);
    const signed = await signer.signTransaction(unsigned, Networks.TESTNET);

    expect(kit.calls).toEqual([
      {
        xdr: unsigned,
        options: { networkPassphrase: Networks.TESTNET, address },
      },
    ]);
    const parsed = TransactionBuilder.fromXDR(signed, Networks.TESTNET);
    expect(parsed.signatures).toHaveLength(1);
    expect(verifyFirstSignature(parsed, keypair)).toBe(true);
  });

  it("accepts the bare XDR string older kit versions return", async () => {
    const kit = fakeKit((xdr, { networkPassphrase }) =>
      signWith(xdr, networkPassphrase),
    );
    const signer = stellarSignerFromKit(kit, address);
    const signed = await signer.signTransaction(
      buildTransaction(Networks.PUBLIC).toXDR(),
      Networks.PUBLIC,
    );

    expect(signed).toMatch(/^AAAA/);
  });

  it("maps user rejection to USER_REJECTED", async () => {
    const kit = fakeKit(() => {
      throw new Error("The user rejected this request");
    });
    const signer = stellarSignerFromKit(kit, address);
    const error = await expectSignerError(
      signer.signTransaction(
        buildTransaction(Networks.TESTNET).toXDR(),
        Networks.TESTNET,
      ),
      "USER_REJECTED",
    );
    expect(error.cause).toBeInstanceOf(Error);
  });

  it("maps a locked wallet to WALLET_LOCKED", async () => {
    const kit = fakeKit(() => {
      throw new Error("Wallet is locked");
    });
    const signer = stellarSignerFromKit(kit, address);
    await expectSignerError(
      signer.signTransaction(
        buildTransaction(Networks.TESTNET).toXDR(),
        Networks.TESTNET,
      ),
      "WALLET_LOCKED",
    );
  });

  it("maps an unsupported network to UNSUPPORTED_NETWORK", async () => {
    const kit = fakeKit(() => {
      throw new Error("Unsupported network: mainnet");
    });
    const signer = stellarSignerFromKit(kit, address);
    await expectSignerError(
      signer.signTransaction(
        buildTransaction(Networks.PUBLIC).toXDR(),
        Networks.PUBLIC,
      ),
      "UNSUPPORTED_NETWORK",
    );
  });

  it("maps non-Error kit failures to a typed error", async () => {
    const stringKit = fakeKit(() => {
      throw "extension unavailable";
    });
    await expectSignerError(
      stellarSignerFromKit(stringKit, address).signTransaction(
        buildTransaction(Networks.TESTNET).toXDR(),
        Networks.TESTNET,
      ),
      "SIGNING_FAILED",
    );

    const objectKit = fakeKit(() => {
      throw { message: "something else went wrong" };
    });
    const error = await expectSignerError(
      stellarSignerFromKit(objectKit, address).signTransaction(
        buildTransaction(Networks.TESTNET).toXDR(),
        Networks.TESTNET,
      ),
      "SIGNING_FAILED",
    );
    expect(error.message).toContain("something else went wrong");
  });

  it("passes through a StellarSignerError thrown by the kit", async () => {
    const kit = fakeKit(() => {
      throw new StellarSignerError("custom", "USER_REJECTED");
    });
    const error = await expectSignerError(
      stellarSignerFromKit(kit, address).signTransaction(
        buildTransaction(Networks.TESTNET).toXDR(),
        Networks.TESTNET,
      ),
      "USER_REJECTED",
    );
    expect(error.message).toBe("custom");
  });

  it("rejects a modified transaction with MODIFIED_TRANSACTION", async () => {
    const original = buildTransaction(Networks.TESTNET, "1");
    const modified = buildTransaction(Networks.TESTNET, "2");
    const kit = fakeKit((_xdr, { networkPassphrase }) =>
      signWith(modified.toXDR(), networkPassphrase),
    );
    const signer = stellarSignerFromKit(kit, address);

    await expectSignerError(
      signer.signTransaction(original.toXDR(), Networks.TESTNET),
      "MODIFIED_TRANSACTION",
    );
  });

  it("rejects a transaction signed for the wrong network with NETWORK_MISMATCH", async () => {
    const kit = fakeKit((xdr) => signWith(xdr, Networks.TESTNET));
    const signer = stellarSignerFromKit(kit, address);

    await expectSignerError(
      signer.signTransaction(
        buildTransaction(Networks.PUBLIC).toXDR(),
        Networks.PUBLIC,
      ),
      "NETWORK_MISMATCH",
    );
  });

  it("rejects an envelope signed by a different key with INVALID_SIGNATURE", async () => {
    const other = Keypair.random();
    const kit = fakeKit((xdr, { networkPassphrase }) =>
      signWith(xdr, networkPassphrase, other),
    );
    const signer = stellarSignerFromKit(kit, address);

    await expectSignerError(
      signer.signTransaction(
        buildTransaction(Networks.TESTNET).toXDR(),
        Networks.TESTNET,
      ),
      "INVALID_SIGNATURE",
    );
  });

  it("rejects an unsigned envelope with UNSIGNED_TRANSACTION", async () => {
    const unsigned = buildTransaction(Networks.TESTNET).toXDR();
    const kit = fakeKit(() => ({ signedTxXdr: unsigned }));
    const signer = stellarSignerFromKit(kit, address);

    await expectSignerError(
      signer.signTransaction(unsigned, Networks.TESTNET),
      "UNSIGNED_TRANSACTION",
    );
  });

  it("rejects a missing or unreadable response with INVALID_RESPONSE", async () => {
    const unsigned = buildTransaction(Networks.TESTNET).toXDR();

    const missing = fakeKit(() => ({}) as unknown as string);
    await expectSignerError(
      stellarSignerFromKit(missing, address).signTransaction(
        unsigned,
        Networks.TESTNET,
      ),
      "INVALID_RESPONSE",
    );

    const garbage = fakeKit(() => "not-xdr");
    await expectSignerError(
      stellarSignerFromKit(garbage, address).signTransaction(
        unsigned,
        Networks.TESTNET,
      ),
      "INVALID_RESPONSE",
    );
  });

  it("rejects an invalid Stellar address with INVALID_ADDRESS", () => {
    const kit = fakeKit((xdr) => xdr);
    expect(() => stellarSignerFromKit(kit, "not-an-address")).toThrow(
      StellarSignerError,
    );
    try {
      stellarSignerFromKit(kit, "not-an-address");
    } catch (error) {
      expect((error as StellarSignerError).code).toBe("INVALID_ADDRESS");
    }
  });
});

describe("signer from kit with SDK transfer functions", () => {
  const FAKE_HASH = "b".repeat(64);

  function mockSorobanRpc() {
    vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(
      new Account(address, "1"),
    );
    vi.spyOn(rpc.Server.prototype, "prepareTransaction").mockImplementation(
      async (tx) => tx as never,
    );
    const send = vi
      .spyOn(rpc.Server.prototype, "sendTransaction")
      .mockResolvedValue({ status: "PENDING", hash: FAKE_HASH } as never);
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue({
      status: "SUCCESS",
    } as never);
    return send;
  }

  function signingKit(): FakeKit {
    return fakeKit((xdr, { networkPassphrase }) => ({
      signedTxXdr: signWith(xdr, networkPassphrase),
    }));
  }

  it("signs deposit_for_burn submitted by burnUsdcOnStellar", async () => {
    const send = mockSorobanRpc();
    const signer = stellarSignerFromKit(signingKit(), address);

    const hash = await burnUsdcOnStellar({
      amountRaw: 10_000_000n,
      destinationDomain: 26,
      mintRecipientBytes32: stellarAddressToBytes32(
        Keypair.random().publicKey(),
      ),
      maxFeeRaw: 1000n,
      minFinalityThreshold: 2000,
      signer,
      network: "testnet",
    });

    expect(hash).toBe(FAKE_HASH);
    const submitted = send.mock.calls[0]?.[0] as Transaction;
    expect(submitted.signatures).toHaveLength(1);
    expect(verifyFirstSignature(submitted, keypair)).toBe(true);
  });

  it("signs mint_and_forward submitted by mintAndForwardOnStellar", async () => {
    const send = mockSorobanRpc();
    const signer = stellarSignerFromKit(signingKit(), address);

    const hash = await mintAndForwardOnStellar({
      message: "0x1234",
      attestation: "0xabcd",
      signer,
      network: "testnet",
    });

    expect(hash).toBe(FAKE_HASH);
    const submitted = send.mock.calls[0]?.[0] as Transaction;
    expect(submitted.signatures).toHaveLength(1);
    expect(verifyFirstSignature(submitted, keypair)).toBe(true);
  });
});
