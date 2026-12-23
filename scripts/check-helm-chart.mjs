import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const chart = join(root, "deploy", "helm", "parabola");
const fixturesDir = join(chart, "ci");
const helm = process.env.HELM_BIN ?? "helm";

function run(args, expectSuccess) {
  const result = spawnSync(helm, args, {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.error) {
    throw result.error;
  }
  const ok = result.status === 0;
  if (ok !== expectSuccess) {
    throw new Error(
      `helm ${args.join(" ")} exited with ${result.status}\n${output}`,
    );
  }
  return output;
}

run(["version"], true);

const fixtures = readdirSync(fixturesDir)
  .filter((name) => /^values-.*\.yaml$/.test(name))
  .sort();
if (fixtures.length === 0) {
  throw new Error("No fixture values files found");
}

for (const fixture of fixtures) {
  const file = join(fixturesDir, fixture);
  run(["lint", chart, "-f", file], true);
  const rendered = run(["template", "parabola", chart, "-f", file], true);
  if (!rendered.includes("kind: Deployment")) {
    throw new Error(`Fixture ${fixture} did not render a Deployment`);
  }
  console.log(`ok ${fixture}`);
}

const negativeCases = [
  {
    name: "rejects no store mode",
    args: ["template", "parabola", chart, "--set", "store.file.enabled=false"],
    expected: "exactly one store mode",
  },
  {
    name: "rejects two store modes",
    args: [
      "template",
      "parabola",
      chart,
      "--set",
      "store.postgres.enabled=true",
      "--set",
      "store.postgres.existingSecret=postgres",
    ],
    expected: "exactly one store mode",
  },
  {
    name: "rejects inline api token",
    args: ["template", "parabola", chart, "--set", "api.token=inline"],
    expected: "Additional property token is not allowed",
  },
  {
    name: "rejects inline auth token",
    args: ["template", "parabola", chart, "--set", "api.auth.token=inline"],
    expected: "Additional property token is not allowed",
  },
  {
    name: "requires a postgres secret reference",
    args: [
      "template",
      "parabola",
      chart,
      "--set",
      "store.file.enabled=false",
      "--set",
      "store.postgres.enabled=true",
    ],
    expected: "store.postgres.existingSecret is required",
  },
  {
    name: "requires a remote store secret reference",
    args: [
      "template",
      "parabola",
      chart,
      "--set",
      "store.file.enabled=false",
      "--set",
      "store.remote.enabled=true",
      "--set",
      "store.remote.url=http://store:8788",
    ],
    expected: "store.remote.existingSecret is required",
  },
];

for (const testCase of negativeCases) {
  const output = run(testCase.args, false);
  if (!output.includes(testCase.expected)) {
    throw new Error(
      `${testCase.name}: expected output to contain ${JSON.stringify(testCase.expected)}\n${output}`,
    );
  }
  console.log(`ok ${testCase.name}`);
}

console.log(`Helm chart checks passed for ${fixtures.length} fixtures`);
