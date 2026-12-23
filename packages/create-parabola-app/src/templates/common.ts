import {
  FREIGHTER_VERSION,
  NEXT_VERSION,
  NODE_TYPES_VERSION,
  PARABOLA_VERSION,
  PG_TYPES_VERSION,
  PG_VERSION,
  REACT_VERSION,
  STELLAR_SDK_VERSION,
  TSX_VERSION,
  TYPESCRIPT_VERSION,
  VIEM_VERSION,
} from "../versions.js";
import type { ScaffoldOptions, TemplateName } from "../types.js";

export type TemplateFiles = Record<string, string>;

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function packageJson(value: Record<string, unknown>): string {
  return json(value);
}

export function tsconfig(
  options: {
    include?: string[];
    compilerOptions?: Record<string, unknown>;
  } = {},
): string {
  return packageJson({
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noUncheckedIndexedAccess: true,
      esModuleInterop: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
      resolveJsonModule: true,
      declaration: false,
      outDir: "dist",
      rootDir: ".",
      types: ["node"],
      ...options.compilerOptions,
    },
    include: options.include ?? ["src", "scripts", "parabola.config.ts"],
    exclude: ["dist", "node_modules"],
  });
}

export function parabolaConfigSource(
  options: ScaffoldOptions,
  template: TemplateName,
): string {
  const includeWorker = template !== "next";
  return `export type ParabolaTemplate = "backend" | "next" | "worker";
export type StoreKind = "file" | "postgres";
export type NetworkName = "testnet" | "mainnet";

export const config = {
  template: ${JSON.stringify(template)} as ParabolaTemplate,
  store: ${JSON.stringify(options.store)} as StoreKind,
  network: ${JSON.stringify(options.network)} as NetworkName,
  dataDir: ".parabola",${
    includeWorker
      ? `
  worker: {
    intervalMs: 15000,
  },`
      : ""
  }${
    template === "backend"
      ? `
  api: {
    host: "127.0.0.1",
    port: 8787,
  },`
      : ""
  }
} as const;
`;
}

export function envExampleSource(
  options: ScaffoldOptions,
  template: TemplateName,
): string {
  const lines = [
    "# Copy this file to .env and fill in values locally.",
    "# Never commit real secrets. Generated projects use testnet by default.",
    `PARABOLA_NETWORK=${options.network}`,
  ];
  if (template === "next") {
    lines.push(`NEXT_PUBLIC_PARABOLA_NETWORK=${options.network}`);
    lines.push("");
  } else {
    lines.push("ARC_PRIVATE_KEY=");
    lines.push("STELLAR_SECRET_KEY=");
    lines.push("ARC_START_BLOCK=0");
    lines.push("STELLAR_START_LEDGER=0");
    lines.push("ARC_CONFIRMATIONS=12");
    lines.push("");
  }
  if (template === "backend") {
    lines.push("PARABOLA_API_TOKEN=");
    lines.push("PARABOLA_WEBHOOK_SECRET=");
    lines.push("");
  }
  if (options.store === "postgres") {
    lines.push("DATABASE_URL=");
    lines.push("");
  }
  return `${lines.join("\n")}`;
}

export function gitignoreSource(): string {
  return [
    "node_modules/",
    "dist/",
    ".next/",
    ".env",
    ".parabola/",
    "coverage/",
    "",
  ].join("\n");
}

export function dockerfileSource(
  template: TemplateName,
  options: ScaffoldOptions,
): string {
  if (template === "next") {
    return `FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json ./
RUN corepack enable && pnpm install
COPY . .
RUN pnpm build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/.next ./.next
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/public ./public
EXPOSE 3000
CMD ["pnpm", "start"]
`;
  }
  const port = template === "backend" ? "\nEXPOSE 8787" : "";
  return `FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN corepack enable && pnpm install
COPY . .
RUN pnpm build
ENV NODE_ENV=production
ENV PARABOLA_NETWORK=${options.network}${port}
CMD ["pnpm", "start"]
`;
}

export function commonDependencies(): Record<string, string> {
  return {
    "@asctp/parabola": PARABOLA_VERSION,
    viem: VIEM_VERSION,
  };
}

export function commonDevDependencies(): Record<string, string> {
  return {
    "@types/node": NODE_TYPES_VERSION,
    tsx: TSX_VERSION,
    typescript: TYPESCRIPT_VERSION,
  };
}

