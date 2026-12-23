# Bundle size budgets

CI bundles every published entry point independently with its dependencies, minifies the
result, and compares its Brotli-compressed size (quality 5) with the limits below.
The check also bundles `src/index.ts` for the browser with dependencies included; any
unresolvable Node built-in import fails the build.

The CI job prints the measured size for every entry point in its GitHub Actions job
summary. Budgets are intentionally ceilings rather than claimed measurements; keep them
close to the current baseline when changing package exports or adding dependencies.

| Entry point | Maximum Brotli size |
| --- | ---: |
| `@asctp/parabola` | 600 KiB |
| `@asctp/parabola/execution` | 400 KiB |
| `@asctp/parabola/indexer` | 400 KiB |
| `@asctp/parabola/runtime` | 800 KiB |
| `@asctp/parabola/api` | 500 KiB |
| `@asctp/parabola/observability` | 200 KiB |
| `@asctp/parabola/conformance` | 300 KiB |
| `@asctp/parabola/providers` | 300 KiB |
| `@asctp/parabola/webhooks` | 300 KiB |
| CLI (`parabola`) | 800 KiB |

The executable CLI entry point is the sole entry listed in `package.json`'s
`sideEffects` array. It invokes the command-line program at module load time; the SDK
entry points are import-safe and can be tree-shaken by downstream bundlers.
