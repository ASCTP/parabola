import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

function src(relativePath: string): string {
  return fileURLToPath(new URL(relativePath, import.meta.url));
}

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@asctp\/parabola\/execution$/,
        replacement: src("./src/execution/index.ts"),
      },
      {
        find: /^@asctp\/parabola\/indexer$/,
        replacement: src("./src/indexer/index.ts"),
      },
      {
        find: /^@asctp\/parabola\/runtime$/,
        replacement: src("./src/runtime.ts"),
      },
      {
        find: /^@asctp\/parabola\/api$/,
        replacement: src("./src/api.ts"),
      },
      {
        find: /^@asctp\/parabola\/observability$/,
        replacement: src("./src/observability.ts"),
      },
      {
        find: /^@asctp\/parabola\/conformance$/,
        replacement: src("./src/conformance/index.ts"),
      },
      {
        find: /^@asctp\/parabola\/providers$/,
        replacement: src("./src/providers/index.ts"),
      },
      {
        find: /^@asctp\/parabola\/webhooks$/,
        replacement: src("./src/webhooks/index.ts"),
      },
      {
        find: /^@asctp\/parabola$/,
        replacement: src("./src/index.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "packages/react/tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/cli-entry.ts", "src/**/index.ts", "examples/**"],
      thresholds: {
        statements: 88,
        branches: 83,
        functions: 93,
        lines: 88,
      },
      reporter: ["text-summary", "text"],
    },
  },
});
