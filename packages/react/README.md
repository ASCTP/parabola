# @asctp/parabola-react

React state machines and hooks for estimating, starting, tracking, and completing USDC transfers with `@asctp/parabola`.

## Installation

```bash
pnpm add @asctp/parabola @asctp/parabola-react react
```

## Features

- Typed discriminated-union state machine (`idle`, `signing`, `burning`, `attesting`, `minting`, `success`, `pending`, `error`) via `transferHookReducer`.
- `AbortSignal`-aware query runner (`runCancellableQuery`) safe under React StrictMode and component unmount.
- `ArcSigner` from a wagmi wallet client (`arcSignerFromWagmi`, `useArcSigner`) with chain switching and account checks before every signature.
- Zero runtime dependencies; `react` and `@asctp/parabola` are peer dependencies.

## wagmi

`useArcSigner` turns the wallet client from wagmi into an `ArcSigner`, or says why there is none (`not_connected` or `no_account`). wagmi is not a dependency of this package; any viem wallet client works.

```tsx
import { transfer } from "@asctp/parabola";
import { useArcSigner } from "@asctp/parabola-react";
import { useWalletClient } from "wagmi";

function SendButton({ recipient }: { recipient: string }) {
  const { data: walletClient } = useWalletClient();
  const arc = useArcSigner(walletClient, { network: "testnet" });

  if (arc.status === "unavailable") {
    return <p>Connect a wallet ({arc.reason})</p>;
  }
  return (
    <button
      onClick={() =>
        transfer({
          from: "arc",
          to: "stellar",
          amount: "10",
          recipient,
          signer: arc.signer,
          network: "testnet",
        })
      }
    >
      Send
    </button>
  );
}
```

Outside React, call `arcSignerFromWagmi(client, { network })` with the result of `getWalletClient(config)`.

Pass the same `network` to the signer and to `transfer()`. Both default to `"mainnet"`. Call `useWalletClient()` without a `chainId`, because wagmi returns no client while the wallet is on a different chain from the one requested.

Before every signature the signer:

1. Switches the wallet to Arc if it is on another chain, adding Arc from the SDK's configuration when the wallet does not know it.
2. Asks the wallet for its selected account and stops if it is not the account the signer was created for. The account is read again each time, never reused from an earlier signature.

These checks cover the client's signing methods and signing calls made through `request`. Clients derived with `walletClient.extend()` and viem's `walletClient.token` actions are not covered.

A failed check throws an `ArcSignerError` before anything is signed:

| `code` | Meaning |
| --- | --- |
| `ARC_CHAIN_SWITCH_REJECTED` | The user declined to switch to or add Arc |
| `ARC_CHAIN_SWITCH_FAILED` | The wallet could not switch, or stayed on another chain |
| `ARC_CHAIN_MISMATCH` | The signer and the transfer use different networks |
| `ARC_ACCOUNT_CHANGED` | The selected account is not the one the signer was created for |
| `ARC_ACCOUNT_MISSING` | The wallet exposes no account |

If this happens on the mint, after the burn has succeeded, `transfer()` throws a `TransferError` with the `burnTxHash` instead. Finish the transfer with `completeMint()`.
