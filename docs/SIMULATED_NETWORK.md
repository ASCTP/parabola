# Simulated CCTP Network for Integration Tests

`createSimulatedNetwork()` in `@asctp/parabola/conformance` provides an in-memory, deterministic CCTP V2 network (Arc + Stellar adapters, Iris attestation service, and fee service) wired to a shared ledger and virtual clock.

## Using in Application Tests

```ts
import { createSimulatedNetwork } from "@asctp/parabola/conformance";
import { createSettlementKernel } from "@asctp/parabola/runtime";

const sim = createSimulatedNetwork({
  fastAttestationDelayMs: 2_000,
  fastFeeBps: 10, // 0.10%
  balances: {
    arc: { "0x0000000000000000000000000000000000000001": 10_000_000n },
  },
});

const kernel = createSettlementKernel(sim.dependencies);
```

## Fault Injection and Virtual Time

- `sim.clock.advance(ms)` advances virtual time instantaneously with zero sleeping.
- `sim.faults.injectNext({ type: "rpc_error", operation: "burn" })` fails the next burn RPC call.
- `sim.faults.injectNext({ type: "mint_revert", chain: "stellar" })` reverts the next Stellar mint without marking the nonce used.
- `sim.faults.injectNext({ type: "lost_response_after_submit", operation: "burn" })` records the burn on-chain and then throws, letting you test crash-recovery reconciliation.
- `sim.faults.setAttestationNeverArrives(burnTxHash)` keeps an attestation pending until timeout so `AttestationNotReadyError` handling can be verified deterministically.
