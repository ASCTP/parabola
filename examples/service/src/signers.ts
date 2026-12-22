import {
  Keypair,
  arcMainnetChain,
  arcTestnetChain,
  type ArcSigner,
  type Network,
  type StellarSigner,
} from "@asctp/parabola";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { requireSecret, type SecretProvider } from "./secrets.js";

export interface SignerNames {
  arc: string;
  stellar: string;
}

const DEFAULT_SIGNER_NAMES: SignerNames = {
  arc: "ARC_PRIVATE_KEY",
  stellar: "STELLAR_SECRET_KEY",
};

function arcPrivateKey(value: string): `0x${string}` {
  const normalized = value.startsWith("0x") ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new Error("Arc private key must be a 32-byte hex string");
  }
  return normalized as `0x${string}`;
}

export function arcSignerFromPrivateKey(
  privateKey: string,
  network: Network,
): ArcSigner {
  const account = privateKeyToAccount(arcPrivateKey(privateKey));
  return {
    walletClient: createWalletClient({
      account,
      chain: network === "mainnet" ? arcMainnetChain : arcTestnetChain,
      transport: http(),
    }),
  };
}

export function stellarSignerFromSecret(secret: string): StellarSigner {
  const keypair = Keypair.fromSecret(secret);
  return { publicKey: keypair.publicKey(), keypair };
}

export class SecretBackedSigners {
  private readonly names: SignerNames;
  private arcPromise?: Promise<ArcSigner>;
  private stellarPromise?: Promise<StellarSigner>;

  constructor(
    private readonly secrets: SecretProvider,
    private readonly network: Network,
    names: Partial<SignerNames> = {},
  ) {
    this.names = { ...DEFAULT_SIGNER_NAMES, ...names };
  }

  arc(): Promise<ArcSigner> {
    this.arcPromise ??= requireSecret(this.secrets, this.names.arc).then(
      (value) => arcSignerFromPrivateKey(value, this.network),
    );
    return this.arcPromise;
  }

  stellar(): Promise<StellarSigner> {
    this.stellarPromise ??= requireSecret(
      this.secrets,
      this.names.stellar,
    ).then((value) => stellarSignerFromSecret(value));
    return this.stellarPromise;
  }
}
