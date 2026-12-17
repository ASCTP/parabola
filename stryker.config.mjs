/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: "pnpm",
  plugins: ["@stryker-mutator/vitest-runner"],
  testRunner: "vitest",
  mutate: [
    "src/kernel/state.ts",
    "src/execution/executor.ts",
    "src/execution/reconciler.ts",
    "src/webhooks/signature.ts",
  ],
  vitest: {
    configFile: "vitest.config.ts",
  },
  reporters: ["progress", "clear-text", "html", "json"],
  htmlReporter: {
    fileName: "reports/mutation/mutation.html",
  },
  jsonReporter: {
    fileName: "reports/mutation/mutation.json",
  },
  ignoreStatic: true,
  cleanTempDir: "always",
  thresholds: {
    high: 85,
    low: 75,
    break: 70,
  },
  concurrency: 4,
};
