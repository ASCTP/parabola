import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A small, dependency-free fuzz runner. Every input comes from a seeded generator, so a run is
 * reproduced exactly by its seed: `FUZZ_SEED=<seed> pnpm vitest run tests/fuzz`.
 *
 * Environment:
 *   FUZZ_SEED          the seed (default: a fixed one, so `pnpm test` is deterministic)
 *   FUZZ_BUDGET_MS     time budget per decoder (default 300)
 *   FUZZ_MAX_CASES     upper bound on cases per decoder (default 2000)
 *   FUZZ_ARTIFACT_DIR  where a failing input is written, for CI to upload
 */
export const FUZZ_SEED = Number(process.env.FUZZ_SEED ?? 0x5eed_1234);
export const FUZZ_BUDGET_MS = Number(process.env.FUZZ_BUDGET_MS ?? 300);
export const FUZZ_MAX_CASES = Number(process.env.FUZZ_MAX_CASES ?? 2_000);
/** No single decode may take longer than this, measured as the fastest of a few re-runs. */
export const MAX_DECODE_MS = 50;
/** A vitest timeout that leaves room for the budget, for the tests that run the fuzzer. */
export const FUZZ_TEST_TIMEOUT_MS = FUZZ_BUDGET_MS + 30_000;

/** mulberry32: a fast, seeded 32-bit generator. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export type Mutation = "flip" | "truncate" | "extend" | "splice" | "random";
const MUTATIONS: readonly Mutation[] = [
  "flip",
  "truncate",
  "extend",
  "splice",
  "random",
];

function int(next: () => number, below: number): number {
  return Math.floor(next() * below);
}

function randomBytes(next: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = int(next, 256);
  return out;
}

/** One mutated input from the corpus: flipped bits, a truncation, an extension, a splice of two entries, or random bytes. */
export function mutate(
  next: () => number,
  corpus: readonly Uint8Array[],
): { kind: Mutation; bytes: Uint8Array } {
  const kind = MUTATIONS[int(next, MUTATIONS.length)] ?? "random";
  const base = corpus[int(next, corpus.length)] ?? new Uint8Array();
  switch (kind) {
    case "flip": {
      const bytes = Uint8Array.from(base);
      const flips = 1 + int(next, 8);
      for (let i = 0; i < flips && bytes.length > 0; i++) {
        const at = int(next, bytes.length);
        bytes[at] = (bytes[at] ?? 0) ^ (1 << int(next, 8));
      }
      return { kind, bytes };
    }
    case "truncate":
      return { kind, bytes: base.slice(0, int(next, base.length + 1)) };
    case "extend": {
      const tail = randomBytes(next, 1 + int(next, 64));
      const bytes = new Uint8Array(base.length + tail.length);
      bytes.set(base);
      bytes.set(tail, base.length);
      return { kind, bytes };
    }
    case "splice": {
      const other = corpus[int(next, corpus.length)] ?? new Uint8Array();
      const head = base.slice(0, int(next, base.length + 1));
      const tail = other.slice(int(next, other.length + 1));
      const bytes = new Uint8Array(head.length + tail.length);
      bytes.set(head);
      bytes.set(tail, head.length);
      return { kind, bytes };
    }
    default:
      return { kind, bytes: randomBytes(next, int(next, 512)) };
  }
}

export interface FuzzReport {
  seed: number;
  cases: number;
}

/**
 * Runs `check` on the corpus itself, then on mutated inputs until the time budget or the case cap
 * is reached. A failing input is thrown with the seed and case number, and written to
 * FUZZ_ARTIFACT_DIR when set.
 */
export function fuzz(
  name: string,
  corpus: readonly Uint8Array[],
  check: (bytes: Uint8Array) => void,
  options: {
    seed?: number;
    budgetMs?: number;
    maxCases?: number;
    /** Where a failing input is written; null writes nothing. Defaults to FUZZ_ARTIFACT_DIR. */
    artifactDir?: string | null;
  } = {},
): FuzzReport {
  const seed = options.seed ?? FUZZ_SEED;
  const budgetMs = options.budgetMs ?? FUZZ_BUDGET_MS;
  const maxCases = options.maxCases ?? FUZZ_MAX_CASES;
  const artifactDir =
    options.artifactDir === undefined
      ? process.env.FUZZ_ARTIFACT_DIR
      : (options.artifactDir ?? undefined);
  const next = rng(seed);
  const deadline = Date.now() + budgetMs;
  let cases = 0;

  const timed = (bytes: Uint8Array): number => {
    const started = performance.now();
    check(bytes);
    return performance.now() - started;
  };
  const run = (bytes: Uint8Array, kind: string) => {
    cases++;
    let took = 0;
    try {
      took = timed(bytes);
      // A garbage collection or a busy machine can stall one call. Only an input that is slow
      // every time it is decoded counts.
      for (let retry = 0; retry < 3 && took > MAX_DECODE_MS; retry++) {
        took = Math.min(took, timed(bytes));
      }
    } catch (err) {
      fail(name, seed, cases, kind, bytes, err, artifactDir);
    }
    if (took > MAX_DECODE_MS) {
      fail(
        name,
        seed,
        cases,
        kind,
        bytes,
        new Error(`decode took ${took.toFixed(1)} ms`),
        artifactDir,
      );
    }
  };

  for (const entry of corpus) run(entry, "corpus");
  while (cases < maxCases && Date.now() < deadline) {
    const { kind, bytes } = mutate(next, corpus);
    run(bytes, kind);
  }
  return { seed, cases };
}

function fail(
  name: string,
  seed: number,
  caseNumber: number,
  kind: string,
  bytes: Uint8Array,
  cause: unknown,
  dir: string | undefined,
): never {
  const hex = Buffer.from(bytes).toString("hex");
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${name}-seed${seed}-case${caseNumber}.json`),
      JSON.stringify(
        { name, seed, case: caseNumber, kind, hex, error: String(cause) },
        null,
        2,
      ),
    );
  }
  throw new Error(
    `${name}: case ${caseNumber} (${kind}) failed with seed ${seed}: ${String(cause)}
input: 0x${hex}`,
    { cause },
  );
}
