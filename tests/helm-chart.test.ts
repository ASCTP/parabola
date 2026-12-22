import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const chartDir = join(process.cwd(), "deploy", "helm", "parabola");
const fixturesDir = join(chartDir, "ci");
const helm = process.env.HELM_BIN ?? "helm";
const helmAvailable = !spawnSync(helm, ["version"], {
  encoding: "utf8",
  shell: process.platform === "win32",
}).error;

function read(path: string): string {
  return readFileSync(join(chartDir, path), "utf8");
}

function fixtureFiles(): string[] {
  return readdirSync(fixturesDir)
    .filter((name) => /^values-.*\.yaml$/.test(name))
    .sort();
}

function fixtureStoreModes(text: string): string[] {
  const enabled: string[] = [];
  let inStore = false;
  let mode: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\S/.test(rawLine)) {
      inStore = rawLine.trim() === "store:";
      mode = undefined;
      continue;
    }
    if (!inStore) {
      continue;
    }
    const modeMatch = /^ {2}([a-zA-Z]+):\s*$/.exec(rawLine);
    if (modeMatch) {
      mode = modeMatch[1];
      continue;
    }
    if (mode !== undefined && /^ {4}enabled:\s*true\s*$/.test(rawLine)) {
      enabled.push(mode);
    }
  }
  return enabled;
}

