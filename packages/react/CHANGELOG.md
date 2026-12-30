# Changelog

## [Unreleased]

### Added

- `arcSignerFromWagmi()` and `useArcSigner()`, which turn the wallet client wagmi provides into an `ArcSigner`. The signer switches the wallet to Arc (adding the chain if needed) and checks the selected account before every signature, and throws a typed `ArcSignerError` when either check fails.
- Initial `@asctp/parabola-react` package with typed transfer state machine (`transferHookReducer`, `TransferHookState`, `TransferHookAction`) and StrictMode/unmount-safe cancellable query runner (`runCancellableQuery`).