export function backendPackage(options: ScaffoldOptions): string {
  const dependencies: Record<string, string> = {
    ...commonDependencies(),
    "@stellar/stellar-sdk": STELLAR_SDK_VERSION,
  };
  if (options.store === "postgres") {
    dependencies.pg = PG_VERSION;
  }
  const devDependencies: Record<string, string> = {
    ...commonDevDependencies(),
  };
  if (options.store === "postgres") {
    devDependencies["@types/pg"] = PG_TYPES_VERSION;
  }
  return packageJson({
    name:
      options.targetDir.split(/[\\/]/).filter(Boolean).pop() ?? "parabola-app",
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      build: "tsc -p tsconfig.json",
      start: "node dist/src/index.js",
      worker: "node dist/src/worker.js",
      transfer: "node dist/scripts/transfer.js",
      dev: "tsx src/index.ts",
      test: "node --test tests/*.test.mjs",
      typecheck: "tsc --noEmit -p tsconfig.json",
      "check:config": "node scripts/check-config.mjs",
    },
    dependencies,
    devDependencies,
  });
}

export function workerPackage(options: ScaffoldOptions): string {
  const dependencies: Record<string, string> = { ...commonDependencies() };
  if (options.store === "postgres") {
    dependencies.pg = PG_VERSION;
  }
  const devDependencies: Record<string, string> = {
    ...commonDevDependencies(),
  };
  if (options.store === "postgres") {
    devDependencies["@types/pg"] = PG_TYPES_VERSION;
  }
  return packageJson({
    name:
      options.targetDir.split(/[\\/]/).filter(Boolean).pop() ??
      "parabola-worker",
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      build: "tsc -p tsconfig.json",
      start: "node dist/src/index.js",
      "worker:once": "node dist/scripts/run-once.js",
      dev: "tsx src/index.ts",
      test: "node --test tests/*.test.mjs",
      typecheck: "tsc --noEmit -p tsconfig.json",
      "check:config": "node scripts/check-config.mjs",
    },
    dependencies,
    devDependencies,
  });
}

export function nextPackage(options: ScaffoldOptions): string {
  const name =
    options.targetDir.split(/[\\/]/).filter(Boolean).pop() ??
    "parabola-next-app";
  return packageJson({
    name,
    version: "0.1.0",
    private: true,
    scripts: {
      dev: "next dev",
      build: "next build",
      start: "next start",
      test: "node --test tests/*.test.mjs",
      typecheck: "tsc --noEmit",
      "check:config": "node scripts/check-config.mjs",
    },
    dependencies: {
      "@asctp/parabola": PARABOLA_VERSION,
      "@stellar/freighter-api": FREIGHTER_VERSION,
      next: NEXT_VERSION,
      react: REACT_VERSION,
      "react-dom": REACT_VERSION,
      viem: VIEM_VERSION,
    },
    devDependencies: {
      "@types/node": NODE_TYPES_VERSION,
      "@types/react": REACT_VERSION,
      "@types/react-dom": REACT_VERSION,
      typescript: TYPESCRIPT_VERSION,
    },
  });
}

export function checkConfigScript(template: TemplateName): string {
  return `import { readFile } from "node:fs/promises";

const config = await readFile(new URL("../parabola.config.js", import.meta.url), "utf8").catch(
  () => readFile(new URL("../parabola.config.ts", import.meta.url), "utf8"),
);
if (!config.includes('network: "testnet"') && !config.includes('network: "mainnet"')) {
  throw new Error("parabola.config did not declare a network");
}
if (!config.includes('template: "${template}"')) {
  throw new Error("parabola.config did not declare the expected template");
}
console.log("Parabola configuration is valid.");
`;
}

