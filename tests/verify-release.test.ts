import { describe, expect, it } from "vitest";
import {
  EXPECTED_CERT_IDENTITY_REGEXP,
  EXPECTED_OIDC_ISSUER,
  buildCosignVerifyArgs,
  // @ts-expect-error the release verification script is plain JavaScript without declarations
} from "../scripts/verify-release.mjs";

describe("Sigstore release verification", () => {
  it("builds cosign verify-blob arguments with expected issuer and identity regexp", () => {
    const args = buildCosignVerifyArgs(
      "asctp-parabola-0.5.0.tgz",
      "asctp-parabola-0.5.0.tgz.sigstore.json",
    );

    expect(args).toEqual([
      "verify-blob",
      "--bundle",
      "asctp-parabola-0.5.0.tgz.sigstore.json",
      "--certificate-oidc-issuer",
      EXPECTED_OIDC_ISSUER,
      "--certificate-identity-regexp",
      EXPECTED_CERT_IDENTITY_REGEXP,
      "asctp-parabola-0.5.0.tgz",
    ]);

    const regex = new RegExp(EXPECTED_CERT_IDENTITY_REGEXP);
    expect(
      regex.test(
        "https://github.com/ASCTP/parabola/.github/workflows/publish.yml@refs/tags/v0.5.0",
      ),
    ).toBe(true);
    expect(
      regex.test(
        "https://github.com/evil/parabola/.github/workflows/publish.yml@refs/tags/v0.5.0",
      ),
    ).toBe(false);
  });
});
