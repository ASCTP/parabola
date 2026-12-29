import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const terraformRoot = join(repoRoot, "terraform");
const moduleRoot = join(terraformRoot, "modules", "parabola-aws");

function read(...parts: string[]): string {
  return readFileSync(join(...parts), "utf8");
}

function variableBlock(source: string, name: string): string {
  const start = source.indexOf(`variable "${name}"`);
  if (start < 0) {
    throw new Error(`variable ${name} was not found`);
  }
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open, index + 1);
      }
    }
  }
  throw new Error(`variable ${name} has no closing brace`);
}

function terraformFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...terraformFiles(full));
    } else if (entry.name.endsWith(".tf") || entry.name.endsWith(".hcl")) {
      files.push(full);
    }
  }
  return files;
}

describe("AWS Terraform module", () => {
  const main = read(moduleRoot, "main.tf");
  const variables = read(moduleRoot, "variables.tf");
  const outputs = read(moduleRoot, "outputs.tf");

  it("creates the three service roles and an encrypted backed-up database", () => {
    expect(main).toMatch(/resource "aws_ecs_cluster" "this"/);
    expect(main).toMatch(/resource "aws_ecs_service" "api"/);
    expect(main).toMatch(/resource "aws_ecs_service" "worker"/);
    expect(main).toMatch(/resource "aws_ecs_service" "store"/);
    expect(main).toMatch(/resource "aws_db_instance" "this"/);
    expect(main).toMatch(/engine\s*=\s*"postgres"/);
    expect(main).toMatch(/storage_encrypted\s*=\s*true/);
    expect(main).toMatch(
      /backup_retention_period\s*=\s*var\.db_backup_retention_period/,
    );
    expect(main).toMatch(/manage_master_user_password\s*=\s*true/);
    expect(main).toMatch(/publicly_accessible\s*=\s*false/);
  });

  it("creates log groups with retention for every role", () => {
    const logGroups = main.match(/resource "aws_cloudwatch_log_group"/g) ?? [];
    expect(logGroups).toHaveLength(3);
    expect(main).toContain('resource "aws_cloudwatch_log_group" "api"');
    expect(main).toContain('resource "aws_cloudwatch_log_group" "worker"');
    expect(main).toContain('resource "aws_cloudwatch_log_group" "store"');
    expect(main).toMatch(/retention_in_days\s*=\s*var\.log_retention_days/);
  });

  it("restricts database access to the service security groups only", () => {
    expect(main).toContain('resource "aws_security_group" "db"');
    expect(main).toContain(
      'resource "aws_vpc_security_group_ingress_rule" "db_from_api"',
    );
    expect(main).toContain(
      'resource "aws_vpc_security_group_ingress_rule" "db_from_worker"',
    );
    expect(main).toContain(
      'resource "aws_vpc_security_group_ingress_rule" "db_from_store"',
    );
    expect(main).not.toMatch(/resource "aws_security_group_rule"/);
    expect(main).not.toMatch(
      /cidr_ipv4\s*=\s*"0\.0\.0\.0\/0"[\s\S]{0,200}5432/,
    );
  });

  it("outputs endpoints and a secret ARN without secret values", () => {
    expect(outputs).toContain('output "api_url"');
    expect(outputs).toContain('output "store_url"');
    expect(outputs).toContain('output "db_master_user_secret_arn"');
    expect(outputs).toMatch(
      /value\s*=\s*aws_db_instance\.this\.master_user_secret\[0\]\.secret_arn/,
    );
    expect(outputs).not.toMatch(
      /secret_string|master_user_password|\.password\b/,
    );
  });

  it("requires secret names and certificates with no secret defaults", () => {
    for (const name of [
      "image",
      "certificate_arn",
      "api_token_secret_name",
      "store_token_secret_name",
    ]) {
      expect(variableBlock(variables, name)).not.toMatch(/\bdefault\s*=/);
    }
    expect(variables).not.toMatch(
      /variable "(api_token|store_token|db_password|database_password)"/,
    );
    expect(variables).not.toMatch(/sensitive\s*=\s*true[\s\S]*default\s*=/);
  });

  it("never stores secret values in state-managed secret versions", () => {
    for (const file of terraformFiles(moduleRoot)) {
      if (file.endsWith(".tftest.hcl")) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/secret_string/);
      expect(source, file).not.toMatch(/aws_secretsmanager_secret_version/);
      expect(source, file).not.toMatch(/\bpassword\s*=/i);
    }
  });

  it("passes database connection details through env and secret ARNs", () => {
    expect(main).toContain("DATABASE_SECRET_ARN");
    expect(main).toContain("PARABOLA_STORE_URL");
    expect(main).toContain("PARABOLA_NETWORK");
    expect(main).toContain("PARABOLA_API_TOKEN");
    expect(main).toContain("PARABOLA_STORE_TOKEN");
    expect(main).toMatch(
      /valueFrom\s*=\s*data\.aws_secretsmanager_secret\.api_token\.arn/,
    );
    expect(main).toMatch(
      /valueFrom\s*=\s*data\.aws_secretsmanager_secret\.store_token\.arn/,
    );
  });
});