export function readmeSource(
  template: TemplateName,
  options: ScaffoldOptions,
): string {
  const title =
    template === "backend"
      ? "Parabola Backend App"
      : template === "next"
        ? "Parabola Next.js App"
        : "Parabola Worker";
  const purpose =
    template === "backend"
      ? "This project wires a durable Parabola runtime, indexer worker, authenticated operations API, signed webhook receiver, and a transfer script."
      : template === "next"
        ? "This project is a Next.js app with React hooks and browser wallet connections for Arc and Stellar transfers."
        : "This project runs only the Parabola indexer worker for Arc and Stellar events.";
  const scripts =
    template === "next"
      ? `- \`pnpm dev\` starts the Next.js development server
- \`pnpm build\` builds the production app
- \`pnpm start\` serves the production build
- \`pnpm test\` runs the generated project tests`
      : template === "backend"
        ? `- \`pnpm build\` compiles TypeScript to \`dist/\`
- \`pnpm start\` starts the API and webhook receiver
- \`pnpm worker\` runs the indexer worker
- \`pnpm transfer\` runs the transfer script
- \`pnpm test\` runs the generated project tests`
        : `- \`pnpm build\` compiles TypeScript to \`dist/\`
- \`pnpm start\` runs the indexer worker continuously
- \`pnpm worker:once\` runs one indexer cycle
- \`pnpm test\` runs the generated project tests`;
  const portInfo =
    template === "backend"
      ? "\nThe API listens on port 8787 by default and requires `PARABOLA_API_TOKEN`. The webhook receiver listens on port 8788 and requires `PARABOLA_WEBHOOK_SECRET`.\n"
      : "";
  return `# ${title}

${purpose}

Generated with template \`${template}\`, store \`${options.store}\`, and network \`${options.network}\`.

## Getting started

\`\`\`bash
pnpm install
cp .env.example .env
# Fill in .env locally. Never commit secrets.
pnpm build
pnpm test
\`\`\`

## Scripts

${scripts}

## Configuration

The project configuration lives in \`parabola.config.ts\`. It defaults to **testnet** so a fresh project never moves real funds. Set \`PARABOLA_NETWORK=mainnet\` only when you are ready to move real USDC.${portInfo}
## Environment

\`.env.example\` contains empty placeholders only. It includes no secrets and no real keys. Copy it to \`.env\` and supply values on your machine or through your deployment environment.

## Docker

\`\`\`bash
docker build -t ${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")} .
docker run --env-file .env -p 8787:8787 ${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}
\`\`\`

## Scaffolder non-interactive mode

Generate another project without prompts:

\`\`\`bash
npx create-parabola-app my-app --template ${template} --store ${options.store} --network ${options.network}
\`\`\`

Supported flags: \`--template backend|next|worker\`, \`--store file|postgres\`, \`--network testnet|mainnet\`, \`--yes\`, \`--force\`, \`--dir <path>\`.
`;
}

export function sharedTestSource(
  template: TemplateName,
  options: ScaffoldOptions,
): string {
  const extra =
    template === "next"
      ? `test("next template includes hooks and wallet connection", async () => {
  const files = [
    "src/hooks/useArcWallet.ts",
    "src/hooks/useStellarWallet.ts",
    "src/hooks/useTransfer.ts",
    "src/lib/arcWallet.ts",
    "src/lib/stellarWallet.ts",
    "app/page.tsx",
  ];
  for (const file of files) {
    await readFile(new URL(\`../\${file}\`, import.meta.url), "utf8");
  }
});`
      : template === "backend"
        ? `test("backend template includes runtime, api, webhooks and transfer script", async () => {
  const files = [
    "src/runtime.ts",
    "src/api.ts",
    "src/webhooks.ts",
    "src/worker.ts",
    "scripts/transfer.ts",
  ];
  for (const file of files) {
    await readFile(new URL(\`../\${file}\`, import.meta.url), "utf8");
  }
});`
        : `test("worker template only runs indexers", async () => {
  const files = ["src/worker.ts", "src/index.ts", "scripts/run-once.ts"];
  for (const file of files) {
    await readFile(new URL(\`../\${file}\`, import.meta.url), "utf8");
  }
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies["@asctp/parabola"], "${PARABOLA_VERSION}");
  assert.equal("next" in pkg.dependencies, false);
});`;
  return `import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("generated config defaults to the selected network", async () => {
  const config = await readFile(new URL("../parabola.config.ts", import.meta.url), "utf8");
  assert.match(config, /network: "${options.network}"/);
  assert.match(config, /template: "${template}"/);
  assert.match(config, /store: "${options.store}"/);
});

test(".env.example contains no secret values", async () => {
  const raw = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  for (const line of raw.split(/\\r?\\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const equals = trimmed.indexOf("=");
    assert.notEqual(equals, -1, \`missing = in \${trimmed}\`);
    const name = trimmed.slice(0, equals);
    const value = trimmed.slice(equals + 1).trim();
    if (/(PRIVATE_KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL)/.test(name)) {
      assert.equal(value, "", \`secret env value in \${name}\`);
    }
    assert.doesNotMatch(trimmed, /0x[0-9a-fA-F]{64}|S[A-Z2-7]{55}/);
  }
});

test("generated project has pinned current library versions", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies["@asctp/parabola"], "${PARABOLA_VERSION}");
  if (pkg.dependencies.viem) {
    assert.equal(pkg.dependencies.viem, "${VIEM_VERSION}");
  }
});

${extra}
`;
}
