import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NETWORKS,
  STORES,
  TEMPLATES,
  createParabolaApp,
  parseCliArgs,
  renderTemplate,
  runCli,
} from "../packages/create-parabola-app/src/index.js";
import type {
  NetworkName,
  StoreKind,
  TemplateName,
} from "../packages/create-parabola-app/src/index.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "parabola-scaffold-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function captureIo(stdout: string[], stderr: string[], isTTY = false) {
  return {
    stdout: {
      write(chunk: string) {
        stdout.push(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk: string) {
        stderr.push(chunk);
        return true;
      },
    },
    stdin: { isTTY },
  };
}

describe("parseCliArgs", () => {
  it("parses non-interactive flags and positional target", () => {
    const parsed = parseCliArgs([
      "my-app",
      "--template",
      "next",
      "--store=postgres",
      "--network",
      "mainnet",
      "--force",
    ]);
    expect(parsed).toEqual({
      targetDir: "my-app",
      template: "next",
      store: "postgres",
      network: "mainnet",
      force: true,
      help: false,
      yes: false,
    });
  });

  it("parses short flags and --dir", () => {
    const parsed = parseCliArgs([
      "-d",
      "app",
      "-t",
      "worker",
      "-s",
      "file",
      "-n",
      "testnet",
      "-y",
    ]);
    expect(parsed.targetDir).toBe("app");
    expect(parsed.template).toBe("worker");
    expect(parsed.store).toBe("file");
    expect(parsed.network).toBe("testnet");
    expect(parsed.yes).toBe(true);
  });

  it("supports help", () => {
    expect(parseCliArgs(["--help"]).help).toBe(true);
    expect(parseCliArgs(["-h"]).help).toBe(true);
  });

  it("rejects unknown options, missing values and invalid choices", () => {
    expect(() => parseCliArgs(["--unknown"])).toThrow("Unknown option");
    expect(() => parseCliArgs(["--template"])).toThrow("requires a value");
    expect(() => parseCliArgs(["--template", "mobile"])).toThrow(
      "Invalid template",
    );
    expect(() => parseCliArgs(["--store", "sqlite"])).toThrow("Invalid store");
    expect(() => parseCliArgs(["--network", "devnet"])).toThrow(
      "Invalid network",
    );
    expect(() => parseCliArgs(["a", "b"])).toThrow("Unexpected argument");
    expect(() => parseCliArgs(["a", "--dir", "b"])).toThrow(
      "either positionally or with --dir",
    );
    expect(() => parseCliArgs(["--force=true"])).toThrow(
      "does not take a value",
    );
  });
});

describe("renderTemplate", () => {
  for (const template of TEMPLATES) {
    for (const store of STORES) {
      for (const network of NETWORKS) {
        it(`generates the ${template}/${store}/${network} project`, () => {
          const files = renderTemplate({
            targetDir: "app",
            template: template as TemplateName,
            store: store as StoreKind,
            network: network as NetworkName,
          });
          const map = new Map(files.map((file) => [file.path, file.contents]));
          for (const required of [
            "package.json",
            "parabola.config.ts",
            ".env.example",
            ".gitignore",
            "Dockerfile",
            "README.md",
            "scripts/check-config.mjs",
            "tests/app.test.mjs",
          ]) {
            expect(map.has(required), required).toBe(true);
          }
          expect(map.get("package.json")).toContain(
            '"@asctp/parabola": "^0.5.0"',
          );
          expect(map.get("package.json")).toContain('"viem": "^2.21.0"');
          expect(map.get("parabola.config.ts")).toContain(
            `template: "${template}"`,
          );
          expect(map.get("parabola.config.ts")).toContain(`store: "${store}"`);
          expect(map.get("parabola.config.ts")).toContain(
            `network: "${network}"`,
          );
          if (template !== "next" && store === "postgres") {
            expect(map.get("package.json")).toContain('"pg":');
            expect(map.get("package.json")).toContain('"@types/pg":');
            expect(map.get("src/store.ts")).toContain("new Pool");
          } else if (template !== "next") {
            expect(map.get("package.json")).not.toContain('"pg":');
            expect(map.get("src/store.ts")).toContain("FileTransferStore");
          }
          if (template === "backend") {
            expect(map.has("src/api.ts")).toBe(true);
            expect(map.has("src/webhooks.ts")).toBe(true);
            expect(map.has("src/runtime.ts")).toBe(true);
            expect(map.has("scripts/transfer.ts")).toBe(true);
            expect(map.has("src/worker.ts")).toBe(true);
          }
          if (template === "next") {
            expect(map.has("app/page.tsx")).toBe(true);
            expect(map.has("src/hooks/useArcWallet.ts")).toBe(true);
            expect(map.has("src/hooks/useStellarWallet.ts")).toBe(true);
            expect(map.has("src/hooks/useTransfer.ts")).toBe(true);
            expect(map.get("package.json")).toContain('"next":');
          }
          if (template === "worker") {
            expect(map.has("src/worker.ts")).toBe(true);
            expect(map.has("scripts/run-once.ts")).toBe(true);
            expect(map.has("src/api.ts")).toBe(false);
            expect(map.has("src/webhooks.ts")).toBe(false);
            expect(map.has("scripts/transfer.ts")).toBe(false);
          }
          for (const file of files) {
            expect(file.contents).not.toMatch(/0x[0-9a-fA-F]{64}/);
            expect(file.contents).not.toMatch(/S[A-Z2-7]{55}/);
          }
        });
      }
    }
  }

  it("defaults generated projects to testnet with empty secret placeholders", async () => {
    const files = renderTemplate({
      targetDir: "app",
      template: "backend",
      store: "file",
      network: "testnet",
    });
    const map = new Map(files.map((file) => [file.path, file.contents]));
    expect(map.get("parabola.config.ts")).toContain('network: "testnet"');
    const env = map.get(".env.example") ?? "";
    expect(env).toContain("PARABOLA_NETWORK=testnet");
    for (const line of env.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const [name, value] = line.split("=");
      if (/(PRIVATE_KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL)/.test(name ?? "")) {
        expect(value, name).toBe("");
      }
    }
  });
});

describe("createParabolaApp", () => {
  it("writes every generated file into the target directory", async () => {
    const targetDir = join(root, "my-app");
    const result = await createParabolaApp({
      targetDir,
      template: "backend",
      store: "file",
      network: "testnet",
    });
    expect(result.files).toContain("package.json");
    const entries = await readdir(targetDir);
    expect(entries).toContain("package.json");
    expect(entries).toContain("Dockerfile");
    expect(entries).toContain("parabola.config.ts");
    expect(entries).toContain(".env.example");
    const pkg = JSON.parse(
      await readFile(join(targetDir, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toBe("tsc -p tsconfig.json");
  });

  it("refuses a non-empty target unless force is set", async () => {
    const targetDir = join(root, "existing");
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "keep.txt"), "keep", "utf8");
    await expect(
      createParabolaApp({
        targetDir,
        template: "worker",
        store: "file",
        network: "testnet",
      }),
    ).rejects.toThrow("not empty");
    const result = await createParabolaApp({
      targetDir,
      template: "worker",
      store: "file",
      network: "testnet",
      force: true,
    });
    expect(result.template).toBe("worker");
    expect(await readFile(join(targetDir, "keep.txt"), "utf8")).toBe("keep");
  });
});

describe("runCli", () => {
  it("runs non-interactively from flags", async () => {
    const targetDir = join(root, "cli-app");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      [
        targetDir,
        "--template",
        "next",
        "--store",
        "postgres",
        "--network",
        "testnet",
      ],
      captureIo(stdout, stderr),
    );
    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    expect(stdout.join("")).toContain("Created next project");
    const config = await readFile(
      join(targetDir, "parabola.config.ts"),
      "utf8",
    );
    expect(config).toContain('template: "next"');
    expect(config).toContain('store: "postgres"');
    expect(config).toContain('network: "testnet"');
  });

  it("uses testnet default without prompting when stdin is not a TTY", async () => {
    const targetDir = join(root, "default-app");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      [targetDir, "--template", "worker", "--store", "file"],
      captureIo(stdout, stderr),
    );
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("network: testnet");
    expect(
      await readFile(join(targetDir, "parabola.config.ts"), "utf8"),
    ).toContain('network: "testnet"');
  });

  it("prompts in interactive mode using defaults for blank answers", async () => {
    const targetDir = join(root, "prompt-app");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const asked: string[] = [];
    const code = await runCli([targetDir], captureIo(stdout, stderr, true), {
      async ask(question: string, defaultValue: string) {
        asked.push(question);
        if (question.startsWith("Template")) return "worker";
        if (question.startsWith("Store")) return "postgres";
        return defaultValue;
      },
    });
    expect(code).toBe(0);
    expect(asked).toEqual([
      "Template (backend, next, worker)",
      "Store (file, postgres)",
      "Network (testnet, mainnet)",
    ]);
    const config = await readFile(
      join(targetDir, "parabola.config.ts"),
      "utf8",
    );
    expect(config).toContain('template: "worker"');
    expect(config).toContain('store: "postgres"');
    expect(config).toContain('network: "testnet"');
  });

  it("accepts defaults with --yes when interactive", async () => {
    const targetDir = join(root, "yes-app");
    const stdout: string[] = [];
    const stderr: string[] = [];
    let prompted = false;
    const code = await runCli(
      [targetDir, "--yes"],
      captureIo(stdout, stderr, true),
      {
        async ask() {
          prompted = true;
          return "";
        },
      },
    );
    expect(code).toBe(0);
    expect(prompted).toBe(false);
    const config = await readFile(
      join(targetDir, "parabola.config.ts"),
      "utf8",
    );
    expect(config).toContain('template: "backend"');
    expect(config).toContain('store: "file"');
    expect(config).toContain('network: "testnet"');
  });

  it("renders help", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["--help"], captureIo(stdout, stderr));
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("Usage: create-parabola-app");
    expect(stdout.join("")).toContain("--template <name>");
  });

  it("reports invalid input and invalid prompt answers on stderr", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(
      await runCli(["--template", "mobile"], captureIo(stdout, stderr)),
    ).toBe(1);
    expect(stderr.join("")).toContain("error: Invalid template");

    const promptStderr: string[] = [];
    const code = await runCli(
      [join(root, "bad-prompt")],
      captureIo([], promptStderr, true),
      {
        async ask(question: string) {
          if (question.startsWith("Template")) return "unknown";
          return "";
        },
      },
    );
    expect(code).toBe(1);
    expect(promptStderr.join("")).toContain("error: Invalid template");
  });
});
