// Builds the documentation for release tags, each under /docs/v<version>/, with the
// newest release also at /docs/, and writes the versions.json manifest that the version
// selector reads. Each snapshot is built from its tag, so later changes never reach it.
//
//   node scripts/docs-versions.mjs build [--out <dir>] [tag ...]
//     Builds the given tags, or every release tag. Default out: website/dist/docs.
//   node scripts/docs-versions.mjs check [--out <dir>]
//     Fails if a manifest entry does not resolve to a built page.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SITE_BASE = "/docs/";
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Release tags, newest first. Anything that is not vX.Y.Z is ignored. */
export function releaseTags(tags) {
  const parse = (tag) => RELEASE_TAG.exec(tag)?.slice(1).map(Number);
  return tags
    .filter((tag) => parse(tag))
    .sort((left, right) => {
      const [a, b] = [parse(left), parse(right)];
      return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
    });
}

/** The newest release is served at the site root; the others under v<version>/. */
export function manifestFor(tags, base = SITE_BASE) {
  const releases = releaseTags(tags);
  if (releases.length === 0) {
    throw new Error("No release tags to build documentation for");
  }
  const version = (tag) => tag.slice(1);
  return {
    latest: version(releases[0]),
    versions: releases.map((tag, index) => ({
      version: version(tag),
      path: index === 0 ? base : `${base}${tag}/`,
    })),
  };
}

/** Manifest paths with no index.html under outDir. Empty when every link resolves. */
export function brokenManifestLinks(outDir, manifest, base = SITE_BASE) {
  return manifest.versions
    .map((entry) => entry.path)
    .filter((path) => {
      if (!path.startsWith(base)) {
        return true;
      }
      return !existsSync(join(outDir, path.slice(base.length), "index.html"));
    });
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

// Tags from before versioned docs carry no docs-site, or one that cannot take a base or
// skip missing pages. Their content is built with the current site tooling.
function prepareTooling(checkout) {
  const site = join(checkout, "docs-site");
  if (!existsSync(join(site, "scripts", "api.mjs"))) {
    rmSync(site, { recursive: true, force: true });
    cpSync(join(root, "docs-site"), site, {
      recursive: true,
      filter: (source) =>
        !/[\\/](node_modules|guide|concepts|reference|api|cache|dist)$/.test(
          source,
        ),
    });
  }
  for (const dir of ["", "docs-site"]) {
    const target = join(checkout, dir, "node_modules");
    if (!existsSync(target)) {
      // Windows junctions need no symlink privilege and take absolute targets.
      symlinkSync(
        join(root, dir, "node_modules"),
        target,
        process.platform === "win32" ? "junction" : "dir",
      );
    }
  }
}

function buildSnapshot(tag, base, outDir) {
  const checkout = mkdtempSync(join(tmpdir(), `parabola-docs-${tag}-`));
  // An export of the tag, so nothing from the working tree reaches the snapshot.
  execFileSync("tar", ["-x", "-C", checkout], {
    input: execFileSync("git", ["archive", tag], {
      cwd: root,
      maxBuffer: 1 << 30,
    }),
  });
  try {
    prepareTooling(checkout);
    const site = join(checkout, "docs-site");
    const env = {
      ...process.env,
      PARABOLA_DOCS_BASE: base,
      PARABOLA_DOCS_OUT_DIR: outDir,
      PARABOLA_DOCS_VERSION: tag.slice(1),
      PARABOLA_DOCS_MANIFEST: `${SITE_BASE}versions.json`,
    };
    const run = (...args) =>
      execFileSync(process.execPath, args, {
        cwd: site,
        env,
        stdio: "inherit",
      });
    run("scripts/sync.mjs");
    run("scripts/api.mjs");
    run(
      join(site, "node_modules", "vitepress", "bin", "vitepress.js"),
      "build",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

function build(tags, outDir) {
  const manifest = manifestFor(git("tag", "--list", "v*").split("\n"));
  const requested = releaseTags(
    tags.length > 0
      ? tags
      : manifest.versions.map((entry) => `v${entry.version}`),
  );
  for (const tag of requested) {
    const entry = manifest.versions.find(
      (candidate) => `v${candidate.version}` === tag,
    );
    if (!entry) {
      throw new Error(`${tag} is not a release tag in this repository`);
    }
    // Built aside and copied in, so a build never clears other versions' directories.
    const staging = mkdtempSync(join(tmpdir(), "parabola-docs-out-"));
    try {
      buildSnapshot(tag, `${SITE_BASE}${tag}/`, staging);
      cpSync(staging, join(outDir, tag), { recursive: true });
      if (entry.path === SITE_BASE) {
        rmSync(staging, { recursive: true, force: true });
        buildSnapshot(tag, SITE_BASE, staging);
        cpSync(staging, outDir, { recursive: true });
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  writeFileSync(
    join(outDir, "versions.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

function check(outDir) {
  const manifest = JSON.parse(
    readFileSync(join(outDir, "versions.json"), "utf8"),
  );
  const broken = brokenManifestLinks(outDir, manifest);
  if (broken.length > 0) {
    throw new Error(`Manifest links with no built page: ${broken.join(", ")}`);
  }
  console.log(
    `All ${manifest.versions.length} documentation versions resolve.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  const outIndex = rest.indexOf("--out");
  const outDir = resolve(
    outIndex === -1
      ? join(root, "website", "dist", "docs")
      : rest[outIndex + 1],
  );
  const tags =
    outIndex === -1
      ? rest
      : rest.filter((_, index) => index !== outIndex && index !== outIndex + 1);
  if (command === "build") {
    build(tags, outDir);
  } else if (command === "check") {
    check(outDir);
  } else {
    throw new Error(
      "Usage: node scripts/docs-versions.mjs build|check [--out <dir>] [tag ...]",
    );
  }
}
