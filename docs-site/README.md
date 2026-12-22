# Parabola documentation

Source for the documentation site served at `/docs` on the Parabola website. The guide, concept, and reference pages are generated from the Markdown files at the repository root by `scripts/sync.mjs`, and the API reference is generated from the source by TypeDoc. Edit those source files, not the generated output.

## Versions

Each release has its own snapshot, built from its tag, so readers on an older release see only what that release has.

```bash
node scripts/docs-versions.mjs build            # every release tag
node scripts/docs-versions.mjs build v0.5.0     # one tag
node scripts/docs-versions.mjs check            # every version in the manifest has a built page
```

The output goes to `website/dist/docs` unless `--out` is given. Each release is built under `/docs/v<version>/`, and the newest is built again at `/docs/`. `versions.json` lists them, and the version selector and the banner on older versions read it when the page loads, so an old snapshot never needs a rebuild when a newer release comes out. A tag from before this tooling existed is built with the current site tooling over the tag's own README, guides, and source. Pages it does not have are left out.

The publish workflow builds the snapshot for each new tag and attaches it to that GitHub release as `parabola-docs-v<version>.tar.gz`, without changing older releases. A plain `pnpm docs:build` still builds the main branch at `/docs/` with no selector.

These variables control a build, and the script sets them:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PARABOLA_DOCS_BASE` | `/docs/` | Base path the site is served from |
| `PARABOLA_DOCS_OUT_DIR` | `../website/dist/docs` | Output directory |
| `PARABOLA_DOCS_VERSION` | unset | Release version. Unset means the main branch |
| `PARABOLA_DOCS_MANIFEST` | `<base>versions.json` | URL of the versions manifest |