function helmRun(args: string[]): {
  status: number | null;
  output: string;
} {
  const result = spawnSync(helm, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

describe("Helm chart for issue 201", () => {
  it("ships required chart metadata and values files", () => {
    expect(existsSync(join(chartDir, "Chart.yaml"))).toBe(true);
    expect(existsSync(join(chartDir, "values.yaml"))).toBe(true);
    expect(existsSync(join(chartDir, "values.schema.json"))).toBe(true);
    expect(existsSync(join(chartDir, "templates", "_helpers.tpl"))).toBe(true);
    expect(fixtureFiles()).toEqual(
      expect.arrayContaining([
        "values-file.yaml",
        "values-kind.yaml",
        "values-postgres.yaml",
        "values-remote.yaml",
      ]),
    );
    expect(read("Chart.yaml")).toContain("name: parabola");
    expect(read("Chart.yaml")).toContain("type: application");
  });

  it("enables exactly one store mode in every fixture", () => {
    const files = fixtureFiles();
    const modes = new Set<string>();
    for (const file of files) {
      const enabled = fixtureStoreModes(read(join("ci", file)));
      expect(enabled, file).toHaveLength(1);
      modes.add(enabled[0] as string);
    }
    expect(modes).toEqual(new Set(["file", "postgres", "remote"]));
  });

  it("validates store mode exclusivity and rejects inline secrets", () => {
    const helpers = read("templates/_helpers.tpl");
    expect(helpers).toContain("exactly one store mode must be enabled");
    expect(helpers).toContain("inline secret values are not allowed in values");
    expect(helpers).toContain("store.postgres.existingSecret is required");
    expect(helpers).toContain("store.remote.existingSecret is required");
    expect(read("templates/validate.yaml")).toContain(
      'include "parabola.validate"',
    );
  });

  it("does not expose inline secret fields in values or schema", () => {
    const values = read("values.yaml");
    const schema = JSON.parse(read("values.schema.json")) as {
      additionalProperties?: boolean;
    };
    expect(schema.additionalProperties).toBe(false);
    const inlineFields = values
      .split(/\r?\n/)
      .map((line) =>
        /^(\s*)(token|password|secret|privateKey|signerKey):/.exec(line),
      )
      .filter((match) => match !== null);
    expect(inlineFields).toEqual([]);
    expect(values).not.toMatch(/existingSecret:\s*["']?[^"'\s#]+/);
    expect(values).toContain("existingSecret");
    expect(values).toContain("tokenKey");
  });

  it("wires every credential through secretKeyRef", () => {
    const deployments = [
      read("templates/deployment-api.yaml"),
      read("templates/deployment-worker.yaml"),
      read("templates/deployment-store.yaml"),
    ].join("\n");
    expect(deployments).toContain("secretKeyRef");
    expect(deployments).toContain("PARABOLA_API_TOKEN");
    expect(deployments).toContain("PARABOLA_STORE_TOKEN");
    expect(deployments).toContain("PARABOLA_DATABASE_URL");
    expect(deployments).not.toMatch(/PARABOLA_(API|STORE)_TOKEN\s*\n\s*value:/);
  });

  it("defines deployments, services, ingresses, PDBS, and probes", () => {
    const api = read("templates/deployment-api.yaml");
    const worker = read("templates/deployment-worker.yaml");
    const store = read("templates/deployment-store.yaml");
    expect(api).toContain("livenessProbe");
    expect(api).toContain("readinessProbe");
    expect(api).toContain("path: /health");
    expect(worker).toContain("livenessProbe");
    expect(worker).toContain("readinessProbe");
    expect(store).toContain("startupProbe");
    expect(store).toContain("livenessProbe");
    expect(store).toContain("readinessProbe");
    expect(store).toContain("path: /health");
    expect(read("templates/service-api.yaml")).toContain("kind: Service");
    expect(read("templates/service-store.yaml")).toContain("kind: Service");
    expect(read("templates/ingress-api.yaml")).toContain("kind: Ingress");
    expect(read("templates/ingress-store.yaml")).toContain("kind: Ingress");
    expect(read("templates/pdb.yaml")).toContain("PodDisruptionBudget");
    expect(read("templates/serviceaccount.yaml")).toContain(
      "kind: ServiceAccount",
    );
    expect(read("templates/persistentvolumeclaim.yaml")).toContain(
      "PersistentVolumeClaim",
    );
    expect(store).toContain("storeServerEnabled");
  });

  it.skipIf(!helmAvailable)(
    "lints and renders every fixture with helm",
    () => {
      for (const fixture of fixtureFiles()) {
        const file = join(fixturesDir, fixture);
        const lint = helmRun(["lint", chartDir, "-f", file]);
        expect(lint.status, lint.output).toBe(0);
        const rendered = helmRun([
          "template",
          "parabola",
          chartDir,
          "-f",
          file,
        ]);
        expect(rendered.status, rendered.output).toBe(0);
        expect(rendered.output).toContain("kind: Deployment");
        if (fixture === "values-remote.yaml") {
          expect(rendered.output).not.toContain(
            "# Source: parabola/templates/deployment-store.yaml",
          );
          expect(rendered.output).toContain("PARABOLA_STORE_URL");
        }
        if (fixture === "values-file.yaml") {
          expect(rendered.output).toContain("kind: PersistentVolumeClaim");
          expect(rendered.output).toContain("kind: Ingress");
        }
      }
    },
    60000,
  );

  it.skipIf(!helmAvailable)(
    "rejects invalid values with helm",
    () => {
      const zero = helmRun([
        "template",
        "parabola",
        chartDir,
        "--set",
        "store.file.enabled=false",
      ]);
      expect(zero.status).not.toBe(0);
      expect(zero.output).toContain("exactly one store mode");

      const two = helmRun([
        "template",
        "parabola",
        chartDir,
        "--set",
        "store.postgres.enabled=true",
        "--set",
        "store.postgres.existingSecret=postgres",
      ]);
      expect(two.status).not.toBe(0);
      expect(two.output).toContain("exactly one store mode");

      const inline = helmRun([
        "template",
        "parabola",
        chartDir,
        "--set",
        "api.auth.token=inline",
      ]);
      expect(inline.status).not.toBe(0);
      expect(inline.output).toMatch(
        /additional propert(?:y|ies) .?token.? (?:is )?not allowed/i,
      );

      const missingSecret = helmRun([
        "template",
        "parabola",
        chartDir,
        "--set",
        "store.file.enabled=false",
        "--set",
        "store.postgres.enabled=true",
      ]);
      expect(missingSecret.status).not.toBe(0);
      expect(missingSecret.output).toContain(
        "store.postgres.existingSecret is required",
      );
    },
    60000,
  );
});
