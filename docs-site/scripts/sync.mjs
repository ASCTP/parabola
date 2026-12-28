// Builds the guide, concept, and reference pages from the Markdown that already lives in
// the repository, so the README, INTEGRATION.md, ARCHITECTURE.md, COMPATIBILITY.md,
// CHANGELOG.md, and the ADRs stay the single source of truth. Nothing this script writes
// is committed. It splits the README into task-sized pages, copies the other documents,
// and rewrites links so they point at published pages or at the GitHub repository.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const site = join(here, "..");
const REPO = "https://github.com/ASCTP/parabola";
// A release snapshot links source files at its own tag rather than at main.
const REF = process.env.PARABOLA_DOCS_VERSION ? `v${process.env.PARABOLA_DOCS_VERSION}` : "main";

for (const dir of ["guide", "concepts", "reference"]) {
  rmSync(join(site, dir), { recursive: true, force: true });
}

const read = (file) => readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");
// Older releases lack some documents and README sections. Their snapshots skip those pages.
const has = (file) => existsSync(join(root, file));

function slug(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
}

// Splits Markdown into sections at "## " headings, ignoring fenced code.
function splitSections(markdown) {
  const sections = [];
  let current = { title: null, lines: [] };
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const heading = !fence && /^## (.+)$/.exec(line);
    if (heading) {
      sections.push(current);
      current = { title: heading[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return sections;
}

// README sections grouped into pages: [output path, page title, [section titles]].
const readmePages = [
  ["guide/getting-started", "Getting started", ["Installation", "Choosing a network"]],
  ["guide/arc-to-stellar", "Arc to Stellar", ["Arc to Stellar"]],
  ["guide/stellar-to-arc", "Stellar to Arc", ["Stellar to Arc"]],
  ["guide/fees-and-amounts", "Fees and amounts", ["Fee estimation", "Amounts and decimals"]],
  ["guide/how-it-works", "How it works", ["How it works"]],
  ["guide/stellar-recipients", "Checking a Stellar recipient", ["Checking a Stellar recipient before you transfer"]],
  ["guide/completing-a-burn", "Completing a burn", ["Completing a burn you did not create"]],
  ["guide/operations", "Operations, CLI, and observability", ["Operations API and CLI", "Observability"]],
  ["guide/webhooks", "Webhooks", ["Webhooks"]],
  ["guide/conformance", "Provider conformance", ["Provider conformance"]],
  ["guide/errors", "Handling errors", ["Handling errors"]],
  ["guide/configuration", "Configuration and operations", ["Environment variables", "Operational notes"]],
];

const adrFiles = (has("docs/adr") ? readdirSync(join(root, "docs", "adr")) : [])
  .filter((name) => /^\d{4}-.+\.md$/.test(name))
  .sort();

const publishedFiles = new Map(
  [
  ["README.md", "/guide/getting-started"],
  ["INTEGRATION.md", "/guide/integration"],
  ["ARCHITECTURE.md", "/concepts/architecture"],
  ["COMPATIBILITY.md", "/reference/compatibility"],
  ["CHANGELOG.md", "/reference/changelog"],
  ["src/cli-commands.ts", "/reference/cli"],
  ["docs/adr", "/reference/adr/"],
  ...adrFiles.map((name) => [`docs/adr/${name}`, `/reference/adr/${name.replace(/\.md$/, "")}`]),
].filter(([file]) => has(file)),
);

// Heading anchors in README sections map to the page that now holds them.
const anchorPage = new Map();
const readmeSections = splitSections(read("README.md"));
for (const [path, , titles] of readmePages) {
  for (const section of readmeSections) {
    if (!titles.includes(section.title)) continue;
    anchorPage.set(slug(section.title), `/${path}`);
    for (const line of section.lines) {
      const sub = /^#{3,4} (.+)$/.exec(line);
      if (sub) anchorPage.set(slug(sub[1].trim().replace(/`/g, "")), `/${path}`);
    }
  }
}

function githubUrl(path) {
  const clean = path.replace(/^\.?\//, "");
  const isFile = /\.[A-Za-z0-9]+$/.test(clean.split("/").pop() ?? "");
  return `${REPO}/${isFile ? "blob" : "tree"}/${REF}/${clean}`;
}

// Rewrites links in one source file. sourceDir is the file's directory relative to the repo root.
function rewriteLinks(markdown, sourceDir, ownPage) {
  let fence = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (/^```/.test(line)) fence = !fence;
      if (fence) return line;
      return line.replace(/\]\(([^)\s]+)\)/g, (match, target) => {
        if (target.startsWith(REPO + "/blob/main/")) {
          const [absPath, absHash = ""] = target.slice((REPO + "/blob/main/").length).split("#");
          const internal = publishedFiles.get(absPath);
          if (internal) return `](${internal}${absHash ? `#${absHash}` : ""})`;
        }
        if (/^(https?:|mailto:)/.test(target)) return match;
        if (target.startsWith("#")) {
          const page = anchorPage.get(target.slice(1));
          return page && page !== ownPage ? `](${page}${target})` : match;
        }
        const [pathPart, hash = ""] = target.split("#");
        const resolved = posix.normalize(posix.join(sourceDir, pathPart)).replace(/\/$/, "");
        const published = publishedFiles.get(resolved);
        if (published) {
          if (resolved === "README.md" && hash) {
            const page = anchorPage.get(hash);
            return page ? `](${page}#${hash})` : `](${REPO}#readme)`;
          }
          return `](${published}${hash ? `#${hash}` : ""})`;
        }
        return `](${githubUrl(resolved)}${hash ? `#${hash}` : ""})`;
      });
    })
    .join("\n");
}

function frontMatter(title) {
  return `---\ntitle: ${JSON.stringify(title)}\noutline: [2, 3]\n---\n\n`;
}

function write(relative, content) {
  const target = join(site, `${relative}.md`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

// README pages: the first section becomes the page heading, later ones stay as sections.
let guidePages = 0;
for (const [path, title, titles] of readmePages) {
  const sections = titles.flatMap((name) => readmeSections.filter((candidate) => candidate.title === name));
  if (!sections.some((section) => section.title === titles[0])) continue;
  guidePages += 1;
  const parts = sections.map(
    (section, index) => `${index === 0 ? "#" : "##"} ${index === 0 ? title : section.title}\n${section.lines.join("\n")}`,
  );
  write(path, frontMatter(title) + rewriteLinks(parts.join("\n"), "", `/${path}`).trim() + "\n");
}

// Whole documents.
const documents = [
  ["INTEGRATION.md", "guide/integration", "Integration guide"],
  ["ARCHITECTURE.md", "concepts/architecture", "Architecture"],
  ["COMPATIBILITY.md", "reference/compatibility", "Compatibility policy"],
  ["CHANGELOG.md", "reference/changelog", "Changelog"],
];
for (const [file, path, title] of documents.filter(([file]) => has(file))) {
  const body = read(file).replace(/^# .+\n+/, "");
  write(path, frontMatter(title) + `# ${title}\n\n` + rewriteLinks(body, "", `/${path}`).trim() + "\n");
}

// Architecture decision records.
const adrEntries = [];
for (const name of adrFiles) {
  const source = read(`docs/adr/${name}`);
  const heading = /^# (.+)$/m.exec(source);
  const title = heading ? heading[1].trim() : name;
  adrEntries.push({ name: name.replace(/\.md$/, ""), title });
  write(
    `reference/adr/${name.replace(/\.md$/, "")}`,
    frontMatter(title) + rewriteLinks(source, "docs/adr", `/reference/adr/${name}`).trim() + "\n",
  );
}
if (adrEntries.length > 0) write(
  "reference/adr/index",
  frontMatter("Architecture decision records") +
    "# Architecture decision records\n\nThe design decisions behind the kernel, the durable operation surface, provider conformance, webhook delivery, and the remote store.\n\n" +
    adrEntries.map((entry) => `- [${entry.title}](/reference/adr/${entry.name})`).join("\n") +
    "\n",
);

writeFileSync(join(site, "adr-entries.json"), JSON.stringify(adrEntries, null, 2));

// The CLI reference comes from the command definitions the CLI itself parses with.
if (has("scripts/cli-reference.mjs")) {
  execFileSync(process.execPath, [join(root, "scripts", "cli-reference.mjs"), join(site, "reference", "cli.md")], {
    stdio: "inherit",
  });
}
console.log(`Synced ${guidePages} guide pages, ${documents.filter(([file]) => has(file)).length} documents, ${adrEntries.length} ADRs.`);
