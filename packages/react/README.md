# @asctp/parabola-react

React state machines and hooks for estimating, starting, tracking, and completing USDC transfers with `@asctp/parabola`.

## Installation

```bash
pnpm add @asctp/parabola @asctp/parabola-react react
```

## Features

- Typed discriminated-union state machine (`idle`, `signing`, `burning`, `attesting`, `minting`, `success`, `pending`, `error`) via `transferHookReducer`.
- `AbortSignal`-aware query runner (`runCancellableQuery`) safe under React StrictMode and component unmount.
- Zero runtime dependencies; `react` and `@asctp/parabola` are peer dependencies.
