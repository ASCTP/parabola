import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, type CliIo, main } from "../src/cli.js";
import {
  CLI_COMMANDS,
  CLI_GLOBAL_FLAGS,
  type CliFlag,
} from "../src/cli-commands.js";
import {
  COMPLETION_SHELLS,
  escapeTableCell,
  renderCliReferenceMarkdown,
  renderCompletion,
} from "../src/cli-reference.js";

async function run(argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = {
    stdout: { write: (chunk: string) => stdout.push(String(chunk)) > 0 },
    stderr: { write: (chunk: string) => stderr.push(String(chunk)) > 0 },
  } as CliIo;
  const code = await main([...argv, "--structured-exit-codes"], io);
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

const syntaxOf = (flag: CliFlag) =>
  `--${flag.negated ? "no-" : ""}${flag.name}`;

function hasShell(shell: string): boolean {
  return spawnSync(shell, ["-c", "exit 0"]).status === 0;
}

describe("CLI command definitions", () => {
  it("describe every command and every flag", () => {
    for (const command of CLI_COMMANDS) {
      expect(command.summary.trim(), command.name).not.toBe("");
      expect(command.examples.length, command.name).toBeGreaterThan(0);
      const names = command.flags.map((flag) => flag.name);
      expect(new Set(names).size, `${command.name} repeats a flag`).toBe(
        names.length,
      );
      for (const flag of [...command.flags, ...CLI_GLOBAL_FLAGS]) {
        expect(
          flag.description.trim(),
          `${command.name} --${flag.name}`,
        ).not.toBe("");
      }
    }
  });

  it.each(CLI_COMMANDS.map((command) => [command.name, command]))(
    "prints help for %s listing each of its flags",
    async (name, command) => {
      const result = await run([...name.split(" "), "--help"]);

      expect(result.code).toBe(CLI_EXIT_CODES.OK);
      expect(result.stdout).toContain(`Usage: parabola ${name}`);
      for (const flag of command.flags) {
        expect(result.stdout).toContain(syntaxOf(flag));
      }
    },
  );

  it("prints help through `help <command>` and for a command group", async () => {
    const list = await run(["help", "list"]);
    expect(list.stdout).toContain("Usage: parabola list");
    expect(list.stdout).toContain("--created-after <time>");

    const inbox = await run(["inbox", "--help"]);
    expect(inbox.stdout).toContain("Usage: parabola inbox list");
    expect(inbox.stdout).toContain("Usage: parabola inbox attach");
  });

  it("rejects --help on an unknown command", async () => {
    const result = await run(["nope", "--help"]);
    expect(result.code).toBe(CLI_EXIT_CODES.USAGE);
    expect(result.stderr).toContain("Unknown command: nope");
  });

  it("rejects `help` with an unknown command as a usage error", async () => {
    const result = await run(["help", "nope"]);
    expect(result.code).toBe(CLI_EXIT_CODES.USAGE);
    expect(result.stderr).toContain("Unknown command: nope");
    expect(result.stdout).toBe("");
  });

  it("lists every command on the top-level help", async () => {
    const { stdout } = await run(["help"]);
    for (const command of CLI_COMMANDS) {
      expect(stdout).toContain(command.name);
    }
  });

  it("escapes backslashes before pipes in docs table cells", () => {
    expect(escapeTableCell("ends with \\")).toBe("ends with \\\\");
    expect(escapeTableCell("a\\|b")).toBe("a\\\\\\|b");
    expect(escapeTableCell("a|b")).toBe("a\\|b");
    expect(escapeTableCell("plain")).toBe("plain");
  });

  it("puts every command and flag on the docs page", () => {
    const page = renderCliReferenceMarkdown();
    for (const command of CLI_COMMANDS) {
      expect(page).toContain(`## \`parabola ${command.name}\``);
      for (const flag of command.flags) {
        expect(page).toContain(syntaxOf(flag));
      }
    }
    expect(page).toContain("## Exit codes");
  });
});

describe("parabola completion", () => {
  let directory: string;
  const scripts = new Map<string, string>();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "parabola-completion-"));
    for (const shell of COMPLETION_SHELLS) {
      const { code, stdout } = await run(["completion", shell]);
      expect(code).toBe(CLI_EXIT_CODES.OK);
      expect(stdout.trimEnd()).toBe(renderCompletion(shell));
      const file = join(directory, `parabola.${shell}`);
      await writeFile(file, stdout);
      scripts.set(shell, file);
    }
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it.each([[[]], [["powershell"]], [["bash", "extra"]], [["bash", "--json"]]])(
    "rejects %j as a usage error",
    async (args) => {
      const result = await run(["completion", ...args]);
      expect(result.code).toBe(CLI_EXIT_CODES.USAGE);
    },
  );

  function bash(line: string[]): string[] {
    const script = scripts.get("bash") as string;
    const words = line.map((word) => `'${word}'`).join(" ");
    const out = execFileSync(
      "bash",
      [
        "-c",
        `source '${script}'; COMP_WORDS=(${words}); COMP_CWORD=${line.length - 1}; ` +
          `_parabola parabola '${line.at(-1)}' ''; printf '%s\\n' "\${COMPREPLY[@]}"`,
      ],
      { encoding: "utf8" },
    );
    return out.split("\n").filter(Boolean);
  }

  it.skipIf(!hasShell("bash"))("completes in bash", () => {
    expect(bash(["parabola", "sy"])).toEqual(["sync"]);
    expect(bash(["parabola", "inbox", "at"])).toEqual(["attach"]);
    expect(bash(["parabola", "sync", "--arc-m"])).toEqual(["--arc-mode"]);
    expect(bash(["parabola", "sync", "--no-arc"])).toEqual([
      "--no-arc-burns",
      "--no-arc-mints",
    ]);
    expect(bash(["parabola", "store", "mi"])).toEqual(["migrate"]);
    expect(bash(["parabola", "completion", "f"])).toEqual(["fish"]);
    expect(bash(["parabola", "simulate", "--network"])).toEqual(["--network"]);
  });

  it.skipIf(!hasShell("zsh"))("completes in zsh", () => {
    const script = scripts.get("zsh") as string;
    // compadd is stubbed to print what the completion function offers.
    const offered = (words: string, current: number) =>
      execFileSync(
        "zsh",
        [
          "-fc",
          `compadd() { shift; print -l -- "$@"; }; source '${script}'; ` +
            `words=(${words}); CURRENT=${current}; _parabola`,
        ],
        { encoding: "utf8" },
      )
        .split("\n")
        .filter(Boolean);

    expect(offered("parabola ''", 2)).toContain("sync");
    expect(offered("parabola sync ''", 3)).toContain("--no-arc-burns");
    expect(offered("parabola inbox ''", 3)).toEqual(
      expect.arrayContaining(["list", "show", "attach", "--inbox-dir"]),
    );
  });

  it.skipIf(!hasShell("fish"))("completes in fish", () => {
    const script = scripts.get("fish") as string;
    const complete = (line: string) =>
      execFileSync(
        "fish",
        ["-c", `source '${script}'; complete -C '${line}'`],
        { encoding: "utf8" },
      )
        .split("\n")
        .filter(Boolean)
        .map((entry) => entry.split("\t")[0]);

    expect(complete("parabola sy")).toEqual(["sync"]);
    expect(complete("parabola sync --no-arc")).toEqual([
      "--no-arc-burns",
      "--no-arc-mints",
    ]);
    expect(complete("parabola inbox at")).toEqual(["attach"]);
    expect(complete("parabola list --order ")).toEqual(["asc", "desc"]);
  });
});
