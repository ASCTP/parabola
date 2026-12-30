import {
  mergeTransferCosts,
  type NetworkFeeCost,
  protocolFeeFromMessage,
  readNetworkFee,
  type TransferCosts,
} from "../costs.js";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_POLL_TIMEOUT_MS,
  FINALITY_THRESHOLD_FAST,
  FINALITY_THRESHOLD_STANDARD,
} from "../constants.js";
import {
  AlreadyMintedError,
  AttestationNotReadyError,
  SubmissionTimeoutError,
  TransferAbortedError,
  TransferError,
} from "../errors.js";
import {
  noopTracer,
  runInSpan,
  type SettlementSpan,
  type SpanAttributes,
  type TraceContext,
} from "../observability.js";
import type { RpcUrlInput } from "../rpc-pool.js";
import { TransferProgressError } from "./errors.js";
import type {
  ChainId,
  CompleteMintParams,
  CompleteMintResult,
  Network,
  ResolveBurnParams,
  ResolvedBurn,
  SimulateTransferParams,
  SimulateTransferReport,
  TransferMode,
  TransferParams,
  TransferResult,
} from "../types.js";
import {
  decimalsForChain,
  fromRawAmount,
  toRawAmount,
} from "../utils/amount.js";
import { parseUsdcAmount } from "../utils/encoding.js";
import { retryContext } from "../utils/retry.js";
import { decodeCctpMessage } from "../utils/message.js";
import { throwIfAborted } from "../utils/abort.js";
import type {
  ChainAdapter,
  DefaultSettlementKernel,
  MintStatus,
  SettlementDependencies,
  TransferProgress,
  TransferProgressHandler,
  TransferRunOptions,
} from "./contracts.js";
import { simulateTransferWithDeps } from "./simulate.js";
import { transition, type TransferPhase } from "./state.js";

const FAST_ESTIMATED_DURATION_SECONDS = 15;

async function checkAlreadyMinted(
  adapter: ChainAdapter | undefined,
  message: string,
  network: Network,
  rpcUrl?: RpcUrlInput,
): Promise<MintStatus | undefined> {
  if (!adapter?.checkMintStatus) {
    return undefined;
  }
  let decoded: { sourceDomain: number; nonce: `0x${string}` };
  try {
    decoded = decodeCctpMessage(message);
  } catch {
    return undefined;
  }
  return adapter.checkMintStatus({
    sourceDomain: decoded.sourceDomain,
    nonce: decoded.nonce,
    network,
    rpcUrl,
  });
}

function progressReporter(handler?: TransferProgressHandler) {
  return async (progress: TransferProgress): Promise<void> => {
    if (!handler) {
      return;
    }
    try {
      await handler(progress);
    } catch (err) {
      throw new TransferProgressError(err);
    }
  };
}

/** Turns the poll's rejection on abort into a TransferAbortedError that keeps the burn hash. */
async function abortablePoll<T>(
  poll: Promise<T>,
  signal: AbortSignal | undefined,
  phase: TransferPhase,
  burnTxHash: string,
): Promise<T> {
  try {
    return await poll;
  } catch (err) {
    if (signal?.aborted) {
      throw new TransferAbortedError(phase, burnTxHash, err);
    }
    throw err;
  }
}

function transferAttributes(
  from: string,
  to: string,
  network: string,
  idempotencyKey?: string,
  extra?: SpanAttributes,
): SpanAttributes {
  const attributes: SpanAttributes = {
    "parabola.route": `${from}->${to}`,
    "parabola.from": from,
    "parabola.to": to,
    "parabola.network": network,
  };
  if (idempotencyKey) {
    attributes["parabola.idempotency_key"] = idempotencyKey;
  }
  if (extra) {
    Object.assign(attributes, extra);
  }
  return attributes;
}

