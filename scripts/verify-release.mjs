import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = "ASCTP/parabola";
export const EXPECTED_OIDC_ISSUER =
  "https://token.actions.githubusercontent.com";
export const EXPECTED_CERT_IDENTITY_REGEXP =
  "^https://github\\.com/ASCTP/parabola/\\.github/workflows/publish\\.yml@refs/tags/v";

/**
 * Build the `cosign verify-blob` argument list for verifying a Parabola release tarball.
 */
export function buildCosignVerifyArgs(tarballPath, bundlePath) {
  return [
    "verify-blob",
    "--bundle",
    bundlePath,
    "--certificate-oidc-issuer",
    EXPECTED_OIDC_ISSUER,
    "--certificate-identity-regexp",
    EXPECTED_CERT_IDENTITY_REGEXP,
    tarballPath,
  ];
}

async function downloadFile(url, targetPath) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(
      `Failed to download ${url}: ${res.status} ${res.statusText}`,
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(targetPath, buf);
}

export async function verifyRelease(options = {}) {
  const tag = options.tag;
  const endpoint = tag
    ? `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${REPO}/releases/latest`;

  const headers = { accept: "application/vnd.github+json" };
  if (process.env.GH_TOKEN) {
    headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
  }

  const res = await fetch(endpoint, { headers });
  if (!res.ok) {
    throw new Error(
      `Failed to fetch release metadata from ${endpoint}: ${res.status} ${res.statusText}`,
    );
  }
  const release = await res.json();
  const assets = Array.isArray(release.assets) ? release.assets : [];

  const tarballAsset = assets.find((a) => a.name.endsWith(".tgz"));
  const bundleAsset = assets.find((a) => a.name.endsWith(".tgz.sigstore.json"));

  if (!tarballAsset || !bundleAsset) {
    throw new Error(
      `Release ${release.tag_name ?? tag ?? "latest"} is missing tarball (.tgz) or Sigstore bundle (.tgz.sigstore.json)`,
    );
  }

  const workDir = mkdtempSync(join(tmpdir(), "parabola-verify-release-"));
  try {
    const tarballPath = join(workDir, tarballAsset.name);
    const bundlePath = join(workDir, bundleAsset.name);
    await downloadFile(tarballAsset.browser_download_url, tarballPath);
    await downloadFile(bundleAsset.browser_download_url, bundlePath);

    const args = buildCosignVerifyArgs(tarballPath, bundlePath);
    execFileSync("cosign", args, { stdio: "inherit" });
    return {
      tag: release.tag_name,
      tarball: tarballAsset.name,
      bundle: bundleAsset.name,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const tagIdx = process.argv.indexOf("--tag");
  const tag = tagIdx !== -1 ? process.argv[tagIdx + 1] : undefined;
  verifyRelease({ tag })
    .then((result) => {
      process.stdout.write(
        `Verified ${result.tarball} for release ${result.tag}\n`,
      );
    })
    .catch((err) => {
      process.stderr.write(
        `Release verification failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
