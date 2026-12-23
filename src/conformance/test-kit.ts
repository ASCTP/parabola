import type { ChainAdapter } from "../kernel/contracts.js";
import type { ChainId, Signer } from "../types.js";
import {
  type ChainAdapterProbeOptions,
  type ChainAdapterProbeResult,
  type ConformanceChainAdapter,
  assertChainAdapterConforms,
  probeChainAdapter,
} from "./chain-adapter.js";
import type { ChainAdapterValidators } from "./validators.js";

export interface ChainAdapterTestKitOptions<
  TChain extends string = ChainId,
  TSigner = Signer,
> {
  adapter: ChainAdapter | ConformanceChainAdapter<TChain, TSigner>;
  validators?: ChainAdapterValidators;
  probe: ChainAdapterProbeOptions<TSigner>;
}

export interface ChainAdapterTestKitReport {
  chain: string;
  staticCheck: "passed";
  requestImmutability: "passed";
  probe: ChainAdapterProbeResult;
}

/**
 * Shared, test-runner-agnostic conformance kit for chain adapters.
 * Runs static contract checks, verifies request immutability, and executes
 * the adapter probe using the supplied validators and fixtures.
 */
export async function runChainAdapterTestKit<
  TChain extends string = ChainId,
  TSigner = Signer,
>(
  options: ChainAdapterTestKitOptions<TChain, TSigner>,
): Promise<ChainAdapterTestKitReport> {
  const validators = options.validators ?? options.probe.validators;

  assertChainAdapterConforms(options.adapter, { validators });

  const baseAdapter = options.adapter as ConformanceChainAdapter<
    TChain,
    TSigner
  >;
  const guardedAdapter: ConformanceChainAdapter<TChain, TSigner> = {
    chain: baseAdapter.chain,
    async burn(request) {
      return baseAdapter.burn(Object.freeze({ ...request }));
    },
    async mint(request) {
      return baseAdapter.mint(Object.freeze({ ...request }));
    },
    ...(baseAdapter.assertCanReceive
      ? {
          async assertCanReceive(request) {
            return baseAdapter.assertCanReceive?.(
              Object.freeze({ ...request }),
            );
          },
        }
      : {}),
  };

  const probe = await probeChainAdapter(guardedAdapter, {
    ...options.probe,
    validators,
  });

  return {
    chain: baseAdapter.chain,
    staticCheck: "passed",
    requestImmutability: "passed",
    probe,
  };
}
