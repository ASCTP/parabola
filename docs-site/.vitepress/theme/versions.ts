/** The manifest at /docs/versions.json, written by scripts/docs-versions.mjs. */
export interface VersionsManifest {
  latest: string;
  versions: { version: string; path: string }[];
}

/** True when this build is a release other than the latest. A main branch build has no version. */
export function isOutdated(
  current: string | undefined,
  manifest: VersionsManifest | undefined,
): boolean {
  return current !== undefined && manifest !== undefined && current !== manifest.latest;
}

export function pathOf(manifest: VersionsManifest, version: string): string | undefined {
  return manifest.versions.find((entry) => entry.version === version)?.path;
}

export function isManifest(value: unknown): value is VersionsManifest {
  const manifest = value as VersionsManifest;
  return (
    typeof manifest?.latest === "string" &&
    Array.isArray(manifest.versions) &&
    manifest.versions.every(
      (entry) => typeof entry?.version === "string" && typeof entry.path === "string",
    )
  );
}
