/**
 * Crash and resume matrix for the durable executor (#138).
 *
 * Every side effect the executor performs (store writes, lease operations,
 * the burn, the attestation read, and the mint) goes through a crash
 * injector. A clean run records the ordered list of side effects, and the
 * matrix then replays the transfer once per side effect and position, killing
 * the process either just before the call or just after it returned, which is
 * the "lost response" case: the effect happened but the process never learned
 * of it. A crash is modelled as process death: once it fires, every further
 * call from that run throws without effect, so no catch block can persist
 * anything.
 *
 * Recovery is what an operator deployment does after a restart: once the dead
 * owner's lease expires, a fresh executor retries with the same idempotency
 * key; if it reports the transfer in progress, the reconciler is fed the burn
 * and mint evidence the indexer would read from the chains, and the executor
 * runs again.
 *
 * Two windows cannot be resolved without an operator, and the matrix pins
 * them: a record persisted as `burning` whose burn never reached the chain
 * (the executor cannot tell an unsent burn from an unindexed one, so it must
 * not burn again), and a record persisted as `minting` whose mint never
 * reached the chain (the executor deliberately does not resume an
 * indeterminate mint). In both the guarantee that matters still holds: no
 * second burn and no second mint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TransferRecord,
  TransferStore,
} from "../../src/execution/contracts.js";
import { TransferConflictError } from "../../src/execution/errors.js";
import { executeTransfer } from "../../src/execution/executor.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { reconcileTransfer } from "../../src/execution/reconciler.js";
import type {
  AttestationAdapter,
  ChainAdapter,
  SettlementDependencies,
} from "../../src/kernel/contracts.js";
import { createSettlementKernel } from "../../src/kernel/kernel.js";
import type {
  ChainId,
  TransferParams,
  TransferSpeed,
} from "../../src/types.js";
import { toRawAmount } from "../../src/utils/amount.js";
import { buildBurnMessage } from "../helpers/cctp-message.js";

const KEY = "order-crash-1";
const LEASE_MS = 1_000;
const AMOUNT = "25";
const STELLAR_RECIPIENT =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const ARC_RECIPIENT = "0x2222222222222222222222222222222222222222";
const ARC_SOURCE = "0x1111111111111111111111111111111111111111";
const STELLAR_SOURCE =
  "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";
const FAST_FEE_BPS = 2;

class SimulatedCrash extends Error {
  constructor(readonly point: string) {
    super(`simulated crash at ${point}`);
    this.name = "SimulatedCrash";
  }
}

type CrashWhen = "before" | "after";

interface CrashTarget {
  index: number;
  when: CrashWhen;
}

/** Counts side effects and kills the "process" at one of them. */
class CrashInjector {
  readonly trace: string[] = [];
  dead = false;

  constructor(private readonly target?: CrashTarget) {}

  async around<T>(label: string, effect: () => Promise<T>): Promise<T> {
    if (this.dead) {
      throw new SimulatedCrash(`${label} (after death)`);
    }
    const index = this.trace.length;
    this.trace.push(label);
    if (this.target?.index === index && this.target.when === "before") {
      this.dead = true;
      throw new SimulatedCrash(`before ${label}`);
    }
    const value = await effect();
    if (this.target?.index === index && this.target.when === "after") {
      this.dead = true;
      throw new SimulatedCrash(`after ${label}`);
    }
    return value;
  }
}

interface SimBurn {
  txHash: string;
  from: ChainId;
  to: ChainId;
  amountRaw: bigint;
  recipient: string;
  source: string;
}

interface SimMint {
  txHash: string;
  burnTxHash: string;
  chain: ChainId;
}

/** The chains and Iris, shared by every process in one case. */
class SimulatedNetwork {
  readonly burns: SimBurn[] = [];
  readonly mints: SimMint[] = [];

  burnFor(txHash: string): SimBurn | undefined {
    return this.burns.find((burn) => burn.txHash === txHash);
  }
}

function attestationFor(burnTxHash: string): `0x${string}` {
  return `0x${Buffer.from(burnTxHash, "utf8").toString("hex")}`;
}

function burnFromAttestation(attestation: string): string {
  return Buffer.from(attestation.slice(2), "hex").toString("utf8");
}

