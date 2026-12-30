import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main as runCli } from "../src/cli.js";
import {
  ConfigValidationError,
  discoverConfigFile,
  loadCliConfig,
  maskResolvedConfig,
} from "../src/cli-config.js";

describe("CLI configuration files, profiles, and secret rules", () => {
  it("discovers config files, merges profiles with precedence, expands env refs, and masks secrets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-cfg-"));
    try {
      const cfgPath = join(dir, "parabola.config.json");
      await writeFile(
        cfgPath,
        JSON.stringify({
          network: "testnet",
          store: {
            dir: "/var/lib/parabola/testnet",
            port: 8800,
            token: "${STORE_SECRET}",
          },
          api: {
            host: "0.0.0.0",
            port: 9000,
            token: "${API_SECRET}",
          },
          rpc: {
            arc: "https://${RPC_HOST}/arc",
          },
          sync: {
            arcConfirmations: 6,
            arcBurns: true,
          },
          profiles: {
            production: {
              network: "mainnet",
              api: { port: 8443 },
              sync: { arcConfirmations: 16, arcBurns: false },
            },
          },
        }),
        "utf8",
      );

      expect(discoverConfigFile(dir)).toBe(cfgPath);

      const env = {
        STORE_SECRET: "super-store-secret",
        API_SECRET: "super-api-secret",
        RPC_HOST: "rpc.example.com",
        PARABOLA_PROFILE: "production",
      };

      const resolved = await loadCliConfig({ cwd: dir, env });
      expect(resolved.network).toBe("mainnet");
      expect(resolved.sources.network).toBe("profile:production");
      expect(resolved.store.dir).toBe("/var/lib/parabola/testnet");
      expect(resolved.sources["store.dir"]).toBe("config");
      expect(resolved.api.port).toBe(8443);
      expect(resolved.sources["api.port"]).toBe("profile:production");
      expect(resolved.api.token).toBe("super-api-secret");
      expect(resolved.rpc.arc).toBe("https://rpc.example.com/arc");
      expect(resolved.sync.arcConfirmations).toBe(16);
      expect(resolved.sync.arcBurns).toBe(false);

      const masked = maskResolvedConfig(resolved);
      expect(masked.api.token).toBe("***");
      expect(masked.store.token).toBe("***");

      // parabola config show via CLI
      process.env.STORE_SECRET = "super-store-secret";
      process.env.API_SECRET = "super-api-secret";
      process.env.RPC_HOST = "rpc.example.com";
      try {
        let stdout = "";
        let stderr = "";
        const io = {
          stdout: {
            write(chunk: string) {
              stdout += chunk;
            },
          },
          stderr: {
            write(chunk: string) {
              stderr += chunk;
            },
          },
        };
        const code = await runCli(
          [
            "config",
            "show",
            "--config",
            cfgPath,
            "--profile",
            "production",
            "--json",
          ],
          io,
        );
        expect(code).toBe(0);
        expect(stderr).toBe("");
        const parsed = JSON.parse(stdout) as {
          network: string;
          api: { token: string; port: number };
          sources: Record<string, string>;
        };
        expect(parsed.network).toBe("mainnet");
        expect(parsed.api.token).toBe("***");
        expect(parsed.api.port).toBe(8443);
        expect(parsed.sources["api.port"]).toBe("profile:production");
      } finally {
        delete process.env.STORE_SECRET;
        delete process.env.API_SECRET;
        delete process.env.RPC_HOST;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects literal secrets, missing env vars, unknown profiles, and invalid fields with exact paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-cfg-err-"));
    try {
      // Literal secret rejected with reference syntax hint
      const literalSecretPath = join(dir, "literal-secret.json");
      await writeFile(
        literalSecretPath,
        JSON.stringify({ api: { token: "plaintext-token" } }),
        "utf8",
      );
      await expect(
        loadCliConfig({ configPath: literalSecretPath, env: {} }),
      ).rejects.toThrow(/\$\{PARABOLA_API_TOKEN\}/);

      // Missing env var
      const missingEnvPath = join(dir, "missing-env.json");
      await writeFile(
        missingEnvPath,
        JSON.stringify({ api: { token: "${MISSING_VAR}" } }),
        "utf8",
      );
      await expect(
        loadCliConfig({ configPath: missingEnvPath, env: {} }),
      ).rejects.toThrow(/api\.token.*MISSING_VAR/);

      // Invalid field path inside profile
      const badPortPath = join(dir, "bad-port.json");
      await writeFile(
        badPortPath,
        JSON.stringify({
          profiles: { prod: { api: { port: -5 } } },
        }),
        "utf8",
      );
      try {
        await loadCliConfig({
          configPath: badPortPath,
          profile: "prod",
          env: {},
        });
        expect.unreachable("expected validation error");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigValidationError);
        expect((err as ConfigValidationError).path).toBe(
          "profiles.prod.api.port",
        );
      }

      // Unknown profile
      await expect(
        loadCliConfig({
          configPath: badPortPath,
          profile: "staging",
          env: {},
        }),
      ).rejects.toThrow(/profiles\.staging/);

      // Invalid network, invalid boolean, unknown field, and env token fallback
      const badNetPath = join(dir, "bad-net.json");
      await writeFile(
        badNetPath,
        JSON.stringify({ network: "devnet" }),
        "utf8",
      );
      await expect(
        loadCliConfig({ configPath: badNetPath, env: {} }),
      ).rejects.toThrow(/network/);

      const badBoolPath = join(dir, "bad-bool.json");
      await writeFile(
        badBoolPath,
        JSON.stringify({ sync: { arcBurns: "maybe" } }),
        "utf8",
      );
      await expect(
        loadCliConfig({ configPath: badBoolPath, env: {} }),
      ).rejects.toThrow(/sync\.arcBurns/);

      const unknownFieldPath = join(dir, "unknown.json");
      await writeFile(
        unknownFieldPath,
        JSON.stringify({ bogusKey: 123 }),
        "utf8",
      );
      await expect(
        loadCliConfig({ configPath: unknownFieldPath, env: {} }),
      ).rejects.toThrow(/bogusKey/);

      // Env fallback when no config file exists
      const emptyDir = await mkdtemp(join(tmpdir(), "parabola-empty-cfg-"));
      try {
        const envOnly = await loadCliConfig({
          cwd: emptyDir,
          env: {
            PARABOLA_API_TOKEN: "env-api-tok",
            PARABOLA_STORE_TOKEN: "env-store-tok",
          },
        });
        expect(envOnly.api.token).toBe("env-api-tok");
        expect(envOnly.store.token).toBe("env-store-tok");
        expect(envOnly.sources["api.token"]).toBe("env");
        expect(envOnly.sources["store.token"]).toBe("env");

        let textOut = "";
        const code = await runCli(["config", "show"], {
          stdout: {
            write(chunk: string) {
              textOut += chunk;
            },
          },
          stderr: { write() {} },
        });
        expect(code).toBe(0);
        expect(textOut).toContain("network:");
      } finally {
        await rm(emptyDir, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
