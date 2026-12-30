# Compatibility policy

This document describes what Parabola considers public API, how versions change, and which runtimes it supports.

## Public API

The public API is everything reachable through the package entry points listed in `exports` in `package.json`:

- `@asctp/parabola`
- `@asctp/parabola/execution`
- `@asctp/parabola/indexer`
- `@asctp/parabola/runtime`
- `@asctp/parabola/api`
- `@asctp/parabola/observability`
- `@asctp/parabola/conformance`
- `@asctp/parabola/providers`
- `@asctp/parabola/webhooks`

It also includes the `parabola` command line interface: command names, option names, `--output table|json|ndjson` (and the `--json` alias), the structured error format (`code`, `message`, and `context`), stdout/stderr stream separation (results on stdout, diagnostics and errors on stderr), and the exit code contract (`0` success, `1` runtime/batch failure, `2` usage error, `3` not found, `4` conflict, `5` upstream failure, `6` partial batch success).

The HTTP routes served by `createApiServer()` and `createStoreServer()`, the webhook signature format, the metric names, and the on-disk layout of the file stores are public as well.

### Webhook event schema versioning

Every transfer webhook payload carries an integer `schemaVersion` (currently `1`) and has a published Draft 2020-12 JSON Schema under `schemas/webhooks/v1/` (shipped in the npm package and documentation site).

- Adding an optional field to a webhook event payload is non-breaking and stays within the current `schemaVersion`.
- Removing, renaming, or changing the type of an existing field requires bumping `schemaVersion`.
- When `schemaVersion` increases, Parabola continues emitting the previous schema version for existing endpoints for at least **6 months (or 2 minor releases, whichever is longer)**, announced in `CHANGELOG.md`, so receivers can migrate without downtime.

Anything not exported from an entry point is internal. Importing from `dist/` paths, or from files that are not listed in `exports`, is unsupported and can change in any release.

### Public API surface reports

Every entry point above has a committed API Extractor report under `api-reports/` (configured in `api-extractor/`). Internal helpers marked with an `@internal` TSDoc release tag are excluded from public reports.

- CI runs `pnpm api:check` after `pnpm build` and fails if any public export or type signature differs from the committed reports.
- The publish workflow also runs `pnpm api:check` and refuses to publish when reports are out of date.
- When making an intentional public API change, regenerate the reports with `pnpm build && pnpm api:update`, commit the updated `api-reports/*.api.md` files, and record the change in `CHANGELOG.md` under `## [Unreleased]` (enforced in CI by `pnpm api:check-changelog`).

## Versioning

Parabola follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the major version is 0, a minor release can contain breaking changes and a patch release contains only fixes. Every breaking change is marked **Breaking** in the changelog and states what to change when upgrading. Once the package reaches 1.0.0, breaking changes only ship in major releases.

The following are always breaking:

- Removing or renaming an export, a CLI command or option, an HTTP route, or a metric name.
- Narrowing an accepted type or tightening validation so that previously valid input is rejected.
- Changing the signed webhook payload or signature scheme.
- Changing the file store layout without reading the previous layout.

The following are not breaking:

- Adding an export, an optional parameter, a CLI option, a route, or a field to a JSON response.
- Adding a metric or a log field.
- Fixing behavior that contradicted the documentation.
- Raising the minimum patch level of a supported dependency.

## Supported runtimes

Parabola supports the active and maintenance Node.js LTS lines that are at or above the `engines` range in `package.json`, which is currently Node 20 and later.

| Runtime | Versions covered in CI | Status | Verification |
| :--- | :--- | :--- | :--- |
| Node.js 20 | 20.x | **Supported** | Full unit test suite, typecheck, lint, build |
| Node.js 22 | 22.x | **Supported** | Full unit test suite, coverage gate, typecheck, lint, build |
| Node.js 24 | 24.x | **Supported** | Full unit test suite, typecheck, lint, build, packed-tarball smoke suite |
| Bun | 1.x (latest) | **Best effort** | Packed-tarball smoke suite (`pnpm smoke:runtime -- --runtime bun`) |
| Deno | 2.x (latest) | **Best effort** | Packed-tarball smoke suite (`pnpm smoke:runtime -- --runtime deno`, Node compatibility mode) |

The packed-tarball smoke suite (`scripts/pack-and-smoke.mjs` + `scripts/runtime-smoke.mjs`) packs `@asctp/parabola` with `npm pack`, installs the tarball into an isolated directory, imports every public entry point, signs and verifies a webhook payload, exercises all four file-based stores, and starts both the operations API and store HTTP servers to verify live requests.

Dropping support for a Node.js line is a minor release while the major version is 0 and a major release afterwards. It is announced in the changelog at least one release in advance.

Parabola publishes ESM and CommonJS builds with type declarations. TypeScript consumers should use a version that is not older than the one in `devDependencies`.

## Supported networks

Parabola supports Circle's Arc network and Stellar through CCTP V2, on mainnet and testnet. Contract addresses and domain identifiers in `src/constants.ts` are verified against live networks in CI. A change to an address or domain identifier is a release note item, because it changes where funds move.

## Deprecation

A deprecated export keeps working for at least one minor release. The deprecation is documented in the changelog and marked with a `@deprecated` JSDoc tag that names the replacement. Removal follows the versioning rules above.

## Security fixes

Security fixes ship in a patch release of the latest minor version. See [SECURITY.md](SECURITY.md) for reporting instructions.

## Releases

Maintainers cut releases from `main` by tagging a version. The publish workflow runs lint, format, typecheck, tests with coverage, and build, publishes to npm with provenance, and creates a GitHub release from the matching changelog section. The steps are listed in [CONTRIBUTING.md](CONTRIBUTING.md#releasing).

If Parabola is useful to you, consider starring the [ASCTP/parabola](https://github.com/ASCTP/parabola) repository.