function dependencies(
  sim: SimulatedNetwork,
  crash: CrashInjector,
): SettlementDependencies {
  const chain = (id: ChainId): ChainAdapter => ({
    chain: id,
    burn: (request) =>
      crash.around(`${id}.burn`, async () => {
        const txHash = `${id}-burn-${sim.burns.length + 1}`;
        sim.burns.push({
          txHash,
          from: request.from,
          to: request.to,
          amountRaw: request.amountRaw,
          recipient: request.recipient,
          source:
            "publicKey" in request.signer
              ? request.signer.publicKey
              : ARC_SOURCE,
        });
        return { transactionHash: txHash };
      }),
    mint: (request) =>
      crash.around(`${id}.mint`, async () => {
        const burnTxHash = burnFromAttestation(request.attestation);
        if (!sim.burnFor(burnTxHash)) {
          throw new Error(`no burn ${burnTxHash} to mint`);
        }
        // CCTP marks a message nonce used on receipt; a second mint reverts.
        if (sim.mints.some((mint) => mint.burnTxHash === burnTxHash)) {
          throw new Error(`nonce for ${burnTxHash} already used`);
        }
        const txHash = `${id}-mint-${sim.mints.length + 1}`;
        sim.mints.push({ txHash, burnTxHash, chain: id });
        return { transactionHash: txHash };
      }),
    async assertCanReceive() {},
  });

  const record = (transactionHash: string) => {
    const burn = sim.burnFor(transactionHash);
    if (!burn) {
      throw new Error(`Iris has not indexed ${transactionHash}`);
    }
    return {
      status: "complete" as const,
      message: buildBurnMessage(
        burn.to === "stellar" ? { forwardRecipient: burn.recipient } : {},
      ),
      attestation: attestationFor(transactionHash),
    };
  };

  const attestations: AttestationAdapter = {
    read: (request) =>
      crash.around("iris.read", async () => record(request.transactionHash)),
    poll: (request) =>
      crash.around("iris.poll", async () => record(request.transactionHash)),
  };

  return {
    chains: { arc: chain("arc"), stellar: chain("stellar") },
    attestations,
    fees: { fastTransferFeeBps: async () => FAST_FEE_BPS },
  };
}

function crashingStore(
  inner: TransferStore,
  crash: CrashInjector,
): TransferStore {
  return {
    get: (key) => inner.get(key),
    list: () => inner.list(),
    create: (record) =>
      crash.around(`store.create(${record.phase})`, () => inner.create(record)),
    put: (record) =>
      crash.around(`store.put(${record.phase})`, () => inner.put(record)),
    delete: (key) => crash.around("store.delete", () => inner.delete(key)),
    claim: (key, owner, leaseMs) =>
      crash.around("store.claim", () => inner.claim(key, owner, leaseMs)),
    renew: (key, owner, leaseMs) =>
      crash.around("store.renew", () => inner.renew(key, owner, leaseMs)),
    release: (key, owner) =>
      crash.around("store.release", () => inner.release(key, owner)),
  };
}

interface Scenario {
  from: ChainId;
  to: ChainId;
  speed: TransferSpeed;
}

function params(scenario: Scenario): TransferParams {
  const toStellar = scenario.to === "stellar";
  return {
    from: scenario.from,
    to: scenario.to,
    amount: AMOUNT,
    recipient: toStellar ? STELLAR_RECIPIENT : ARC_RECIPIENT,
    speed: scenario.speed,
    signer:
      scenario.from === "arc"
        ? { walletClient: { account: { address: ARC_SOURCE } } }
        : { publicKey: STELLAR_SOURCE, signTransaction: async () => "" },
    options: {
      destinationSigner: toStellar
        ? { publicKey: STELLAR_RECIPIENT, signTransaction: async () => "" }
        : { walletClient: { account: { address: ARC_RECIPIENT } } },
    },
  } as unknown as TransferParams;
}

/**
 * The indexer's evidence path: match on-chain burns to the stored transfer by
 * source, recipient, and amount, and mints by burn hash, then reconcile.
 */
async function reconcileFromChain(
  store: TransferStore,
  sim: SimulatedNetwork,
  record: TransferRecord,
): Promise<void> {
  const burn =
    (record.burnTxHash && sim.burnFor(record.burnTxHash)) ||
    sim.burns.find(
      (candidate) =>
        candidate.from === record.from &&
        candidate.to === record.to &&
        candidate.recipient === record.recipient &&
        candidate.source === record.sourceAddress &&
        candidate.amountRaw === toRawAmount(record.amount, record.from),
    );
  if (!burn) {
    return;
  }
  const mint = sim.mints.find((item) => item.burnTxHash === burn.txHash);
  await reconcileTransfer(store, {
    idempotencyKey: record.idempotencyKey,
    evidence: {
      burnTxHash: burn.txHash,
      ...(mint ? { mintTxHash: mint.txHash } : {}),
    },
  });
}

interface CaseOutcome {
  sim: SimulatedNetwork;
  record: TransferRecord | undefined;
  recovered: "executor" | "reconciler" | "stuck";
  crashed: boolean;
}