export function createSettlementKernel(
  deps: SettlementDependencies,
): DefaultSettlementKernel {
  const tracer = deps.tracer ?? noopTracer;
  // Costs are recorded only when the dependencies can read them, and never fail a step.
  const tracksCosts = deps.costs !== undefined;
  const addNetworkFee = async (
    costs: TransferCosts,
    step: NetworkFeeCost["step"],
    chain: ChainId,
    transactionHash: string,
    network: Network,
    rpcUrl: RpcUrlInput | undefined,
  ): Promise<TransferCosts> => {
    const fee = await readNetworkFee(deps.costs, {
      step,
      chain,
      transactionHash,
      network,
      ...(rpcUrl === undefined ? {} : { rpcUrl }),
    });
    return fee ? mergeTransferCosts(costs, { networkFees: [fee] }) : costs;
  };
  const addProtocolFee = (
    costs: TransferCosts,
    message: string | null,
    from: ChainId,
  ): TransferCosts => {
    if (!message) {
      return costs;
    }
    try {
      return mergeTransferCosts(costs, {
        protocolFee: protocolFeeFromMessage(message, from),
      });
    } catch {
      return costs;
    }
  };
  const withCosts = (costs: TransferCosts) => (tracksCosts ? { costs } : {});
  return {
    async transfer(
      params: TransferParams,
      runOptions?: TransferRunOptions,
    ): Promise<TransferResult> {
      const start = Date.now();
      const report = progressReporter(runOptions?.onProgress);
      const options = params.options ?? {};
      const network = params.network ?? "mainnet";
      const route = `${params.from}->${params.to}`;
      const idempotencyKey = runOptions?.idempotencyKey;
      const stellarRpcUrl = options.stellarRpcUrl;
      const arcRpcUrl = options.arcRpcUrl;
      const retry = retryContext(options.retry, runOptions?.metrics);
      const pollInterval = options.pollInterval ?? DEFAULT_POLL_INTERVAL_MS;
      const pollTimeout = options.pollTimeout ?? DEFAULT_POLL_TIMEOUT_MS;
      const signal = runOptions?.signal ?? options.signal;

      const baseAttrs = transferAttributes(
        params.from,
        params.to,
        network,
        idempotencyKey,
      );
      const ownedRootSpan: SettlementSpan | undefined = runOptions?.traceContext
        ? undefined
        : tracer.startSpan("parabola.transfer", baseAttrs);
      const rootContext: TraceContext | undefined =
        runOptions?.traceContext ?? ownedRootSpan?.context;

      try {
        throwIfAborted(signal, "planned");
        let transferMode: TransferMode = params.speed;
        let feeRaw = 0n;

        const sourceAdapter = deps.chains[params.from];
        const destinationAdapter = deps.chains[params.to];

        let phase: TransferPhase = "planned";

        await runInSpan(
          tracer,
          "parabola.phase.plan",
          { ...baseAttrs, "parabola.phase": "planned" },
          rootContext,
          async (planSpan) => {
            if (transferMode === "fast") {
              if (
                options.maxWait !== undefined &&
                FAST_ESTIMATED_DURATION_SECONDS > options.maxWait
              ) {
                transferMode = "standard";
              } else {
                const feeBps = await deps.fees.fastTransferFeeBps({
                  from: params.from,
                  to: params.to,
                  network,
                  retry,
                  traceContext: planSpan.context,
                  idempotencyKey,
                });
                const amountRawSource = toRawAmount(params.amount, params.from);
                feeRaw = (amountRawSource * BigInt(feeBps)) / 10_000n;
                if (options.maxFee !== undefined) {
                  const maxFeeRaw = parseUsdcAmount(
                    options.maxFee,
                    decimalsForChain(params.from),
                  );
                  if (feeRaw > maxFeeRaw) {
                    transferMode = "standard";
                    feeRaw = 0n;
                  }
                }
              }
            }
            planSpan.setAttribute("parabola.transfer.mode", transferMode);
            ownedRootSpan?.setAttribute("parabola.transfer.mode", transferMode);

            throwIfAborted(signal, phase);
            if (destinationAdapter.assertCanReceive) {
              const assertCanReceive = destinationAdapter.assertCanReceive;
              try {
                await runInSpan(
                  tracer,
                  "parabola.chain.read",
                  {
                    ...baseAttrs,
                    "parabola.chain": params.to,
                    "parabola.chain.operation": "assert_can_receive",
                  },
                  planSpan.context,
                  () =>
                    assertCanReceive({
                      recipient: params.recipient,
                      network,
                      rpcUrl:
                        params.to === "stellar" ? stellarRpcUrl : arcRpcUrl,
                      retry,
                    }),
                );
              } catch (err) {
                transition(phase, { type: "BURN_FAILED" });
                throw err;
              }
            }
          },
        );

        const minFinalityThreshold =
          transferMode === "fast"
            ? FINALITY_THRESHOLD_FAST
            : FINALITY_THRESHOLD_STANDARD;
        const amountRaw = toRawAmount(params.amount, params.from);
        const maxFeeRaw =
          transferMode === "fast" && options.maxFee !== undefined
            ? parseUsdcAmount(options.maxFee, decimalsForChain(params.from))
            : feeRaw;
        const fee =
          transferMode === "fast" ? fromRawAmount(feeRaw, params.from) : "0";

        // Last point at which stopping leaves nothing on chain.
        throwIfAborted(signal, phase);
        phase = transition(phase, { type: "BURN_STARTED" });
        await report({ phase, transferMode, fee });
        let burnTxHash = "";
        await runInSpan(
          tracer,
          "parabola.phase.burn",
          {
            ...baseAttrs,
            "parabola.phase": "burning",
            "parabola.transfer.mode": transferMode,
          },
          rootContext,
          async (burnPhaseSpan) => {
            try {
              const burn = await runInSpan(
                tracer,
                "parabola.chain.submit",
                {
                  ...baseAttrs,
                  "parabola.chain": params.from,
                  "parabola.chain.operation": "burn",
                },
                burnPhaseSpan.context,
                async (submitSpan) => {
                  const receipt = await sourceAdapter.burn({
                    from: params.from,
                    to: params.to,
                    network,
                    amountRaw,
                    recipient: params.recipient,
                    maxFeeRaw,
                    minFinalityThreshold,
                    signer: params.signer,
                    rpcUrl: params.from === "arc" ? arcRpcUrl : stellarRpcUrl,
                    retry,
                  });
                  submitSpan.setAttribute(
                    "parabola.tx.burn",
                    receipt.transactionHash,
                  );
                  return receipt;
                },
              );
              burnTxHash = burn.transactionHash;
              burnPhaseSpan.setAttribute("parabola.tx.burn", burnTxHash);
              ownedRootSpan?.setAttribute("parabola.tx.burn", burnTxHash);
            } catch (err) {
              transition(phase, { type: "BURN_FAILED" });
              if (err instanceof SubmissionTimeoutError) {
                throw new TransferError(err.message, err.hash);
              }
              throw err;
            }
          },
        );
        phase = transition(phase, { type: "BURN_CONFIRMED" });
        let costs: TransferCosts = { networkFees: [] };
        if (tracksCosts) {
          costs = await addNetworkFee(
            costs,
            "burn",
            params.from,
            burnTxHash,
            network,
            params.from === "arc" ? arcRpcUrl : stellarRpcUrl,
          );
        }
        await report({
          phase,
          burnTxHash,
          transferMode,
          fee,
          ...withCosts(costs),
        });

        let attestationHash: string | undefined;
        let mintTxHash = "";
        let status: TransferResult["status"] = "pending";

        try {
          throwIfAborted(signal, phase, burnTxHash);
          phase = transition(phase, { type: "ATTESTATION_STARTED" });
          const attestation = await abortablePoll(
            runInSpan(
              tracer,
              "parabola.phase.attestation",
              {
                ...baseAttrs,
                "parabola.phase": "attesting",
                "parabola.tx.burn": burnTxHash,
              },
              rootContext,
              (attestationSpan) =>
                deps.attestations.poll({
                  source: params.from,
                  transactionHash: burnTxHash,
                  network,
                  pollInterval,
                  pollTimeout,
                  traceContext: attestationSpan.context,
                  route,
                  idempotencyKey,
                  signal,
                }),
            ),
            signal,
            phase,
            burnTxHash,
          );
          phase = transition(phase, { type: "ATTESTATION_READY" });
          attestationHash = attestation.attestation ?? undefined;
          if (tracksCosts) {
            costs = addProtocolFee(costs, attestation.message, params.from);
          }
          await report({
            phase,
            burnTxHash,
            attestationHash,
            transferMode,
            fee,
            ...withCosts(costs),
          });

          if (
            options.destinationSigner &&
            attestation.message &&
            attestation.attestation
          ) {
            const destinationSigner = options.destinationSigner;
            const message = attestation.message as `0x${string}`;
            const signature = attestation.attestation as `0x${string}`;
            throwIfAborted(signal, phase, burnTxHash);
            const mintStatus = await checkAlreadyMinted(
              destinationAdapter,
              attestation.message,
              network,
              params.to === "arc" ? arcRpcUrl : stellarRpcUrl,
            );
            if (mintStatus?.minted) {
              throw new AlreadyMintedError(
                `Burn ${burnTxHash} has already been minted on ${params.to}`,
                burnTxHash,
                mintStatus.mintTxHash,
                attestationHash,
              );
            }
            phase = transition(phase, { type: "MINT_STARTED" });
            await report({
              phase,
              burnTxHash,
              attestationHash,
              transferMode,
              fee,
            });
            const mint = await runInSpan(
              tracer,
              "parabola.phase.mint",
              {
                ...baseAttrs,
                "parabola.phase": "minting",
                "parabola.tx.burn": burnTxHash,
              },
              rootContext,
              async (mintPhaseSpan) => {
                const receipt = await runInSpan(
                  tracer,
                  "parabola.chain.submit",
                  {
                    ...baseAttrs,
                    "parabola.chain": params.to,
                    "parabola.chain.operation": "mint",
                    "parabola.tx.burn": burnTxHash,
                  },
                  mintPhaseSpan.context,
                  async (submitSpan) => {
                    const submitted = await destinationAdapter.mint({
                      from: params.from,
                      to: params.to,
                      network,
                      message,
                      attestation: signature,
                      signer: destinationSigner,
                      rpcUrl: params.to === "arc" ? arcRpcUrl : stellarRpcUrl,
                      retry,
                    });
                    submitSpan.setAttribute(
                      "parabola.tx.mint",
                      submitted.transactionHash,
                    );
                    return submitted;
                  },
                );
                mintPhaseSpan.setAttribute(
                  "parabola.tx.mint",
                  receipt.transactionHash,
                );
                return receipt;
              },
            );
            mintTxHash = mint.transactionHash;
            ownedRootSpan?.setAttribute("parabola.tx.mint", mintTxHash);
            phase = transition(phase, { type: "MINT_CONFIRMED" });
            if (tracksCosts) {
              costs = await addNetworkFee(
                costs,
                "mint",
                params.to,
                mintTxHash,
                network,
                params.to === "arc" ? arcRpcUrl : stellarRpcUrl,
              );
            }
            await report({
              phase,
              burnTxHash,
              attestationHash,
              mintTxHash,
              transferMode,
              fee,
              ...withCosts(costs),
            });
            status = "success";
          } else {
            phase = transition(phase, { type: "DEFERRED" });
            await report({
              phase,
              burnTxHash,
              attestationHash,
              transferMode,
              fee,
            });
          }
        } catch (err) {
          if (
            err instanceof TransferProgressError ||
            err instanceof AlreadyMintedError ||
            err instanceof TransferAbortedError
          ) {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          const code =
            err instanceof AttestationNotReadyError
              ? "ATTESTATION_NOT_READY"
              : undefined;
          transition(phase, { type: "RECOVERY_REQUIRED" });
          throw new TransferError(message, burnTxHash, attestationHash, code);
        }

        return {
          status,
          transferMode,
          burnTxHash,
          attestationHash: attestationHash ?? "",
          mintTxHash,
          fee,
          durationMs: Date.now() - start,
          ...withCosts(costs),
        };
      } catch (err) {
        ownedRootSpan?.recordError(err);
        throw err;
      } finally {
        ownedRootSpan?.end();
      }
    },

    async completeMint(
      params: CompleteMintParams,
      runOptions?: TransferRunOptions,
    ): Promise<CompleteMintResult> {
      const report = progressReporter(runOptions?.onProgress);
      const network = params.network ?? "mainnet";
      const route = `${params.from}->${params.to}`;
      const idempotencyKey = runOptions?.idempotencyKey;
      const options = params.options ?? {};
      const pollInterval =
        options.pollInterval ?? params.pollInterval ?? DEFAULT_POLL_INTERVAL_MS;
      const pollTimeout =
        options.pollTimeout ?? params.pollTimeout ?? DEFAULT_POLL_TIMEOUT_MS;
      const stellarRpcUrl = options.stellarRpcUrl ?? params.stellarRpcUrl;
      const arcRpcUrl = options.arcRpcUrl ?? params.arcRpcUrl;
      const retry = retryContext(options.retry, runOptions?.metrics);
      const signal = runOptions?.signal ?? options.signal;

      const baseAttrs = transferAttributes(
        params.from,
        params.to,
        network,
        idempotencyKey,
        { "parabola.tx.burn": params.burnTxHash },
      );
      const ownedRootSpan: SettlementSpan | undefined = runOptions?.traceContext
        ? undefined
        : tracer.startSpan("parabola.complete_mint", baseAttrs);
      const rootContext: TraceContext | undefined =
        runOptions?.traceContext ?? ownedRootSpan?.context;

      let phase: TransferPhase = "burned";
      let costs: TransferCosts = { networkFees: [] };

      try {
        throwIfAborted(signal, phase, params.burnTxHash);
        phase = transition(phase, { type: "ATTESTATION_STARTED" });
        await report({ phase, burnTxHash: params.burnTxHash });
        const attestation = await abortablePoll(
          runInSpan(
            tracer,
            "parabola.phase.attestation",
            { ...baseAttrs, "parabola.phase": "attesting" },
            rootContext,
            (attestationSpan) =>
              deps.attestations.poll({
                source: params.from,
                transactionHash: params.burnTxHash,
                network,
                pollInterval,
                pollTimeout,
                traceContext: attestationSpan.context,
                route,
                idempotencyKey,
                signal,
              }),
          ),
          signal,
          phase,
          params.burnTxHash,
        );
        phase = transition(phase, { type: "ATTESTATION_READY" });

        if (!attestation.message || !attestation.attestation) {
          throw new AttestationNotReadyError(
            `Iris returned no attestation for burn ${params.burnTxHash}`,
            params.burnTxHash,
          );
        }
        if (tracksCosts) {
          costs = addProtocolFee(costs, attestation.message, params.from);
        }
        await report({
          phase,
          burnTxHash: params.burnTxHash,
          attestationHash: attestation.attestation,
          ...withCosts(costs),
        });

        const mintStatus = await checkAlreadyMinted(
          deps.chains[params.to],
          attestation.message,
          network,
          params.to === "arc" ? arcRpcUrl : stellarRpcUrl,
        );
        if (mintStatus?.minted) {
          if (options.treatAlreadyMintedAsSuccess) {
            phase = transition(phase, { type: "MINT_STARTED" });
            phase = transition(phase, { type: "MINT_CONFIRMED" });
            await report({
              phase,
              burnTxHash: params.burnTxHash,
              attestationHash: attestation.attestation,
              mintTxHash: mintStatus.mintTxHash,
              ...withCosts(costs),
            });
            return {
              mintTxHash: mintStatus.mintTxHash ?? "",
              attestationHash: attestation.attestation,
              alreadyMinted: true,
              ...withCosts(costs),
            };
          }
          throw new AlreadyMintedError(
            `Burn ${params.burnTxHash} has already been minted on ${params.to}`,
            params.burnTxHash,
            mintStatus.mintTxHash,
            attestation.attestation,
          );
        }

        if (params.to === "stellar") {
          const { forwardRecipient } = decodeCctpMessage(attestation.message);
          if (!forwardRecipient) {
            throw new Error(
              `Burn ${params.burnTxHash} carries no readable Stellar forward recipient, so the account this mint would pay cannot be determined. Refusing to submit a mint to an unknown destination.`,
            );
          }
          if (deps.chains.stellar.assertCanReceive) {
            const assertCanReceive = deps.chains.stellar.assertCanReceive;
            await runInSpan(
              tracer,
              "parabola.chain.read",
              {
                ...baseAttrs,
                "parabola.chain": "stellar",
                "parabola.chain.operation": "assert_can_receive",
              },
              rootContext,
              () =>
                assertCanReceive({
                  recipient: forwardRecipient,
                  network,
                  rpcUrl: stellarRpcUrl,
                  retry,
                }),
            );
          }
        }

        throwIfAborted(signal, phase, params.burnTxHash);
        phase = transition(phase, { type: "MINT_STARTED" });
        await report({
          phase,
          burnTxHash: params.burnTxHash,
          attestationHash: attestation.attestation,
        });
        const message = attestation.message as `0x${string}`;
        const signature = attestation.attestation as `0x${string}`;
        const mint = await runInSpan(
          tracer,
          "parabola.phase.mint",
          { ...baseAttrs, "parabola.phase": "minting" },
          rootContext,
          async (mintPhaseSpan) => {
            const receipt = await runInSpan(
              tracer,
              "parabola.chain.submit",
              {
                ...baseAttrs,
                "parabola.chain": params.to,
                "parabola.chain.operation": "mint",
              },
              mintPhaseSpan.context,
              async (submitSpan) => {
                const submitted = await deps.chains[params.to].mint({
                  from: params.from,
                  to: params.to,
                  network,
                  message,
                  attestation: signature,
                  signer: params.signer,
                  rpcUrl: params.to === "arc" ? arcRpcUrl : stellarRpcUrl,
                  retry,
                });
                submitSpan.setAttribute(
                  "parabola.tx.mint",
                  submitted.transactionHash,
                );
                return submitted;
              },
            );
            mintPhaseSpan.setAttribute(
              "parabola.tx.mint",
              receipt.transactionHash,
            );
            return receipt;
          },
        );
        ownedRootSpan?.setAttribute("parabola.tx.mint", mint.transactionHash);
        phase = transition(phase, { type: "MINT_CONFIRMED" });
        if (tracksCosts) {
          costs = await addNetworkFee(
            costs,
            "mint",
            params.to,
            mint.transactionHash,
            network,
            params.to === "arc" ? arcRpcUrl : stellarRpcUrl,
          );
        }
        await report({
          phase,
          burnTxHash: params.burnTxHash,
          attestationHash: attestation.attestation,
          mintTxHash: mint.transactionHash,
          ...withCosts(costs),
        });

        return {
          mintTxHash: mint.transactionHash,
          attestationHash: attestation.attestation,
          ...withCosts(costs),
        };
      } catch (err) {
        ownedRootSpan?.recordError(err);
        if (
          err instanceof TransferProgressError ||
          err instanceof AlreadyMintedError ||
          err instanceof TransferAbortedError
        ) {
          throw err;
        }
        transition(phase, { type: "RECOVERY_REQUIRED" });
        throw err;
      } finally {
        ownedRootSpan?.end();
      }
    },

    async resolveBurn(params: ResolveBurnParams): Promise<ResolvedBurn> {
      const network = params.network ?? "mainnet";
      return runInSpan(
        tracer,
        "parabola.resolve_burn",
        {
          "parabola.from": params.from,
          "parabola.network": network,
          "parabola.tx.burn": params.burnTxHash,
        },
        undefined,
        async (span) => {
          const attestation = await deps.attestations.read({
            source: params.from,
            transactionHash: params.burnTxHash,
            network,
            traceContext: span.context,
          });

          if (!attestation.message) {
            throw new AttestationNotReadyError(
              `Iris has indexed burn ${params.burnTxHash} but returned no message for it`,
              params.burnTxHash,
            );
          }

          return {
            ...decodeCctpMessage(attestation.message),
            attestation: attestation.attestation,
          };
        },
      );
    },

    simulateTransfer(
      params: SimulateTransferParams,
    ): Promise<SimulateTransferReport> {
      return simulateTransferWithDeps(deps, params);
    },
  };
}
