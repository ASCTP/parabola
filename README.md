# Parabola

Parabola is settlement infrastructure for native USDC across chains, built on Circle's CCTP V2.
It begins with the Arc&harr;Stellar corridor and ships as a platform: an SDK, a durable
execution runtime, chain-event indexing, an operator CLI and HTTP API, provider conformance
tooling, and signed webhook delivery with endpoint management and replay. Full documentation is at [useparabola.vercel.app/docs](https://useparabola.vercel.app/docs/).

The SDK is a TypeScript library for moving native USDC between Circle's Arc network and Stellar
using CCTP V2. It exists because Stellar is the odd one out in Circle's CCTP ecosystem: inbound
transfers must route through a `CctpForwarder` contract instead of minting directly, Stellar
addresses use a different encoding than every other CCTP chain, and Stellar's USDC has different
decimal precision than Arc's. Parabola handles all of that internally so a developer calls one
`transfer()` function instead of hand-rolling the burn-attest-mint flow across two chains with
different data models.

## Installation

```bash
npm install @asctp/parabola
```

Parabola declares `@stellar/stellar-sdk@^17.4.0` and `viem@^2.21.0` as dependencies. You only need to think about the Stellar one: constructing a `StellarSigner` from a `Keypair` means naming that type in your own code, so import it from Parabola rather than installing a second copy.

```typescript
import { Keypair } from "@asctp/parabola";
```

Two copies of `@stellar/stellar-sdk` at different versions produce structurally similar but distinct `Keypair` types. TypeScript will not reconcile them, and the mismatch surfaces only in the signing path at runtime.

## Creating a new project

`create-parabola-app` scaffolds a working Parabola project from a template:

```bash
npx create-parabola-app my-app --template backend --store file --network testnet
```

Interactive mode prompts for the template (`backend`, `next`, `worker`), store (`file`, `postgres`), and network (`testnet`, `mainnet`). Pass `--template`, `--store`, and `--network` (plus `--yes`) to run without prompts. Generated projects include a configuration file, `.env.example` with no secrets, a `Dockerfile`, scripts, tests, and a README, and default to testnet.

## Choosing a network

Every entry point (`transfer`, `simulateTransfer`, `estimateFee`, `completeMint`, `checkStellarRecipientReady`) accepts an optional `network` parameter: `"mainnet"` or `"testnet"`. It defaults to `"mainnet"`.

Mainnet moves real USDC and spends real Arc gas on every transfer. A caller that does not pass `network` transacts on mainnet. Pass `network: "testnet"` to run against Arc and Stellar testnet with faucet funds (fund via [faucet.circle.com](https://faucet.circle.com)) during development.

```typescript
// Development against testnet, no real funds
const result = await transfer({ /* ... */, network: "testnet" });

// Production, moves real USDC (this is the default when network is omitted)
const result = await transfer({ /* ... */, network: "mainnet" });
```

The network selects the contract addresses, RPC endpoints, and Circle Iris environment used internally. Both examples below pass `network: "mainnet"` explicitly; drop it and the behavior is identical.

The Stellar Soroban RPC defaults to `https://mainnet.sorobanrpc.com` on mainnet and `https://soroban-testnet.stellar.org` on testnet. Override it per call with `options.stellarRpcUrl` (recommended on mainnet, where a dedicated or paid RPC is more reliable than the public default). `options.arcRpcUrl` does the same for the Arc endpoint Parabola uses to read transaction receipts; it does not replace the signer's own transport, which is what broadcasts.

Reads are retried when they fail in a way a later attempt can fix: a dropped connection, a 408, a 429 or a 5xx. That covers the Iris fee quote and attestation read, balance, allowance and recipient checks, and the account and status reads around each send. A 4xx or a contract error is an answer and is returned at once. The wait doubles from `baseDelayMs` with jitter, honours `Retry-After` up to `maxDelayMs`, and stops at `maxAttempts` or once a wait would end past `totalTimeoutMs`. Sends are never retried, because a send that timed out may have landed. Override the defaults per transfer, or pass `false` to turn retries off:

```typescript
await transfer({
  /* ... */
  options: {
    retry: { maxAttempts: 5, baseDelayMs: 250, maxDelayMs: 5_000, totalTimeoutMs: 60_000 },
  },
});
```

Attestation polling already waits out Iris failures on its own interval and is not changed by `retry`. If a Stellar status read keeps failing after a send, the transfer stops with `SubmissionTimeoutError` carrying the hash instead of a bare error.

If you are wiring this into a long-running service, default your own configuration to testnet and make mainnet an explicit opt-in, then reject any request whose `network` disagrees with it. The mainnet default is convenient for a script and is the wrong failure mode for a process holding a funded key.

## Arc to Stellar

```typescript
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Keypair } from "@stellar/stellar-sdk";
import { transfer, arcMainnetChain, type ArcSigner, type StellarSigner } from "@asctp/parabola";

const arcAccount = privateKeyToAccount(process.env.ARC_PRIVATE_KEY as `0x${string}`);
const arcSigner: ArcSigner = {
  walletClient: createWalletClient({
    account: arcAccount,
    chain: arcMainnetChain,
    transport: http(),
  }),
};

const stellarKeypair = Keypair.fromSecret(process.env.STELLAR_SECRET_KEY!);
const destinationSigner: StellarSigner = {
  publicKey: stellarKeypair.publicKey(),
  keypair: stellarKeypair,
};

const result = await transfer({
  from: "arc",
  to: "stellar",
  amount: "10.50",
  recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
  speed: "fast",
  signer: arcSigner,
  network: "mainnet",
  options: {
    maxFee: "0.05",
    destinationSigner,
  },
});

console.log(result);
// {
//   status: "success",
//   transferMode: "fast",
//   burnTxHash: "0x...",
//   attestationHash: "0x...",
//   mintTxHash: "...",
//   fee: "0.013",
//   durationMs: 14832
// }
```

See [`examples/arc-to-stellar.ts`](examples/arc-to-stellar.ts) for the full working file.

## Stellar to Arc

```typescript
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Keypair } from "@stellar/stellar-sdk";
import { transfer, arcMainnetChain, type ArcSigner, type StellarSigner } from "@asctp/parabola";

const stellarKeypair = Keypair.fromSecret(process.env.STELLAR_SECRET_KEY!);
const stellarSigner: StellarSigner = {
  publicKey: stellarKeypair.publicKey(),
  keypair: stellarKeypair,
};

const arcAccount = privateKeyToAccount(process.env.ARC_PRIVATE_KEY as `0x${string}`);
const destinationSigner: ArcSigner = {
  walletClient: createWalletClient({
    account: arcAccount,
    chain: arcMainnetChain,
    transport: http(),
  }),
};

const result = await transfer({
  from: "stellar",
  to: "arc",
  amount: "25.00",
  recipient: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  speed: "standard",
  signer: stellarSigner,
  network: "mainnet",
  options: { destinationSigner },
});

console.log(result);
```

See [`examples/stellar-to-arc.ts`](examples/stellar-to-arc.ts) for the full working file.

## Signing with Stellar Wallets Kit

If your app lets users pick a Stellar wallet, pass the Stellar Wallets Kit instance to `stellarSignerFromKit(kit, address)`. The kit is typed structurally, so Parabola does not depend on the kit package:

```typescript
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit";
import { transfer, stellarSignerFromKit, StellarSignerError } from "@asctp/parabola";

const kit = new StellarWalletsKit({ network: "TESTNET", selectedWalletId: "freighter" });
const address = (await kit.getAddress()).address;
const signer = stellarSignerFromKit(kit, address);

try {
  await transfer({
    from: "stellar",
    to: "arc",
    amount: "25.00",
    recipient: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    speed: "standard",
    signer,
    network: "testnet",
  });
} catch (err) {
  if (err instanceof StellarSignerError && err.code === "USER_REJECTED") {
    // the user declined in the wallet
  }
  throw err;
}
```

On every signature the kit is called with the SDK's network passphrase and the address. The returned envelope must be the same transaction hash that was sent and carry a signature from that address for that network, so a wallet or extension that swaps or edits the transaction is rejected with `StellarSignerError` code `MODIFIED_TRANSACTION` instead of submitting something the caller did not build. User rejection, a locked wallet and an unsupported network map to `USER_REJECTED`, `WALLET_LOCKED` and `UNSUPPORTED_NETWORK`; signing for a different network maps to `NETWORK_MISMATCH`. See [`demos/wallet-transfer-demo/src/hooks/useStellarSigner.ts`](demos/wallet-transfer-demo/src/hooks/useStellarSigner.ts) for a React hook wrapper.

## Fee estimation

```typescript
import { estimateFee } from "@asctp/parabola";

const estimate = await estimateFee({
  from: "arc",
  to: "stellar",
  amount: "100",
  speed: "fast",
});

console.log(estimate);
// { protocolFee: "0.01", estimatedDurationSeconds: 15, transferMode: "fast" }
```

### What a transfer actually cost

`fee` on a record is the quote. Once a step confirms, the record's `costs` holds what was paid:

- `costs.protocolFee` is the CCTP fee the attestation executed (`feeExecuted` in the attested message), in source-chain USDC, with `burned` and `minted`. For a fast transfer, `burned - minted` is the fee. For a standard transfer it is `0`.
- `costs.networkFees` has one entry per burn and mint transaction, in that chain's fee asset. Arc entries are USDC at 18 decimals from the receipt's `gasUsed × effectiveGasPrice`. Stellar entries are XLM from `getTransaction`'s `feeCharged`, with the Soroban `resourceFee` parts.

The default dependencies read these over RPC (`rpcCostReader`). Custom dependencies get costs by passing `costs: CostReader`. Without one, records carry no `costs`. Records written before schema version 3 have no `costs`. Pass `costs` to `reconcileTransfer()` to fill fees for evidence it applies, and call `recordTransferCostMetrics(metrics, record.costs)` to count them. A fee that cannot be read never fails the transfer. The component is left out instead.

## Pre-flight simulation (`simulateTransfer`)

`simulateTransfer()` runs every pre-flight check for a transfer and reports whether it will work and what it will cost, without calling any signing method or broadcasting any transaction. It accepts the same parameters as `transfer()` (or `sourceAddress` when simulating without a signer, as the CLI and HTTP API do):

```typescript
import { simulateTransfer } from "@asctp/parabola";

const report = await simulateTransfer({
  from: "arc",
  to: "stellar",
  amount: "10.50",
  recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
  speed: "fast",
  network: "testnet",
  signer: arcSigner,
  options: { maxFee: "0.05", destinationSigner },
});
```

### Report shape

| Field | Type | Meaning |
| --- | --- | --- |
| `ok` | `boolean` | `true` when no check has status `"fail"`. `"unknown"` checks do not mark `ok` false. |
| `from` | `"arc" \| "stellar"` | Source chain |
| `to` | `"arc" \| "stellar"` | Destination chain |
| `network` | `"mainnet" \| "testnet"` | Target deployment |
| `amount` | `string` | Requested whole-USDC transfer amount |
| `recipient` | `string` | Destination recipient address |
| `transferMode` | `"fast" \| "standard" \| null` | Resolved mode after applying `maxFee` and `maxWait` fallback, or `null` when unknown |
| `fee` | `string \| null` | Quoted protocol fee in whole USDC (`"0"` for standard), or `null` when unknown |
| `minFinalityThreshold` | `number \| null` | CCTP finality threshold (`1000` for fast, `2000` for standard), or `null` when unknown |
| `approvalNeeded` | `boolean \| null` | Whether an on-chain USDC `approve` transaction will be needed before burning, or `null` when unknown |
| `singleCallCompletion` | `boolean` | `true` when a valid `options.destinationSigner` is supplied so `transfer()` can finish minting in one call |
| `checks` | `SimulationCheck[]` | Ordered list of `{ name, status, reason }` entries |

Each entry in `checks` yields `"pass"`, `"fail"`, or `"unknown"` (used when the check cannot be performed with the supplied options, such as `source_balance` when neither `signer` nor `sourceAddress` was given) with a human-readable `reason`:

| Check name | What it checks |
| --- | --- |
| `route` | Source and destination chains differ and both adapters are registered |
| `iris` | Circle Iris API reachability for `network` |
| `fee` | Amount and `maxFee` validity, fast-fee quote, and finality mode fallback |
| `source_balance` | Source USDC balance against `amount + fee` |
| `allowance` | Source USDC allowance for the CCTP messenger and whether approval is needed |
| `destination_recipient` | Recipient address validity and destination readiness (account existence and USDC trustline on Stellar) |
| `destination_signer` | Whether a valid `options.destinationSigner` is present for single-call completion |

## How it works

Every transfer follows CCTP V2's burn-attest-mint flow:

1. **Burn.** Parabola calls `depositForBurn` (or, when the destination is Stellar, `depositForBurnWithHook`) on the source chain, locking the USDC out of circulation there.
2. **Attest.** Circle's Iris service observes the burn and, once the source chain reaches the required finality threshold, signs an attestation. Parabola polls Iris for you (`pollInterval`/`pollTimeout` are configurable) instead of you writing that loop yourself.
3. **Mint.** Parabola submits the attested message to the destination chain: `receiveMessage` on Arc, or, for Stellar, `mint_and_forward` on Circle's `CctpForwarder` contract, which mints to itself and then forwards to the real recipient. Direct minting to a Stellar address is not supported by CCTP, which is why the forwarder step exists.

Along the way, Parabola also:

- Translates Stellar `G...`/`C...` addresses into the 32-byte format CCTP messages require, and encodes the forward-recipient hook Stellar-bound transfers need.
- Converts between Stellar USDC's 7-decimal precision and Arc USDC's 6-decimal precision, so you always work in human-readable amounts like `"10.50"`. See [Amounts and decimals](#amounts-and-decimals).
- Picks Standard or Fast transfer based on `speed`, quotes the Fast fee from Circle's fees endpoint first, and falls back to Standard automatically if the quoted fee exceeds `maxFee`.

### Completing the mint: `destinationSigner` and `completeMint`

`receiveMessage` and `mint_and_forward` are permissionless CCTP calls, but submitting them still costs gas natively on the destination chain, and Parabola never holds keys on your behalf. Pass `options.destinationSigner` with a signer for the *destination* chain to have Parabola submit that step automatically as part of the single `transfer()` call. The direction decides the type: an Arc-to-Stellar transfer takes a `StellarSigner` here and a Stellar-to-Arc transfer takes an `ArcSigner`, so naming the wrong chain fails to typecheck instead of failing after the burn.

If you omit `destinationSigner` (for example, your backend only holds the source chain's key at call time), `transfer()` performs the burn and attestation polling and returns `status: "pending"` with `mintTxHash: ""`. Finish the transfer later, from wherever the destination key lives, with `completeMint()`:

```typescript
import { completeMint } from "@asctp/parabola";

const { mintTxHash, attestationHash } = await completeMint({
  from: "arc",
  to: "stellar",
  burnTxHash: result.burnTxHash,
  signer: destinationSigner, // a StellarSigner, since "to" is Stellar
});
```

`completeMint` takes the same polling and RPC knobs as `transfer`, under `options`:

```typescript
await completeMint({
  from: "arc",
  to: "stellar",
  burnTxHash,
  signer: destinationSigner,
  options: {
    pollInterval: 3000,   // ms between Iris polls, default 3000
    pollTimeout: 30_000,  // ms before polling gives up, default 300000
    stellarRpcUrl: process.env.STELLAR_RPC_URL,
    arcRpcUrl: process.env.ARC_RPC_URL,
  },
});
```

`pollInterval`, `pollTimeout`, `stellarRpcUrl` and `arcRpcUrl` are also accepted at the top level for compatibility with earlier releases. When both shapes are present, `options` wins.

## Checking a Stellar recipient before you transfer

A Stellar account doesn't exist on-ledger until it's funded with the minimum XLM reserve, and it can't hold USDC until it also has a USDC trustline. When the destination of a transfer is Stellar, `transfer()` checks both automatically before submitting anything on the source chain, and throws a clear error up front if the recipient isn't ready instead of letting the burn go through and only failing later at the mint step, with the USDC then stuck at the `CctpForwarder` contract.

`completeMint()` performs the same check before it submits, which matters when the burn came from somewhere other than your own `transfer()` call. It does not take the recipient as an argument. It reads the account the mint will actually pay out of the burn message's forward hook, so the check cannot disagree with the destination.

You can also run this check yourself ahead of time, for example to validate a recipient address in a form before a user submits a transfer:

```typescript
import { checkStellarRecipientReady } from "@asctp/parabola";

const status = await checkStellarRecipientReady("GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI");
console.log(status);
// { exists: true, hasTrustline: true, ready: true }
```

### Helping a recipient add the USDC trustline

Parabola cannot create the trustline: only the recipient can sign for their account. `buildStellarTrustlineTransaction` builds the unsigned `changeTrust` transaction for them to sign, for the network's USDC (Circle's classic asset, whose Stellar Asset Contract is the USDC contract Parabola mints through), with the standard base fee and Parabola's transaction timeout:

- `{ status: "exists" }` when the trustline is already there: nothing to sign.
- `{ status: "needed", xdr, networkPassphrase, asset, fee }` otherwise.
- `StellarAccountNotFoundError` when the account does not exist yet (fund it with XLM first).
- `InsufficientXlmForTrustlineError` when the account cannot hold the extra 0.5 XLM reserve a trustline needs plus the fee; `shortfallXlm`, `requiredXlm` and `availableXlm` say by how much.

A complete flow in the browser, with the Freighter signer from `demos/wallet-transfer-demo/src/lib/stellarWallet.ts`:

```typescript
import { buildStellarTrustlineTransaction, checkStellarRecipientReady } from "@asctp/parabola";
import { TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { connectStellarWallet } from "./stellarWallet"; // the demo's Freighter signer

const { signer, address } = await connectStellarWallet();
const trustline = await buildStellarTrustlineTransaction(address, "testnet");

if (trustline.status === "needed") {
  const signedXdr = await signer.signTransaction!(trustline.xdr, trustline.networkPassphrase);
  const server = new rpc.Server("https://soroban-testnet.stellar.org");
  const sent = await server.sendTransaction(
    TransactionBuilder.fromXDR(signedXdr, trustline.networkPassphrase),
  );
  // Wait for sent.hash to land (server.pollTransaction), then the account can receive USDC:
}

console.log(await checkStellarRecipientReady(address, "testnet"));
// { exists: true, hasTrustline: true, ready: true }
```

## Amounts and decimals

`amount`, `maxFee`, and the `fee` on a result are all decimal strings in whole USDC, for example `"10.50"`. Parabola scales them to the source chain's USDC precision internally: 6 decimals on Arc, 7 on Stellar. You never convert units yourself.

Be careful with balances you read outside Parabola, because Arc reports the same USDC at two different scales. `arcMainnetChain.nativeCurrency.decimals` is 18, and `ARC_MAINNET.usdcDecimals` is 6, and these are not two balances in two tokens. Arc's native gas asset is USDC, and the ERC-20 contract at `ARC_MAINNET.usdc` is another view of it. A native balance of 18.99551755 USDC is the same amount as 18.995517 through the ERC-20 contract, the native figure truncated to six places. They move together when USDC is burned or received.

That distinction matters most for a balance floor. A floor expressed in the wrong scale is off by a factor of 10^12, which either disables a transfer direction outright or lets it spend down to nothing without stopping.

| What you are reading | Scale to use |
| --- | --- |
| Arc native balance (`eth_getBalance`, viem's `getBalance`) | `chain.nativeCurrency.decimals`, 18 on Arc |
| Arc USDC ERC-20 (`balanceOf`) | `ARC_MAINNET.usdcDecimals`, 6 |
| Stellar USDC balance | `STELLAR_MAINNET.usdcDecimals`, 7 |
| `TransferParams.amount`, `maxFee`, `FeeEstimate.protocolFee` | Whole USDC, e.g. `"10.50"` |

Prefer reading the scale off the chain object rather than hardcoding it. `decimalsForChain(chain)` resolves the USDC scale for either chain and is the same function `transfer()` uses to interpret `amount`.

## Completing a burn you did not create

`completeMint()` does not need the burn to have come from your own `transfer()` call, and it keeps no record of burns, so it does not check that it did. This is the shape a relayer needs: a caller hands you a `burnTxHash` for a burn produced elsewhere, and you submit the mint on the destination chain.

Before spending anything, read back what the burn committed to:

```typescript
import { resolveBurn } from "@asctp/parabola";

const burn = await resolveBurn({ from: "arc", burnTxHash });
// burn.forwardRecipient is the Stellar account the mint will pay
// burn.amountRaw is in the source chain's USDC subunits (10^6 on Arc)
// burn.attestation is null while Circle is still signing
```

`resolveBurn` returns as soon as Iris has indexed the burn, which is before Circle has signed the attestation, so `attestation` being `null` while `forwardRecipient` is populated is the normal state during the first seconds after a burn. `resolveBurn` throws `AttestationNotReadyError` if Iris has not indexed the burn at all yet.

For a service that must answer its own caller immediately, `getAttestation` performs a single non-blocking read instead of polling to a deadline. A 404 from Iris means the burn is not indexed yet, which is an ordinary early state rather than a failure.

```typescript
import { getAttestation, AttestationNotReadyError } from "@asctp/parabola";

try {
  const message = await getAttestation({ sourceDomain: 26, transactionHash: burnTxHash, useSandbox: false });
  // message.status === "complete" once Circle has signed
} catch (err) {
  if (err instanceof AttestationNotReadyError) {
    // not indexed yet: answer 409 and let the caller come back
  }
  throw err;
}
```

### Preflight already-minted check and idempotency

Before submitting `receiveMessage` on Arc or `mint_and_forward` on Stellar, the kernel checks the destination chain's `MessageTransmitterV2` used-nonce state (`usedNonces` on Arc, `is_nonce_used` on Stellar). When the nonce has already been consumed, no destination transaction is submitted and Parabola throws `AlreadyMintedError` carrying `burnTxHash` and, when found in recent destination logs/events, `mintTxHash` and `attestationHash`. Pass `options.treatAlreadyMintedAsSuccess: true` to `completeMint()` to return `{ mintTxHash, attestationHash, alreadyMinted: true }` instead of throwing.

The durable runtime still prevents concurrent races and duplicate burns via idempotency keys and leases, and automatically reconciles an already-minted preflight result to `minted`. For stateless callers, keeping a ledger keyed on `(burn hash, network)` avoids unnecessary RPC reads and guarantees you always have the historical mint transaction hash even after logs age out.

### Durable execution and indexing

For a service that needs replay-safe execution, leases, and chain-event reconciliation, use the durable runtime subpaths. The root SDK stays stateless; these layers add a store and an operation surface around the same kernel.

```typescript
import { FileTransferStore } from "@asctp/parabola/execution";
import { FileIndexerCursorStore } from "@asctp/parabola/indexer";
import { createSettlementRuntime } from "@asctp/parabola/runtime";

const store = new FileTransferStore(".parabola/transfers");
const runtime = createSettlementRuntime(store);

const { result } = await runtime.execute(params, {
  idempotencyKey: "order-123",
});

await runtime.reconcile({
  idempotencyKey: "order-123",
  evidence: { mintTxHash: "0x..." },
});

const cursors = new FileIndexerCursorStore(".parabola/cursors");
await runtime.syncArcBurns({
  network: "mainnet",
  startBlock: 1_000_000n,
  confirmations: 12,
  cursorStore: cursors,
});
```

`execute()` claims a lease, persists each kernel progress boundary, and replays a completed record for a repeated key. `reconcile()` applies externally observed burn, attestation, or mint evidence without chain I/O. `syncArcBurns()`, `syncArcMints()`, `syncStellarBurns()`, and `syncStellarMints()` advance durable cursors, verify canonical hashes, and scan only the uncovered range. `watchArcBurns()` and `watchArcMints()` subscribe to Arc `DepositForBurn` and `MessageReceived` logs over WebSocket, backfill missed ranges on reconnect with exponential backoff, suppress duplicates, and fall back to range polling on mainnet when no `wsUrl` is supplied. `createIndexerWorker()` also accepts per-stream `"poll" | "stream"` modes (`arc.mode`, `arc.burns`, `arc.mints`, `arc.wsUrl`).

`TransferParams` accepts optional `metadata` and `tags` for the durable runtime. Metadata is limited to 32 entries with keys of 1-64 characters from `A-Za-z0-9._-` and values of up to 256 printable ASCII characters. Tags are limited to 32 unique values of 1-64 characters from `A-Za-z0-9._:/-`. Values that look like private keys or secrets (Stellar secret seeds, PEM private key blocks, secret/token assignments, API keys, JWTs) are rejected with `InvalidTransferMetadataError` before the store is touched. Metadata is stored in the transfer store and sent to webhook receivers, never placed on chain. New records carry `schemaVersion: 2`; legacy plain JSON records are upgraded on read by `migrateTransferRecord()`. `store.list({ metadata, tags, search })` filters records, and `GET /transfers` accepts the same filters as `metadata.<key>=<value>`, repeated `tag=<tag>`, and `q=<search>`. The CLI exposes them as `parabola list --metadata key=value --tag label --search text`, and `--json` output includes metadata and tags.

The runtime also emits typed in-process events for each persisted phase change, completion, and failure, with the same `TransferWebhookEvent` payloads as webhooks:

```typescript
runtime.on("transfer.updated", async (event) => {
  await savePhase(event.data);
});
runtime.once("transfer.minted", async (event) => {
  await markOrderPaid(event.data.idempotencyKey);
});
runtime.off("transfer.minted", handler);
```

`on()`, `once()`, and `off()` accept only known event names. Events are delivered in order per transfer: each handler is awaited sequentially for one transfer, while different transfers run handlers in parallel. Handler exceptions and timeouts are isolated and reported through `logger` and `errorReporter` (`SettlementLogger` and `ErrorReporter`) instead of failing the transfer; pass `handlerTimeoutMs` to `createSettlementRuntime` to override the 5000 ms default. The executor, reconciler, and indexers all emit these events, so a subscription sees changes whichever runtime call made them.

The file stores coordinate workers on one host. To coordinate several hosts, run one store authority with `createStoreServer()` and point workers at it with the remote stores:

```typescript
import { createStoreServer } from "@asctp/parabola/api";
import {
  FileTransferStore,
  RemoteTransferStore,
} from "@asctp/parabola/execution";
import {
  FileIndexerCursorStore,
  RemoteIndexerCursorStore,
} from "@asctp/parabola/indexer";

const server = createStoreServer({
  transferStore: new FileTransferStore(".parabola/transfers"),
  cursorStore: new FileIndexerCursorStore(".parabola/cursors"),
  token: process.env.PARABOLA_STORE_TOKEN,
});
const address = await server.listen();

const store = new RemoteTransferStore({
  url: address.url,
  token: process.env.PARABOLA_STORE_TOKEN,
});
const cursors = new RemoteIndexerCursorStore({
  url: address.url,
  token: process.env.PARABOLA_STORE_TOKEN,
});
```

The store server centralizes record access and lease claims, so every client observes the same lease. Run one server per store authority, or wrap a shared backend with the same `TransferStore` and `IndexerCursorStore` contracts. It defaults to `127.0.0.1:8788`. See [Operational notes](#operational-notes) for how to deploy it.

The sync wrappers advance a cursor even when no candidates exist, so a transfer created after its burn block was scanned needs an explicit cursor reset or backfill.

### Approvals

Pass `approval` to hold large transfers until enough people agree. The hold happens before any chain call.

```ts
import {
  approveTransfer,
  TransferAwaitingApprovalError,
} from "@asctp/parabola/execution";

const options = {
  idempotencyKey: "payout-42",
  approval: { required: 2, minAmount: "10000", expiresInMs: 86_400_000 },
  requestedBy: "alice@example.com",
};
try {
  await runtime.execute(params, options);
} catch (err) {
  if (!(err instanceof TransferAwaitingApprovalError)) throw err;
}

await approveTransfer(store, "payout-42", { approver: "bob@example.com" });
await approveTransfer(store, "payout-42", { approver: "carol@example.com" });
await runtime.execute(params, options); // burns now
```

Approvers must be distinct and none can be the requester. One `rejectTransfer()` fails the transfer. Run `expireApprovals(store)` on a schedule to fail requests past `expiresInMs`. A retry or a decision on an expired request also fails it. Operators can use `parabola approvals list`, `parabola approvals approve <key> --approver <id>` and `parabola approvals reject <key> --approver <id> --reason <text>`.

### Transfer policies

A policy runs after the record is created and before the burn. Rules run in order and the first that denies decides. A denied transfer makes no chain call, ends `failed` with the decision in `policyDecision`, and throws `PolicyDeniedError`.

```ts
import { parseTransferPolicy } from "@asctp/parabola/execution";

const runtime = createSettlementRuntime(store, {
  policy: parseTransferPolicy({
    id: "treasury",
    rules: [
      { id: "per-transfer", type: "max_amount", maxAmount: "10000" },
      {
        id: "daily",
        type: "rolling_limit",
        maxAmount: "50000",
        window: { kind: "calendar_day", timeZone: "America/New_York" },
      },
    ],
  }),
});
```

Rule types are `max_amount`, `recipient_allowlist`, `source_allowlist`, `route_allowlist`, and `rolling_limit`. A rolling limit counts transfers created inside its window that got past the policy, optionally `per` source or recipient. It holds a store lease on the policy while it counts and starts the transfer, so concurrent executions cannot jointly pass the cap. Pass a function as `policy` to load it on every execution. `simulateTransfer()` adds a `policy` check, and `parabola policy check --policy policy.json ...` tests a file without moving funds.

## Operations API and CLI

The runtime ships with an HTTP server and a terminal client. Both use the same store and cursor contracts as the embedded runtime, so an operator can inspect and repair records without writing a second application.

```typescript
import { createApiServer } from "@asctp/parabola/api";
import { FileTransferStore } from "@asctp/parabola/execution";
import { FileIndexerCursorStore } from "@asctp/parabola/indexer";

const api = createApiServer({
  store: new FileTransferStore(".parabola/transfers"),
  cursorStore: new FileIndexerCursorStore(".parabola/cursors"),
  token: process.env.PARABOLA_API_TOKEN,
  host: "127.0.0.1",
  port: 8787,
});

await api.listen();
```

`GET /health` is unauthenticated and returns `{ "status": "ok" }`. `GET /livez` and `GET /readyz` are unauthenticated probes. `GET /openapi.json` is unauthenticated on both the operations API and the store server, and returns the OpenAPI 3.1.0 description generated from that server's request and response schemas. `GET /metrics` requires `Authorization: Bearer <token>` unless `metricsPublic` is set. Every other route requires `Authorization: Bearer <token>` when a token is configured. The operations routes are:

| Route | Method | Purpose |
| --- | --- | --- |
| `/events` | `GET` | Stream live `TransferWebhookEvent` phase updates via Server-Sent Events (`idempotencyKey`, `phase`, `route` filters and `Last-Event-ID` resumption) |
| `/openapi.json` | `GET` | Read the OpenAPI 3.1.0 description of the HTTP API |
| `/livez` | `GET` | Event loop liveness probe |
| `/readyz` | `GET` | Dependency readiness probe (`503` when a required check fails) |
| `/metrics` | `GET` | Prometheus text exposition |
| `/inbox` | `GET` | List chain events held for reconciliation (requires an inbox store) |
| `/inbox/:eventId` | `GET` | Read one held chain event |
| `/inbox/:eventId/attach` | `POST` | Attach a held chain event to a transfer by `idempotencyKey` (requires bearer token authentication) |
| `/reports/settlement` | `GET` | Settlement report for transfers created from `from` to `to` (`YYYY-MM-DD`, inclusive) in `tz` (default `UTC`), as JSON or `format=csv`. See [Settlement reports](#settlement-reports) |
| `/simulate` | `GET` | Run pre-flight transfer simulation (`from`, `to`, `amount`, `recipient`, optional `speed`, `network`, `sourceAddress`, `maxFee`, `maxWait`, `arcRpcUrl`, `stellarRpcUrl`) |
| `/transfers` | `GET` | List stored transfer records |
| `/transfers/export` | `GET` | Stream the transfers created in a range (`from`, `to`) as settlement export rows, `format=ndjson` or `csv` ([schema](./docs/settlement-export.md)) |
| `/transfers/:idempotencyKey` | `GET` | Read one record |
| `/transfers/:idempotencyKey/reconcile` | `POST` | Apply `burnTxHash`, `attestationHash`, or `mintTxHash` evidence |
| `/index/:chain/:kind` | `POST` | Scan an Arc block range or Stellar ledger range for `burns` or `mints` |
| `/sync/:chain/:kind` | `POST` | Advance a durable cursor for `burns` or `mints` |

Request bodies are JSON objects. Block numbers and ledger numbers accept decimal strings or safe integers, and responses serialize `bigint` values as strings. Invalid input returns `400`, a missing record returns `404`, lease and cursor conflicts return `409`, unauthenticated operations return `401`, and repeated authentication failures return `429` with `Retry-After`.

When `token` is configured on `createApiServer()` or `createStoreServer()`, tokens are compared in constant time via SHA-256 digests (`timingSafeEqual`), short tokens are rejected at startup, and failed attempts are tracked per client address in a bounded table with exponential backoff and temporary blocking. Tokens are never logged; pass `logger` to record `auth.failed` and `auth.blocked` events with the client address and failure counter. Override the defaults through `auth`:

| Option | Default | Purpose |
| --- | --- | --- |
| `minTokenLength` | `32` | Minimum configured bearer token length |
| `maxFailedAttempts` | `5` | Consecutive failures before blocking with `429` |
| `baseDelayMs` | `100` | Initial backoff delay in ms (doubles per failure) |
| `maxDelayMs` | `2000` | Maximum per-failure delay in ms |
| `blockDurationMs` | `300000` | Block window duration in ms (5 minutes) |
| `failureWindowMs` | `300000` | Window in ms before prior failures expire |
| `maxTrackedAddresses` | `10000` | Maximum client addresses tracked in memory |

Generate a strong bearer token from the CLI:

```bash
parabola token generate
```

### API keys

Managed API keys give each consumer its own credential, with scopes, expiry, revocation and usage counts. Pass an `ApiKeyStore` as `apiKeys` and the API accepts keys alongside the static token:

```ts
import { createApiServer, FileApiKeyStore } from "@asctp/parabola/api";

const api = createApiServer({ store, cursorStore, token, apiKeys: new FileApiKeyStore(".parabola/api-keys.json") });
```

Keys look like `pbk_<16 hex id>_<32 random bytes, base64url>`. The full value is returned once, by create and rotate. Stores keep only a salted SHA-256 hash, and verification looks the key up by id and compares hashes in constant time. A key with `parabola:read` can call `GET` routes. Every other method and all of `/keys` need `parabola:operate`, which the static token has. A missing scope returns `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`. Failed key attempts go through the same backoff as tokens.

| Route | Method | Purpose |
| --- | --- | --- |
| `/keys` | `GET` | List keys without their hashes |
| `/keys` | `POST` | Create a key from `owner`, `scopes`, optional `name` and `expiresAt` |
| `/keys/:id/revoke` | `POST` | Revoke a key now |
| `/keys/:id/rotate` | `POST` | Issue a replacement. The old key keeps working for `overlapMs`, then expires |
| `/keys/usage` | `GET` | Request counts per key and route group |

`MemoryApiKeyStore`, `FileApiKeyStore` and `SqlApiKeyStore` are included. The SQL store takes any client with `query(text, params)`, such as a `pg` `Pool`, and `API_KEY_SQL_SCHEMA` creates its tables on PostgreSQL or SQLite. The file store serializes writes within one process, so use SQL when several processes share keys. Check another implementation with `assertApiKeyStoreConforms()` from `@asctp/parabola/conformance`. Each request made with a key adds to `parabola_api_key_requests_total {key_id, route_group}`.

```bash
parabola keys create --owner billing --scope parabola:read --expires-in 2592000
parabola keys rotate 3f2a9c0e7b1d4e65 --overlap 86400
parabola serve --token "$PARABOLA_API_TOKEN" --api-keys-file .parabola/api-keys.json
```

The CLI is published as the `parabola` bin:

```bash
parabola list --store-dir .parabola/transfers
parabola list --store-dir .parabola/transfers --show
parabola export --from 2026-01-01T00:00:00Z --format csv --out transfers.csv
parabola report --from 2026-12-01 --to 2026-12-31 --tz Africa/Lagos --format csv
parabola reconcile --key order-123 --mint-tx 0x...
parabola resolve --from arc --burn-tx 0x...
parabola simulate --from arc --to stellar --amount 10 --recipient GBZX... --speed fast --source-address 0x...
parabola sync --arc-start-block 1000000 --arc-confirmations 12
parabola sync --stellar-start-ledger 500000 --watch --interval 15000
parabola serve --token "$PARABOLA_API_TOKEN" --port 8787
parabola store --token "$PARABOLA_STORE_TOKEN" --port 8788
parabola list --store-url "$PARABOLA_STORE_URL" --store-token "$PARABOLA_STORE_TOKEN"
parabola openapi --server api
parabola openapi --server store
```

Every command accepts `--output table|json|ndjson` (default: `table`) and `--json` as an alias for `--output json`. Results are always written to standard output, and diagnostics and errors are written to standard error, so standard output never contains diagnostics in `json` or `ndjson` modes. `sync --watch` runs the indexer worker on an interval and stops cleanly on `SIGINT` or `SIGTERM`. `serve` and `store` use the same shutdown behavior. `store` starts the remote store server over file backed transfer and cursor stores, and reads its bearer token from `--token` or `PARABOLA_STORE_TOKEN`. `report` also accepts `--format csv`. `list`, `report`, `reconcile`, `resolve`, `sync`, and `serve` accept `--store-url`/`--store-token` or `PARABOLA_STORE_URL`/`PARABOLA_STORE_TOKEN` to use a remote store server instead of local directories. The Helm chart in [`deploy/helm/parabola`](deploy/helm/parabola/README.md) deploys these roles with file, PostgreSQL, or remote store configuration.

Errors are printed to standard error in the chosen format: `error [<CODE>]: <message>` in `table` mode, and `{"error":{"code":"...","message":"...","context":{...}}}` in `json` (pretty-printed) and `ndjson` (single-line) modes.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | General runtime failure, or all tasks failed in a batch |
| `2` | Invalid usage, unknown command/option, or invalid arguments |
| `3` | Requested resource not found |
| `4` | State, lease, cursor, or evidence conflict |
| `5` | Upstream, network, or retryable service failure |
| `6` | Partial success (some tasks in a batch succeeded, others failed) |

The CLI output formats, error shape, stream separation, and exit codes are public behavior covered by [COMPATIBILITY.md](COMPATIBILITY.md).

`parabola <command> --help` prints a command's options, and `parabola completion bash`, `zsh`, or `fish` prints a completion script, for example `source <(parabola completion bash)`. Commands and flags are defined once in [`src/cli-commands.ts`](src/cli-commands.ts). The parser, the help, the completions, and the [CLI reference](src/cli-commands.ts) page on the docs site are all built from it.

## Container image

The image runs any CLI command, as an unprivileged user, on a read-only root file system:

```bash
docker run --rm ghcr.io/asctp/parabola:latest help
```

[docs/container.md](docs/container.md) covers the roles, the health check, the compose file and a testnet run. Images are published when a release is tagged, so the first one appears with the next release.

## Observability

`@asctp/parabola/observability` defines the instrumentation boundary. `SettlementMetrics` and `SettlementLogger` are the contracts. `MemoryMetrics`, `MemoryLogger`, and `JsonLogger` cover tests, local processes, and structured stdout, and the contracts connect to the Prometheus, OpenTelemetry, or log pipeline you already run.

```typescript
import { JsonLogger, MemoryMetrics } from "@asctp/parabola/observability";

const metrics = new MemoryMetrics();
const logger = new JsonLogger();

logger.log({
  level: "info",
  event: "transfer.reconcile.requested",
  timestamp: Date.now(),
  fields: { idempotencyKey: "order-123" },
});
```

The API records `parabola_api_requests_total` and `parabola_api_request_duration_ms` with method, route, and status labels, and can call `onRequest` for every completed request. The store server records `parabola_store_requests_total` and `parabola_store_request_duration_ms` with the same shape. The indexer worker records `parabola_indexer_task_total`, `parabola_indexer_task_duration_ms`, `parabola_indexer_cycle_total`, and `parabola_indexer_cycle_duration_ms`. The webhook dispatcher records `parabola_webhook_enqueued_total`, `parabola_webhook_delivery_attempt_total`, `parabola_webhook_delivery_total`, `parabola_webhook_delivery_duration_ms`, and `parabola_webhook_replay_total`. Transfers record `parabola_retry_attempts_total` and `parabola_retry_failures_total` (`reason` is `exhausted`, `timeout` or `not_retryable`) for their RPC and Iris reads. Pass `metrics` to `createApiServer`, `createStoreServer`, `createIndexerWorker`, `WebhookDispatcher`, or `createSettlementRuntime` to connect a collector.

To export directly through `@opentelemetry/api` without adding an OpenTelemetry runtime dependency to Parabola, pass any OpenTelemetry `Meter` into `createOpenTelemetryMetrics(meter)`:

```typescript
import { metrics } from "@opentelemetry/api";
import { createOpenTelemetryMetrics } from "@asctp/parabola/observability";

const otelMetrics = createOpenTelemetryMetrics(
  metrics.getMeter("@asctp/parabola"),
);
```

Each instrument is created once per metric name with its unit, description, and explicit histogram bucket advice (`PARABOLA_METRIC_DEFINITIONS` and `RECOMMENDED_HISTOGRAM_BOUNDARIES`). `gauge()` calls are bridged through an `ObservableGauge` callback reporting the latest recorded value per label set; call `otelMetrics.dispose()` on shutdown to remove observable callbacks.

| Metric | Kind | Unit | Labels | Recommended Histogram Boundaries (ms) |
| --- | --- | --- | --- | --- |
| `parabola_api_requests_total` | counter | `{request}` | `method`, `route`, `status` | none |
| `parabola_api_request_duration_ms` | histogram | `ms` | `method`, `route`, `status` | `1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000` |
| `parabola_api_sse_connections_active` | gauge | `{connection}` | none | none |
| `parabola_api_sse_connections_total` | counter | `{connection}` | `outcome` | none |
| `parabola_api_sse_events_sent_total` | counter | `{event}` | `event_type` | none |
| `parabola_store_requests_total` | counter | `{request}` | `method`, `route`, `status` | none |
| `parabola_store_request_duration_ms` | histogram | `ms` | `method`, `route`, `status` | `1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000` |
| `parabola_indexer_task_total` | counter | `{task}` | `task`, `status` | none |
| `parabola_indexer_task_duration_ms` | histogram | `ms` | `task` | `5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 30000` |
| `parabola_indexer_cycle_total` | counter | `{cycle}` | `status` | none |
| `parabola_indexer_cycle_duration_ms` | histogram | `ms` | none | `10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 30000, 60000` |
| `parabola_indexer_stream_state` | gauge | `1` | `stream`, `state` | none |
| `parabola_indexer_stream_events_total` | counter | `{event}` | `stream`, `outcome` | none |
| `parabola_indexer_stream_reconnects_total` | counter | `{reconnect}` | `stream` | none |
| `parabola_webhook_enqueued_total` | counter | `{delivery}` | `event_type`, `endpoint_id` | none |
| `parabola_webhook_delivery_attempt_total` | counter | `{attempt}` | `outcome` | none |
| `parabola_webhook_delivery_total` | counter | `{delivery}` | `outcome` | none |
| `parabola_webhook_delivery_duration_ms` | histogram | `ms` | `outcome` | `5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000` |
| `parabola_webhook_replay_total` | counter | `{replay}` | `endpoint_id` | none |
| `parabola_retry_attempts_total` | counter | `{attempt}` | `operation` | none |
| `parabola_retry_failures_total` | counter | `{failure}` | `operation`, `reason` | none |

## Webhooks

`@asctp/parabola/webhooks` delivers transfer events to your own systems with signed payloads, retries, and replay protection. It does not choose an event bus or a public endpoint. It hands you the dispatcher and a delivery store.

```typescript
import {
  FileWebhookDeliveryStore,
  FileWebhookEndpointStore,
  WebhookDispatcher,
  WebhookEndpointManager,
  transferWebhookEvent,
} from "@asctp/parabola/webhooks";

const endpointStore = new FileWebhookEndpointStore(
  ".parabola/webhook-endpoints",
);
const endpoints = new WebhookEndpointManager(endpointStore);
await endpoints.create({
  id: "orders",
  url: "https://example.com/parabola/events",
  secret: process.env.PARABOLA_WEBHOOK_SECRET!,
  events: ["transfer.minted", "transfer.failed"],
});

const dispatcher = new WebhookDispatcher({
  endpointStore,
  store: new FileWebhookDeliveryStore(".parabola/webhooks"),
});

await dispatcher.enqueue(transferWebhookEvent(record));
const result = await dispatcher.dispatchDue();
```

Each request is a `POST` with a JSON body. The `x-parabola-signature` header is `t=<unix-seconds>,v1=<hex>`, an HMAC-SHA256 over `<t>.<raw-body>`. Verify it before parsing the body:

```typescript
import {
  verifyWebhookSignature,
  WebhookReplayGuard,
} from "@asctp/parabola/webhooks";

const replay = new WebhookReplayGuard();

app.post("/parabola/events", async (request, response) => {
  const body = await readRawBody(request);
  const valid = verifyWebhookSignature({
    secret: process.env.PARABOLA_WEBHOOK_SECRET!,
    header: request.headers["x-parabola-signature"],
    body,
  });
  if (!valid) {
    return response.status(401).end();
  }

  const event = JSON.parse(body);
  if (!replay.accept(event.id)) {
    return response.status(409).end();
  }

  // handle event.type and event.data
  response.status(204).end();
});
```

Delivery is at least once. The dispatcher retries `408`, `429`, and `5xx` responses with exponential backoff, honors `Retry-After`, and stops after `maxAttempts`. Other `4xx` responses are terminal. Use `x-parabola-event-id` with `WebhookReplayGuard` to reject duplicates. `MemoryWebhookDeliveryStore` is for tests and single-process use. `FileWebhookDeliveryStore` coordinates one host. `dispatchDue()` sends one batch of due deliveries, so call it on a timer or from your worker loop. `transferWebhookEvent()` maps a stored transfer record to `transfer.updated`, `transfer.minted`, `transfer.pending`, `transfer.recoverable`, or `transfer.failed`.

**Payload change:** the `data` object of each transfer webhook event is the stored record, and now includes `schemaVersion`, `metadata`, and `tags` when present. `metadata` and `tags` are stored in the transfer store and sent to webhook receivers, never placed on chain. Receivers that validate a strict payload shape must accept these additive fields. Transfer webhook events also carry a `traceContext` object (`traceId`, `spanId`, `traceFlags`, and `traceState` when set) at `event.traceContext` and inside `data`, so receivers can join their own telemetry to the transfer trace. It is omitted when the record has no trace.

Endpoints default to the built-in `http` transport (`HttpWebhookTransport`), and `WebhookDispatcher` accepts custom `WebhookTransport` implementations by name (matching the `send(message)` contract used by `SqsWebhookTransport`) so signed events can be delivered to queues or streams with the same retry, dead-letter, and replay lifecycle:

```typescript
import {
  WebhookConfigurationError,
  WebhookDispatcher,
  type WebhookTransport,
} from "@asctp/parabola/webhooks";

const queueTransport: WebhookTransport = {
  name: "queue",
  validateDestination(destination, endpointId) {
    if (!destination.startsWith("queue://")) {
      throw new WebhookConfigurationError(
        "Queue endpoints must use queue://<topic>",
        endpointId,
      );
    }
  },
  async send({ endpoint, headers, payload }) {
    await broker.publish(
      endpoint.url.slice("queue://".length),
      payload,
      headers,
    );
    return { ok: true };
  },
};

const queueDispatcher = new WebhookDispatcher({
  endpoints: [
    {
      id: "orders-stream",
      url: "queue://orders",
      secret: process.env.PARABOLA_WEBHOOK_SECRET!,
      transport: "queue",
    },
  ],
  store,
  transports: { queue: queueTransport },
});
```

Endpoints are read from the store on each enqueue and delivery, so a change applies without rebuilding the dispatcher. `WebhookEndpointManager` validates URLs and secrets, rejects duplicate ids, and reports missing endpoints. `listFailed()` returns terminal deliveries, and `redeliver(id)` resets a failed delivery to pending with a fresh attempt budget:

```typescript
const failed = await dispatcher.listFailed();
if (failed[0]) {
  await dispatcher.redeliver(failed[0].id);
  await dispatcher.dispatchDue();
}
```

### Rotating a signing secret

`rotate(endpointId, { overlapMs })` replaces an endpoint's secret without a window where deliveries fail. The new secret becomes active and signs every delivery; the one it replaces becomes retiring and keeps signing alongside it for `overlapMs`, after which it is dropped. Pass `secret` and `id` to choose them, or let the manager generate both. `expireSecrets()` removes retiring secrets whose overlap has ended from storage.

```typescript
const manager = new WebhookEndpointManager(endpointStore);
const endpoint = await manager.rotate("orders", { overlapMs: 24 * 60 * 60_000 });
// hand endpoint.secret to the receiver; until the overlap ends both secrets verify
```

During an overlap the header carries one signature per secret. It extends the format above, so a receiver that reads only `t` and `v1` keeps verifying against the newest active secret:

```
t=<unix-seconds>,v1=<hex>,kid=<active-id>,v1.<retiring-id>=<hex>
```

`v1` is always the newest active secret's signature and `kid` names it; each `v1.<id>` is a retiring secret's. A receiver changing secrets can pass every secret it holds, with or without ids: `verifyWebhookSignature({ secret: [newSecret, oldSecret], header, body })` accepts the request if any signature matches a secret, comparing a signature only with the secret of the same id when the receiver gave one.

Each endpoint now keeps its secrets in `secrets` (an id, the value, a creation time and a state of `active` or `retiring`), and `secret` stays as a read alias for the newest active one. Endpoints stored with only `secret` keep working unchanged: they sign with that secret under the id `legacy`, and the first `rotate` writes them in the new shape. `migrateWebhookEndpoint()` does the same conversion for your own storage.

## Provider conformance

`@asctp/parabola/conformance` ships the checks a custom `ChainAdapter` or complete `SettlementDependencies` implementation must pass.

```typescript
import {
  assertChainAdapterConforms,
  assertSettlementDependenciesConform,
  probeChainAdapter,
} from "@asctp/parabola/conformance";
import { defaultSettlementDependencies } from "@asctp/parabola/providers";

assertChainAdapterConforms(myAdapter);
assertSettlementDependenciesConform(myDependencies);

const arcAdapter = defaultSettlementDependencies.chains.arc;
await probeChainAdapter(arcAdapter, {
  network: "testnet",
  amountRaw: 1_000_000n,
  recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
  signer: arcSigner, // an ArcSigner funded on testnet
  message: "0x...",
  attestation: "0x...",
});
```

`assertChainAdapterConforms` is static and safe to run in unit tests. `probeChainAdapter` is an opt-in live check that calls the adapter's burn, mint, and recipient-check paths with the values you provide, so run it on testnet with funded keys.

Adapter authors for non-EVM or custom chains can supply a `ChainAdapterValidators` hook object (`validateChain`, `validateTransactionHash`, `validateRecipient`, and optional description fields) or use the exported presets (`arcAdapterValidators`, `stellarAdapterValidators`, `solanaAdapterValidators`) and format helpers (`createAllowedChainsValidator`, `isEvmAddress`, `isEvmTransactionHash`, `isStellarAddress`, `isStellarTransactionHash`, `isSolanaAddress`, `isSolanaTransactionSignature`). `runChainAdapterTestKit` runs static conformance, request immutability, and probe checks in any test runner, and `probeSolanaDevnet` runs a live Solana devnet burn and recipient check when `SOLANA_PRIVATE_KEY` and `SOLANA_RPC_URL` are set (and skips with a clear message otherwise). `@asctp/parabola/providers` adds `ChainAdapterRegistry`, which validates adapters, rejects duplicate chains, and builds the `chains` record the kernel consumes.

## Handling errors

The distinction that matters most in a service is between a transfer that is merely slow and one that has failed, because those are opposite instructions to your own caller.

| Error | Meaning | Usual response |
| --- | --- | --- |
| `AttestationNotReadyError` | Circle has not attested this burn yet. Retryable. | Retry later, typically `409` |
| `TransferError` with `code === "ATTESTATION_NOT_READY"` | Same condition, wrapped by `transfer()`. Retryable. | Retry later, typically `409` |
| `TransferError` without a code | A real failure after the burn, for example the mint step was rejected. | Stop, typically `502` |
| `SubmissionTimeoutError` | A transaction was broadcast but not confirmed in time. `hash` names it. | Reconcile against the chain |
| `IrisRequestError` | Circle's Iris API returned a non-OK response or the request failed. `status` holds the HTTP status when there was a response. | Treat as an upstream outage |
| `TransferAbortedError` | Your `AbortSignal` stopped the transfer. `phase` says where. `burnTxHash` is set when the burn is on chain. | See [Cancelling a transfer](#cancelling-a-transfer) |

`transfer()` burns on the source chain before it polls for an attestation, so a rejection does not mean nothing happened. Any failure after the burn is thrown as a `TransferError` carrying `burnTxHash`, so you always keep the hash you need to recover:

```typescript
import { transfer, TransferError } from "@asctp/parabola";

try {
  await transfer(params);
} catch (err) {
  if (err instanceof TransferError) {
    if (err.code === "ATTESTATION_NOT_READY") {
      // funds left the source chain and Circle is still signing: retryable
    }
    await ledger.record({ burnTxHash: err.burnTxHash, attestationHash: err.attestationHash });
  }
  throw err;
}
```

A `404` from Iris is not an error. It means the burn has not been indexed yet, and `pollForAttestation` keeps polling through it. A persistent `5xx` is different: after five consecutive failures, polling stops with an `IrisRequestError` rather than running out the clock, so an Iris outage is distinguishable from a slow attestation instead of looking identical to one.

## Cancelling a transfer

Pass an `AbortSignal` as `options.signal` to `transfer()` and `completeMint()`, or as `signal` to `runtime.execute()` and `runtime.reconcile()`. The indexer worker already takes one.

```typescript
const controller = new AbortController();
req.on("close", () => controller.abort());

await runtime.execute(params, {
  idempotencyKey: "order-123",
  signal: controller.signal,
});
```

The signal is checked between steps: before the fee quote, the recipient check, the burn, attestation polling and the mint. It also ends the wait between attestation polls at once. A request or transaction that was already sent is never cut off, because that would leave its outcome unknown. So an abort while a send is in flight takes effect when it returns.

The result is a `TransferAbortedError`, and what it means depends on `burnTxHash`:

- **No `burnTxHash`.** Nothing was sent. `execute()` removes the record, so the same idempotency key can run again from the start.
- **`burnTxHash` set.** The burn is on chain. `execute()` leaves the record in the last phase it confirmed and releases the lease. Call `execute()` again with the same key and a `destinationSigner` to resume it from attestation, or use `completeMint()` with the burn hash.

A custom `AttestationAdapter` receives the signal on `poll()` and should stop waiting when it aborts.

## Environment variables

Parabola's contract addresses, RPC URLs, and Iris endpoints are baked in for both mainnet and testnet, selected by the `network` parameter (see [Choosing a network](#choosing-a-network)). The examples read keys from your environment:

| Variable | Description |
| --- | --- |
| `ARC_PRIVATE_KEY` | EVM private key for an Arc account funded with USDC and gas. On testnet, fund via [faucet.circle.com](https://faucet.circle.com) |
| `STELLAR_SECRET_KEY` | Stellar secret key (`S...`) funded with USDC and XLM. On testnet, fund via [faucet.circle.com](https://faucet.circle.com) |
| `STELLAR_RPC_URL` | Optional Soroban RPC override, passed through as `options.stellarRpcUrl` |
| `PARABOLA_API_TOKEN` | Optional bearer token for `parabola serve` |
| `PARABOLA_STORE_URL` | Remote store server URL for CLI client commands; when set, they use remote stores instead of `--store-dir`/`--cursor-dir` |
| `PARABOLA_STORE_TOKEN` | Store server bearer token for `parabola store` and for remote store clients |

Network configuration used internally:

| | Mainnet | Testnet |
| --- | --- | --- |
| Arc RPC | `https://rpc.mainnet.arc.io` (chain ID `5042`) | `https://rpc.testnet.arc.io` (chain ID `5042002`) |
| Stellar Soroban RPC | `https://mainnet.sorobanrpc.com` | `https://soroban-testnet.stellar.org` |
| Iris API | `https://iris-api.circle.com/v2/` | `https://iris-api-sandbox.circle.com/v2/` |

### Settlement reports

`buildSettlementReport(store, period, options)` from `@asctp/parabola/execution` summarizes the transfers created in a period. `parabola report` and `GET /reports/settlement` return the same report.

```typescript
import {
  buildSettlementReport,
  formatSettlementReportCsv,
  settlementReportPeriod,
} from "@asctp/parabola/execution";

const period = settlementReportPeriod("2026-12-01", "2026-12-31", "Africa/Lagos");
const report = await buildSettlementReport(store, period);
const csv = formatSettlementReportCsv(report);
```

How each figure is defined:

- **Period.** A transfer is in the period when its `createdAt` is at or after the start of day `from` and before the start of the day after `to`, both in `tz`. Days follow the zone's daylight saving rules, so a day can be 23 or 25 hours long.
- **Phase.** Each transfer's phase at the end of the period, read from its timeline: the `to` of the last transition at or before the period end. A transfer created in the period and minted after the end is in flight for that period, so the figures do not change with the day the report is run. A record whose timeline does not show its phase at the end, for example one without timeline entries that changed after the end, makes the report fail rather than guess.
- **Speed.** `transferMode` on the record, or `unknown` when it was never set, for example a transfer still `planned`.
- **`amount`.** The sum of the records' `amount` in USDC. Arc amounts have 6 decimals and Stellar amounts 7, so sums are exact integers at 7 decimals, formatted without trailing zeros.
- **`fee`.** The sum of the records' `fee`, the quoted fast transfer fee. It is `0` for standard transfers, and it is not the fee the attestation charged.
- **`settled`, `failed`, `inFlight`.** Transfers in the phase `minted` at the period end, in `failed`, and in any other phase.
- **`successRatio`.** `settled / (settled + failed)`. Transfers still in flight are left out. `null` when none ended.
- **`durationMs`.** Nearest-rank p50, p90 and p99 of the completion durations of settled transfers on the route. `null` when none settled.
- **`inFlight`.** Every transfer in the period that is not `minted` or `failed` at the period end. One is `stuck` when it is `recoverable` at the period end or has not been updated for `stuckAfterMs` (default one hour, measured when the report is built).

`groups` has one row per route, network, speed and phase. `routes` sums the groups of a route, network and speed, and `totals` sums all of them. The CSV has a header and one line per group, with the columns `from,to,network,speed,phase,count,amount,fee` in that order, so the totals equal the sum of its rows.

## Operational notes

This section collects what an integrator needs to know before running Parabola in production, and it is the one place these points are stated in full. The other documents link here.

### Defaults and safety

- **`network` defaults to mainnet.** With `network` omitted, `transfer()` moves real USDC and spends real Arc gas. Pass `network: "testnet"` for development against faucet funds. See [Choosing a network](#choosing-a-network).
- **Preflight already-minted check prevents duplicate mint gas.** Before submitting `receiveMessage` or `mint_and_forward`, Parabola reads the destination `MessageTransmitterV2` used-nonce state and throws `AlreadyMintedError` (or returns `{ alreadyMinted: true }` when `options.treatAlreadyMintedAsSuccess` is `true`) without sending a transaction. Use the durable runtime with an idempotency key to also prevent duplicate burns and concurrent races. See [Preflight already-minted check and idempotency](#preflight-already-minted-check-and-idempotency).
- **Parabola never holds or transmits private keys.** Completing a transfer's mint step on the destination chain requires a signer native to that chain (see `destinationSigner` above), and the signer stays with the caller.

### Stellar requirements

- **Inbound Stellar transfers route through `CctpForwarder`.** Circle's CCTP does not support minting directly to a Stellar address, so every transfer landing on Stellar goes through `mint_and_forward`.
- **Stellar recipients need a USDC trustline first.** USDC on Stellar is a classic Stellar asset under the hood, so an account receiving it for the first time must submit its own `changeTrust` operation before `mint_and_forward` can pay out to it, the same as for any other Stellar USDC transfer. Parabola has no signing relationship with an arbitrary third party recipient, so the recipient sets up the trustline themselves. `transfer()` and `completeMint()` check for it before submitting.

### Deployment

- **The file stores coordinate one host.** `FileTransferStore` and `FileIndexerCursorStore` suit a single machine. For several hosts, run `createStoreServer()` and point workers at it with `RemoteTransferStore` and `RemoteIndexerCursorStore`. The server is the lease authority for its store, so run one server per store.
- **The HTTP API and store server are operator surfaces.** They have optional bearer-token authentication. Per-route authorization, rate limiting, and TLS termination belong to your ingress and identity layer, so place them behind it before exposing them beyond a trusted network.
- **Kubernetes deployments can use the Helm chart.** [`deploy/helm/parabola`](deploy/helm/parabola/README.md) renders the API, indexer worker, and store server with services, optional ingresses, probes, pod disruption budgets, a service account, and exactly one of file, PostgreSQL, or remote store modes. Secret values are never accepted inline in values; tokens and database URLs come from existing Kubernetes Secrets by name.
- **Webhook delivery is at least once.** The dispatcher retries transient failures, so a receiver can see the same event more than once and must verify the signature and deduplicate on the event id. `FileWebhookEndpointStore` and `FileWebhookDeliveryStore` coordinate one host, so use shared stores when several dispatchers run. Failed deliveries are inspected and replayed with `WebhookEndpointManager`, `listFailed()`, and `redeliver()` from your own operator path.
- **Metrics and logging connect to your own stack.** `SettlementMetrics` and `SettlementLogger` are contracts. `MemoryMetrics`, `MemoryLogger`, and `JsonLogger` cover tests and structured stdout, and your Prometheus, OpenTelemetry, or log pipeline plugs in through the same contracts.
- **The npm package contains `dist/`, this README, and the license.** [INTEGRATION.md](https://github.com/ASCTP/parabola/blob/main/INTEGRATION.md) and [ARCHITECTURE.md](https://github.com/ASCTP/parabola/blob/main/ARCHITECTURE.md) are in the repository.
- **AWS deployments have a Terraform module.** [terraform/README.md](terraform/README.md) documents the ECS Fargate, RDS PostgreSQL, load balancer, security group, secret, and logging module, with minimal and high availability examples, cost drivers, and a testnet apply procedure.

## References

- [circlefin/stellar-cctp](https://github.com/circlefin/stellar-cctp): Circle's official Stellar CCTP contract source and reference TypeScript client (`examples/stellar.ts`, `examples/stellar-utils.ts`). This is the canonical source for contract argument order and hook-data byte layout; check it first before touching `src/chains/stellar.ts` or `src/utils/encoding.ts`'s Stellar-side functions.
- [CCTP developer docs](https://developers.circle.com/cctp): general CCTP V2 concepts, supported chains and domains, fees.
- [Arc docs](https://docs.arc.io): Arc network config and contract addresses.
- [COMPATIBILITY.md](COMPATIBILITY.md): the public API, versioning, supported runtimes, and deprecation policy.
- [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/adr](docs/adr): the kernel and provider boundary, the durable operation surface, the provider conformance decision, the webhook delivery and endpoint management decisions, and the remote store and lease server decision.

## Development

Bundle-size budgets and the browser-entry audit are documented in [docs/bundle-sizes.md](docs/bundle-sizes.md) and enforced by `pnpm check:bundles` in CI.

```bash
pnpm install
pnpm build            # tsup, emits ESM + CJS + type declarations to dist/
pnpm test             # vitest (mocked, no network access)
pnpm typecheck        # tsc --noEmit
pnpm verify:addresses # confirms every address in src/constants.ts is live on-chain (both networks)
pnpm docs:dev         # runs the documentation site locally (generated from the Markdown files in this repository)
pnpm smoke            # real end-to-end transfer against live testnet (needs funded keys); NETWORK=mainnet moves real funds
node dist/cli-entry.js --help # inspect the operator CLI after pnpm build
```

See [CONTRIBUTING.md's Testing Strategy](CONTRIBUTING.md#testing-strategy) for what each of these actually catches.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow (issue templates, branch naming, commit convention, PR process), and the [Code of Conduct](CODE_OF_CONDUCT.md) that governs participation.

For security vulnerabilities, see [SECURITY.md](SECURITY.md) rather than opening a public issue.

## Vision

Parabola is built so that a new CCTP chain arrives as a provider and not as a rewrite. The settlement kernel, durable runtime, indexers, operator tools, and webhooks are chain-agnostic and depend only on the provider contracts, and the conformance harness checks that a new adapter meets them. Arc and Stellar are the supported chains today. Each further chain pair will be added the same way, with its constants taken from Circle's published documentation.

If Parabola is useful to you, consider starring the repository.

## License

[MIT](LICENSE)