async function runCase(
  scenario: Scenario,
  target?: CrashTarget,
): Promise<CaseOutcome & { trace: string[] }> {
  const sim = new SimulatedNetwork();
  const inner = new MemoryTransferStore();
  const crash = new CrashInjector(target);

  try {
    await executeTransfer(
      createSettlementKernel(dependencies(sim, crash)),
      crashingStore(inner, crash),
      params(scenario),
      { idempotencyKey: KEY, owner: "process-1", leaseMs: LEASE_MS },
    );
  } catch (err) {
    if (!crash.dead) {
      throw err;
    }
  }
  // A crash inside the final lease release is swallowed by the executor's
  // finally block, but the process is still dead at that point.
  const crashed = crash.dead;
  const trace = [...crash.trace];

  // Restart: the dead owner's lease runs out, then a fresh process resumes.
  vi.setSystemTime(Date.now() + LEASE_MS * 10);
  const healthy = new CrashInjector();
  const kernel = createSettlementKernel(dependencies(sim, healthy));
  const resume = () =>
    executeTransfer(kernel, inner, params(scenario), {
      idempotencyKey: KEY,
      owner: "process-2",
      leaseMs: LEASE_MS,
    });

  let recovered: CaseOutcome["recovered"] = "executor";
  try {
    await resume();
  } catch (err) {
    if (
      !(err instanceof TransferConflictError) ||
      err.reason !== "in_progress"
    ) {
      throw err;
    }
    await reconcileFromChain(inner, sim, err.record);
    recovered = "reconciler";
    try {
      await resume();
    } catch (again) {
      if (
        !(again instanceof TransferConflictError) ||
        again.reason !== "in_progress"
      ) {
        throw again;
      }
      recovered = "stuck";
    }
  }

  return { sim, record: await inner.get(KEY), recovered, crashed, trace };
}

const SCENARIOS: Scenario[] = [
  { from: "arc", to: "stellar", speed: "standard" },
  { from: "arc", to: "stellar", speed: "fast" },
  { from: "stellar", to: "arc", speed: "standard" },
  { from: "stellar", to: "arc", speed: "fast" },
];

function expectedTrace(scenario: Scenario): string[] {
  return [
    "store.claim",
    "store.create(planned)",
    "store.put(burning)",
    "store.renew",
    "store.put(burning)",
    `${scenario.from}.burn`,
    "store.renew",
    "store.put(burned)",
    "iris.poll",
    "store.renew",
    "store.put(attested)",
    "store.renew",
    "store.put(minting)",
    `${scenario.to}.mint`,
    "store.renew",
    "store.put(minted)",
    "store.put(minted)",
    "store.release",
  ];
}

/**
 * The state the dead process left behind, derived from the side effects that
 * completed: the last phase it persisted and whether the burn and mint landed.
 */
function stuckPhase(
  scenario: Scenario,
  trace: readonly string[],
  index: number,
  when: CrashWhen,
): "burning" | "minting" | undefined {
  const completed = trace.slice(0, when === "after" ? index + 1 : index);
  let persisted: string | undefined;
  for (const label of completed) {
    const match = /^store\.(?:put|create)\((\w+)\)$/.exec(label);
    if (match) {
      persisted = match[1];
    }
  }
  if (persisted === "burning" && !completed.includes(`${scenario.from}.burn`)) {
    return "burning";
  }
  if (persisted === "minting" && !completed.includes(`${scenario.to}.mint`)) {
    return "minting";
  }
  return undefined;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_700_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(SCENARIOS)(
  "crash and resume matrix: $from → $to ($speed)",
  (scenario) => {
    it("enumerates every side effect of a clean transfer", async () => {
      const outcome = await runCase(scenario);
      // A new side effect changes this list and must get a matrix entry.
      expect(outcome.trace).toEqual(expectedTrace(scenario));
      expect(outcome.crashed).toBe(false);
      expect(outcome.record?.phase).toBe("minted");
    });

    const points = expectedTrace(scenario).flatMap((label, index) =>
      (["before", "after"] as const).map((when) => ({ label, index, when })),
    );

    it.each(points)(
      "crash $when #$index $label",
      async ({ index, when, label }) => {
        const outcome = await runCase(scenario, { index, when });
        const { sim, record } = outcome;

        expect(outcome.crashed).toBe(true);
        expect(outcome.trace.at(-1)).toBe(label);
        expect(sim.burns.length).toBeLessThanOrEqual(1);
        expect(sim.mints.length).toBeLessThanOrEqual(1);

        const stuck = stuckPhase(
          scenario,
          expectedTrace(scenario),
          index,
          when,
        );
        if (stuck) {
          // Ambiguous to the executor: it refuses to repeat the side effect and
          // the chain offers no evidence, so the record waits for an operator.
          expect(outcome.recovered).toBe("stuck");
          expect(record?.phase).toBe(stuck);
          expect(record?.result).toBeUndefined();
          expect(record?.mintTxHash).toBeUndefined();
          expect(sim.mints).toHaveLength(0);
          if (stuck === "burning") {
            expect(sim.burns).toHaveLength(0);
            expect(record?.burnTxHash).toBeUndefined();
          } else {
            expect(sim.burns).toHaveLength(1);
            expect(record?.burnTxHash).toBe(sim.burns[0]?.txHash);
          }
          return;
        }

        expect(record?.phase).toBe("minted");
        const [burn] = sim.burns;
        const [mint] = sim.mints;
        expect(burn).toBeDefined();
        expect(mint).toBeDefined();
        expect(record?.burnTxHash).toBe(burn?.txHash);
        expect(record?.mintTxHash).toBe(mint?.txHash);
        expect(mint?.burnTxHash).toBe(burn?.txHash);
        expect(mint?.chain).toBe(scenario.to);
        expect(burn?.amountRaw).toBe(toRawAmount(AMOUNT, scenario.from));
        expect(record?.result?.status).toBe("success");
      },
    );
  },
);
