import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import {
  DEFAULT_NETWORK,
  DEFAULT_STORE,
  DEFAULT_TEMPLATE,
  parseCliArgs,
  parseNetwork,
  parseStore,
  parseTemplate,
  resolveOptions,
} from "./args.js";
import { createParabolaApp } from "./scaffold.js";
import type { NetworkName, StoreKind, TemplateName } from "./types.js";

export interface CliIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  stdin?: { isTTY?: boolean };
}

export interface Prompter {
  ask(question: string, defaultValue: string): Promise<string>;
  close?(): void;
}

export const USAGE = `Usage: create-parabola-app [directory] [options]

Options:
  --template <name>   backend, next, or worker (default: ${DEFAULT_TEMPLATE})
  --store <kind>      file or postgres (default: ${DEFAULT_STORE})
  --network <name>    testnet or mainnet (default: ${DEFAULT_NETWORK})
  --dir <path>        Target directory (default: parabola-app)
  --yes, -y           Accept defaults for any option not passed as a flag
  --force, -f         Write into a non-empty target directory
  --help, -h          Show this help

Non-interactive example:
  create-parabola-app my-app --template backend --store file --network testnet

Generated projects contain no secrets, default to testnet, and include a
configuration file, .env.example, Dockerfile, scripts, tests and README.
`;

function write(
  io: { stdout: { write(chunk: string): unknown } },
  line: string,
): void {
  io.stdout.write(`${line}\n`);
}

function writeError(
  io: { stderr: { write(chunk: string): unknown } },
  line: string,
): void {
  io.stderr.write(`${line}\n`);
}

function isTty(io: CliIo): boolean {
  return io.stdin?.isTTY === true;
}

export function createReadlinePrompter(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Prompter {
  const rl = createInterface({ input, output });
  return {
    async ask(question: string, defaultValue: string): Promise<string> {
      const answer = (
        await rl.question(`${question} [${defaultValue}]: `)
      ).trim();
      return answer === "" ? defaultValue : answer;
    },
    close(): void {
      rl.close();
    },
  };
}

export async function runCli(
  argv: string[],
  io: CliIo = {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
  },
  prompter?: Prompter,
): Promise<number> {
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      write(io, USAGE.trimEnd());
      return 0;
    }

    const missing =
      parsed.template === undefined ||
      parsed.store === undefined ||
      parsed.network === undefined;
    const answers: {
      template?: TemplateName;
      store?: StoreKind;
      network?: NetworkName;
    } = {};

    if (missing && !parsed.yes && isTty(io)) {
      const active = prompter ?? createReadlinePrompter();
      try {
        if (parsed.template === undefined) {
          answers.template = parseTemplate(
            await active.ask(
              "Template (backend, next, worker)",
              DEFAULT_TEMPLATE,
            ),
          );
        }
        if (parsed.store === undefined) {
          answers.store = parseStore(
            await active.ask("Store (file, postgres)", DEFAULT_STORE),
          );
        }
        if (parsed.network === undefined) {
          answers.network = parseNetwork(
            await active.ask("Network (testnet, mainnet)", DEFAULT_NETWORK),
          );
        }
      } finally {
        active.close?.();
      }
    }

    const options = resolveOptions(parsed, answers);
    const result = await createParabolaApp(options);
    write(
      io,
      `Created ${result.template} project in ${result.targetDir} (store: ${result.store}, network: ${result.network}).`,
    );
    write(io, `Files: ${result.files.join(", ")}`);
    write(io, "Next steps:");
    write(io, `  cd ${options.targetDir}`);
    write(io, "  pnpm install");
    write(io, "  cp .env.example .env");
    write(io, "  pnpm build");
    write(io, "  pnpm test");
    return 0;
  } catch (error) {
    writeError(
      io,
      `error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}