describe("Terraform examples and CI", () => {
  const minimal = read(terraformRoot, "examples", "minimal", "main.tf");
  const highAvailability = read(
    terraformRoot,
    "examples",
    "high-availability",
    "main.tf",
  );
  const workflow = read(repoRoot, ".github", "workflows", "terraform.yml");
  const tftest = read(moduleRoot, "tests", "parabola.tftest.hcl");

  it("provides minimal and high availability examples", () => {
    expect(minimal).toMatch(/source\s*=\s*"\.\.\/\.\.\/modules\/parabola-aws"/);
    expect(highAvailability).toMatch(
      /source\s*=\s*"\.\.\/\.\.\/modules\/parabola-aws"/,
    );
    expect(minimal).toMatch(/db_multi_az\s*=\s*false/);
    expect(highAvailability).toMatch(/db_multi_az\s*=\s*true/);
    expect(highAvailability).toMatch(/api_desired_count\s*=\s*2/);
    expect(highAvailability).toMatch(/worker_desired_count\s*=\s*2/);
    expect(highAvailability).toMatch(/store_desired_count\s*=\s*2/);
    expect(highAvailability).toMatch(/db_backup_retention_period\s*=\s*30/);
  });

  it("validates examples against a mocked provider and lints in CI", () => {
    expect(workflow).toContain("terraform fmt -check -recursive");
    expect(workflow).toContain("tflint --init");
    expect(workflow).toContain("tflint --recursive");
    expect(workflow).toContain("terraform validate");
    expect(workflow).toContain("terraform test");
    expect(workflow).toContain("terraform/modules/parabola-aws");
    expect(workflow).toContain("terraform/examples/minimal");
    expect(workflow).toContain("terraform/examples/high-availability");
    expect(tftest).toContain('mock_provider "aws"');
    expect(tftest).toContain("../../examples/minimal");
    expect(tftest).toContain("../../examples/high-availability");
  });

  it("documents cost drivers and the testnet apply procedure", () => {
    const readme = read(terraformRoot, "README.md");
    expect(readme.toLowerCase()).toContain("cost drivers");
    expect(readme).toContain("testnet transfer");
    expect(readme).toContain("terraform apply");
    const rootReadme = read(repoRoot, "README.md");
    expect(rootReadme).toContain("terraform/README.md");
  });

  it("records the module in the Unreleased changelog section", () => {
    const changelog = read(repoRoot, "CHANGELOG.md");
    const unreleased = changelog.slice(0, changelog.indexOf("## [0.5.0]"));
    expect(unreleased.toLowerCase()).toContain("terraform");
    expect(unreleased.toLowerCase()).toContain("aws");
  });
});
