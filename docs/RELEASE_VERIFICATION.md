# Release Artifact Verification

Every `@asctp/parabola` release is published with npm provenance and a keyless Sigstore signature bundle (`*.tgz.sigstore.json`) attached to the corresponding GitHub Release.

## Expected Signer Identity

- **OIDC Issuer:** `https://token.actions.githubusercontent.com`
- **Certificate Identity Regexp:** `^https://github\.com/ASCTP/parabola/\.github/workflows/publish\.yml@refs/tags/v`

## Verify npm Provenance

```bash
npm audit signatures
```

## Verify the GitHub Release Tarball with Cosign

Download the release tarball and its `.sigstore.json` bundle from `https://github.com/ASCTP/parabola/releases/tag/vX.Y.Z`, then run:

```bash
cosign verify-blob \
  --bundle asctp-parabola-X.Y.Z.tgz.sigstore.json \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  --certificate-identity-regexp "^https://github\.com/ASCTP/parabola/\.github/workflows/publish\.yml@refs/tags/v" \
  asctp-parabola-X.Y.Z.tgz
```

## Automated Verification Script

To download and verify the latest (or a specific) release automatically:

```bash
node scripts/verify-release.mjs
node scripts/verify-release.mjs --tag v0.5.0
```
