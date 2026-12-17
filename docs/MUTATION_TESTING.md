# Mutation Testing

Parabola uses [Stryker](https://stryker-mutator.io/) with `@stryker-mutator/vitest-runner` to measure how well the test suite detects real logic defects in safety-critical modules.

## Targeted Modules

Configured in `stryker.config.mjs`:

- `src/kernel/state.ts` — Transfer phase state machine and transition guards
- `src/execution/executor.ts` — Idempotent durable transfer execution, leasing, and recovery
- `src/execution/reconciler.ts` — On-chain burn/attestation/mint evidence reconciliation
- `src/webhooks/signature.ts` — HMAC webhook signing, verification, and replay protection

## Running Locally

```bash
# Run the full mutation suite across all 4 safety-critical modules
pnpm test:mutation

# Target a single file for faster iteration
pnpm exec stryker run --mutate src/kernel/state.ts
```

Reports are written to `reports/mutation/mutation.html` and `reports/mutation/mutation.json` (git-ignored).

## Scheduled CI & Artifacts

Mutation testing runs in `.github/workflows/mutation.yml` on a weekly schedule (`0 4 * * 0`, Sunday 04:00 UTC) and on demand via `workflow_dispatch` (never on every PR). The workflow fails if the overall mutation score drops below `thresholds.break` and uploads `reports/mutation/` as an artifact for 30 days.

## Baseline & Thresholds

| Threshold | Value | Meaning |
| --- | --- | --- |
| `high` | `85%` | Green badge / target quality bar |
| `low` | `75%` | Warning band |
| `break` | `70%` | Minimum score; CI fails below this |

### Baseline Recording

- `src/kernel/state.ts`: **100%** mutation score baseline (all transition guards, terminal-phase checks, and invalid-transition errors killed).
- Combined safety-critical suite break threshold: **70%**.

### Raising the Break Threshold

1. Run `pnpm test:mutation` and open `reports/mutation/mutation.html`.
2. Kill meaningful surviving mutants by adding targeted assertions in `tests/mutation-hardening.test.ts` or the module's dedicated test file.
3. Update `thresholds.break` in `stryker.config.mjs` to `floor(newScore) - 2` (leaving a small margin for refactorings) and record the new baseline here.

## Documented Equivalent Mutants (Ignore List)

The following categories of mutants are known equivalents and should not be chased with brittle tests:

| Module | Location / Pattern | Reason |
| --- | --- | --- |
| `src/execution/executor.ts` | `store.release(...).catch(() => undefined)` | Best-effort lease release in `finally` intentionally swallows cleanup errors so the primary result/error is preserved. |
| `src/execution/reconciler.ts` | `store.release(...).catch(() => undefined)` | Same best-effort lease release in `finally`. |
| `src/execution/executor.ts` | `record.updatedAt = Date.now()` timestamp arithmetic | Equivalent when tests run within the same millisecond tick unless a fake clock is forced. |
| `src/webhooks/signature.ts` | `timingSafeEqual` length pre-check | Removing the length check throws a `RangeError` inside `timingSafeEqual`, which is still caught as invalid signature — functionally equivalent to returning `false`. |
