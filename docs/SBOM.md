# Software Bill of Materials (SBOM)

Every `@asctp/parabola` release attaches a CycloneDX 1.5 JSON Software Bill of Materials (`sbom.cdx.json`) to its GitHub Release and links it in the release notes.

## Where to find it

For any release tag `vX.Y.Z`:

- **GitHub Releases page:** `https://github.com/ASCTP/parabola/releases/tag/vX.Y.Z`
- **Direct download:** `https://github.com/ASCTP/parabola/releases/download/vX.Y.Z/sbom.cdx.json`

## What it contains

- **Format:** CycloneDX `1.5` JSON (`bomFormat: "CycloneDX"`, `specVersion: "1.5"`).
- **Scope:** Production runtime dependency graph only (`dependencies` and installed `optionalDependencies` reachable from `@asctp/parabola`). Development-only tooling (`devDependencies` such as `vitest`, `tsup`, `typescript`, and `@biomejs/biome`) is excluded.
- **Per-component metadata:** Package name, resolved version, Package URL (`purl`), declared SPDX license(s), and dependency edges (`dependencies[]`).

## Generating and verifying locally

Generate `sbom.cdx.json` in the repository root:

```bash
pnpm sbom
```

Write to a custom path or stdout:

```bash
pnpm sbom --out dist/sbom.cdx.json
pnpm sbom --stdout
```

Verify the SBOM structure and confirm every production dependency declares a license (this check also runs in CI on every pull request):

```bash
pnpm sbom:check
```
