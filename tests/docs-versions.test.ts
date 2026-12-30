import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  isManifest,
  isOutdated,
  pathOf,
} from "../docs-site/.vitepress/theme/versions.js";
import {
  brokenManifestLinks,
  manifestFor,
  releaseTags,
  // @ts-expect-error the docs script is plain JavaScript without declarations
} from "../scripts/docs-versions.mjs";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A built site with an index.html in each of the given directories. */
function site(...pages: string[]): string {
  const outDir = mkdtempSync(join(tmpdir(), "parabola-docs-site-"));
  directories.push(outDir);
  for (const page of pages) {
    mkdirSync(join(outDir, page), { recursive: true });
    writeFileSync(join(outDir, page, "index.html"), "<html></html>");
  }
  return outDir;
}

describe("documentation versions manifest", () => {
  it("orders release tags newest first and ignores other tags", () => {
    expect(
      releaseTags(["v0.4.0", "v0.10.0", "v0.5.0", "v1.0.0-rc.1", "latest"]),
    ).toEqual(["v0.10.0", "v0.5.0", "v0.4.0"]);
  });

  it("serves the newest release at the root and the others by version", () => {
    expect(manifestFor(["v0.4.0", "v0.5.0"])).toEqual({
      latest: "0.5.0",
      versions: [
        { version: "0.5.0", path: "/docs/" },
        { version: "0.4.0", path: "/docs/v0.4.0/" },
      ],
    });
    expect(() => manifestFor(["main"])).toThrow("No release tags");
  });

  it("resolves every manifest link to a built page", () => {
    const manifest = manifestFor(["v0.4.0", "v0.5.0"]);
    expect(brokenManifestLinks(site(".", "v0.4.0"), manifest)).toEqual([]);
  });

  it("reports a version whose snapshot is missing", () => {
    const manifest = manifestFor(["v0.4.0", "v0.5.0", "v0.6.0"]);
    expect(brokenManifestLinks(site(".", "v0.4.0"), manifest)).toEqual([
      "/docs/v0.5.0/",
    ]);
    expect(
      brokenManifestLinks(site("."), {
        latest: "1.0.0",
        versions: [{ version: "1.0.0", path: "/elsewhere/" }],
      }),
    ).toEqual(["/elsewhere/"]);
  });
});

describe("site build", () => {
  it("runs the versioning step so every snapshot and versions.json reach the site", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const website = JSON.parse(
      readFileSync(join(root, "website", "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(website.scripts.build).toMatch(/docs-versions\.mjs build/);
    expect(website.scripts.build).not.toMatch(/parabola-docs build/);
  });
});

describe("version banner and selector", () => {
  const manifest = manifestFor(["v0.4.0", "v0.5.0"]);

  it("shows the banner only on a release older than the latest", () => {
    expect(isOutdated("0.4.0", manifest)).toBe(true);
    expect(isOutdated("0.5.0", manifest)).toBe(false);
    expect(isOutdated(undefined, manifest)).toBe(false);
    expect(isOutdated("0.4.0", undefined)).toBe(false);
  });

  it("finds the path the selector navigates to", () => {
    expect(pathOf(manifest, "0.4.0")).toBe("/docs/v0.4.0/");
    expect(pathOf(manifest, manifest.latest)).toBe("/docs/");
    expect(pathOf(manifest, "9.9.9")).toBeUndefined();
  });

  it("accepts only a well-formed manifest", () => {
    expect(isManifest(manifest)).toBe(true);
    expect(isManifest(undefined)).toBe(false);
    expect(isManifest({ latest: "0.5.0" })).toBe(false);
    expect(isManifest({ latest: "0.5.0", versions: [{ version: 5 }] })).toBe(
      false,
    );
  });
});
