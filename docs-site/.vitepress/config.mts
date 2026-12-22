import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitepress";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const moduleLabels: Record<string, string> = {
  index: "@asctp/parabola",
  execution: "execution",
  indexer: "indexer",
  runtime: "runtime",
  api: "api",
  observability: "observability",
  conformance: "conformance",
  providers: "providers",
  webhooks: "webhooks",
};

const groupLabels: Record<string, string> = {
  classes: "Classes",
  functions: "Functions",
  interfaces: "Interfaces",
  "type-aliases": "Type aliases",
  variables: "Variables",
};

function apiSidebar() {
  const apiDir = join(root, "api");
  if (!existsSync(apiDir)) return [];
  return Object.entries(moduleLabels)
    .filter(([name]) => existsSync(join(apiDir, name)))
    .map(([name, label]) => ({
      text: label,
      link: `/api/${name}/`,
      collapsed: true,
      items: Object.entries(groupLabels)
        .filter(([group]) => existsSync(join(apiDir, name, group)))
        .map(([group, groupLabel]) => ({
          text: groupLabel,
          collapsed: true,
          items: readdirSync(join(apiDir, name, group))
            .filter((file) => file.endsWith(".md"))
            .sort()
            .map((file) => ({
              text: file.replace(/\.md$/, ""),
              link: `/api/${name}/${group}/${file.replace(/\.md$/, "")}`,
            })),
        })),
    }));
}

function adrSidebar() {
  const file = join(root, "adr-entries.json");
  if (!existsSync(file)) return [];
  const entries = JSON.parse(readFileSync(file, "utf8")) as { name: string; title: string }[];
  return entries.map((entry) => ({
    text: entry.title,
    link: `/reference/adr/${entry.name}`,
  }));
}

const guide = [
  {
    text: "Start here",
    items: [
      { text: "Getting started", link: "/guide/getting-started" },
      { text: "Arc to Stellar", link: "/guide/arc-to-stellar" },
      { text: "Stellar to Arc", link: "/guide/stellar-to-arc" },
      { text: "Fees and amounts", link: "/guide/fees-and-amounts" },
      { text: "Handling errors", link: "/guide/errors" },
    ],
  },
  {
    text: "Going further",
    items: [
      { text: "How it works", link: "/guide/how-it-works" },
      { text: "Checking a Stellar recipient", link: "/guide/stellar-recipients" },
      { text: "Completing a burn", link: "/guide/completing-a-burn" },
      { text: "Integration guide", link: "/guide/integration" },
    ],
  },
  {
    text: "Running in production",
    items: [
      { text: "Operations, CLI, and observability", link: "/guide/operations" },
      { text: "Webhooks", link: "/guide/webhooks" },
      { text: "Provider conformance", link: "/guide/conformance" },
      { text: "Configuration and operations", link: "/guide/configuration" },
    ],
  },
];

export default defineConfig({
  title: "Parabola",
  description:
    "Documentation for Parabola, settlement infrastructure for native USDC across chains on Circle's CCTP V2.",
  base: "/docs/",
  cleanUrls: false,
  lastUpdated: false,
  outDir: "../website/dist/docs",
  srcExclude: ["node_modules/**", "README.md"],
  ignoreDeadLinks: [/^\/api\//],
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/docs/favicon.svg" }],
    ["meta", { name: "theme-color", content: "#0e1218" }],
  ],
  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/getting-started", activeMatch: "/guide/" },
      { text: "Concepts", link: "/concepts/architecture", activeMatch: "/concepts/" },
      { text: "API", link: "/api/", activeMatch: "/api/" },
      { text: "Reference", link: "/reference/compatibility", activeMatch: "/reference/" },
      { text: "npm", link: "https://www.npmjs.com/package/@asctp/parabola" },
    ],
    sidebar: {
      "/guide/": guide,
      "/concepts/": [
        { text: "Concepts", items: [{ text: "Architecture", link: "/concepts/architecture" }] },
      ],
      "/api/": [{ text: "API reference", link: "/api/", items: apiSidebar() }],
      "/reference/": [
        {
          text: "Reference",
          items: [
            { text: "Compatibility policy", link: "/reference/compatibility" },
            { text: "CLI reference", link: "/reference/cli" },
            { text: "Changelog", link: "/reference/changelog" },
          ],
        },
        {
          text: "Architecture decisions",
          link: "/reference/adr/",
          items: adrSidebar(),
        },
      ],
    },
    socialLinks: [{ icon: "github", link: "https://github.com/ASCTP/parabola" }],
    search: { provider: "local" },
    outline: { level: [2, 3] },
    footer: {
      message: "Released under the MIT License.",
      copyright: "If Parabola is useful to you, consider starring the ASCTP/parabola repository.",
    },
  },
});
