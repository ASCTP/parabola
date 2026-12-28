import {
  CLI_COMMANDS,
  CLI_EXIT_CODE_DESCRIPTIONS,
  CLI_GLOBAL_FLAGS,
  CLI_OUTPUT_FLAGS,
  type CliCommand,
  type CliFlag,
} from "./cli-commands.js";

export type CompletionShell = "bash" | "zsh" | "fish";
export const COMPLETION_SHELLS: readonly CompletionShell[] = [
  "bash",
  "zsh",
  "fish",
];

/** What a user types for the flag, such as `--store-dir <path>` or `--no-watch`. */
function flagSyntax(flag: CliFlag): string {
  const name = flag.negated ? `--no-${flag.name}` : `--${flag.name}`;
  if (flag.value === undefined) {
    return name;
  }
  return `${name} <${flag.choices?.join("|") ?? flag.value}>`;
}

function flagNotes(flag: CliFlag): string {
  const notes = [
    flag.required ? "required" : undefined,
    flag.default === undefined ? undefined : `default: ${flag.default}`,
    flag.repeatable ? "repeatable" : undefined,
  ].filter((note) => note !== undefined);
  return notes.length === 0 ? "" : ` (${notes.join("; ")})`;
}

function table(rows: ReadonlyArray<[string, string]>): string[] {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

const topLevelNames = (): string[] =>
  [
    ...new Set(CLI_COMMANDS.map((command) => command.name.split(" ")[0])),
  ] as string[];

function exitCodeLines(): string[] {
  return table(
    CLI_EXIT_CODE_DESCRIPTIONS.map(([code, text]) => [String(code), text]),
  );
}

export function renderCliUsage(): string {
  return [
    "Usage: parabola <command> [options]",
    "",
    "Commands:",
    ...table(
      CLI_COMMANDS.map((command) => [
        [command.name, command.args].filter(Boolean).join(" "),
        command.summary,
      ]),
    ),
    "",
    "Global options (output options on every command but completion):",
    ...table(
      [...CLI_GLOBAL_FLAGS, ...CLI_OUTPUT_FLAGS].map((flag) => [
        flagSyntax(flag),
        flag.description + flagNotes(flag),
      ]),
    ),
    "",
    "Run `parabola <command> --help` for a command's options.",
    "",
    "Exit codes:",
    ...exitCodeLines(),
  ].join("\n");
}

function commandUsage(command: CliCommand): string {
  return ["parabola", command.name, command.args, "[options]"]
    .filter(Boolean)
    .join(" ");
}

function renderOne(command: CliCommand): string[] {
  return [
    `Usage: ${commandUsage(command)}`,
    "",
    command.summary,
    "",
    "Options:",
    ...table(
      [...command.flags, ...CLI_GLOBAL_FLAGS].map((flag) => [
        flagSyntax(flag),
        flag.description + flagNotes(flag),
      ]),
    ),
    "",
    "Examples:",
    ...command.examples.map((example) => `  ${example}`),
  ];
}

/** Help for one command, or for every command in a group such as `inbox`. */
export function renderCommandHelp(
  words: readonly string[],
): string | undefined {
  const exact = CLI_COMMANDS.find(
    (command) => command.name === words.slice(0, 2).join(" "),
  );
  const matches = exact
    ? [exact]
    : CLI_COMMANDS.filter((command) => command.name.split(" ")[0] === words[0]);
  if (matches.length === 0) {
    return undefined;
  }
  return matches.map((command) => renderOne(command).join("\n")).join("\n\n");
}

/** Words completion offers after `parabola <first>`: subcommands, then flags. */
function wordsAfter(first: string): string[] {
  const commands = CLI_COMMANDS.filter(
    (command) => command.name.split(" ")[0] === first,
  );
  const subcommands = commands
    .map((command) => command.name.split(" ")[1])
    .filter((word): word is string => word !== undefined);
  const flags = commands.flatMap((command) =>
    [...command.flags, ...CLI_GLOBAL_FLAGS].map(
      (flag) => (flag.negated ? "--no-" : "--") + flag.name,
    ),
  );
  if (first === "completion") {
    subcommands.push(...COMPLETION_SHELLS);
  }
  return [...new Set([...subcommands, ...flags])];
}

function bashCompletion(): string {
  const cases = topLevelNames().map(
    (name) => `    ${name}) words="${wordsAfter(name).join(" ")}" ;;`,
  );
  return [
    "# bash completion for parabola",
    "_parabola() {",
    // bash passes the word being completed as $2.
    '  local cur="$2" words',
    '  if [ "$COMP_CWORD" -eq 1 ]; then',
    `    words="${topLevelNames().join(" ")} help"`,
    "  else",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash array syntax
    '    case "${COMP_WORDS[1]}" in',
    ...cases,
    "    *) words= ;;",
    "    esac",
    "  fi",
    '  COMPREPLY=($(compgen -W "$words" -- "$cur"))',
    "}",
    "complete -F _parabola parabola",
  ].join("\n");
}

function zshCompletion(): string {
  const cases = topLevelNames().map(
    (name) => `    ${name}) compadd -- ${wordsAfter(name).join(" ")} ;;`,
  );
  return [
    "#compdef parabola",
    "_parabola() {",
    "  if (( CURRENT == 2 )); then",
    `    compadd -- ${topLevelNames().join(" ")} help`,
    "    return",
    "  fi",
    '  case "$words[2]" in',
    ...cases,
    "  esac",
    "}",
    "if (( $+functions[compdef] )); then compdef _parabola parabola; fi",
  ].join("\n");
}

const fishQuote = (text: string) => `'${text.replace(/[\\']/g, "\\$&")}'`;

function fishCompletion(): string {
  const lines = ["# fish completion for parabola", "complete -c parabola -f"];
  for (const name of topLevelNames()) {
    const summary =
      CLI_COMMANDS.find((command) => command.name === name)?.summary ??
      `${name} commands`;
    lines.push(
      `complete -c parabola -n __fish_use_subcommand -a ${name} -d ${fishQuote(summary)}`,
    );
  }
  for (const command of CLI_COMMANDS) {
    const [first, second] = command.name.split(" ");
    const when = `-n ${fishQuote(`__fish_seen_subcommand_from ${first}`)}`;
    if (second !== undefined) {
      lines.push(
        `complete -c parabola ${when} -a ${second} -d ${fishQuote(command.summary)}`,
      );
    }
    for (const flag of [...command.flags, ...CLI_GLOBAL_FLAGS]) {
      const long = flag.negated ? `no-${flag.name}` : flag.name;
      // -x offers only the listed choices; -r leaves file names open for paths.
      const takes =
        flag.value === undefined ? "" : flag.choices ? " -x" : " -r";
      const choices = flag.choices
        ? ` -a ${fishQuote(flag.choices.join(" "))}`
        : "";
      lines.push(
        `complete -c parabola ${when} -l ${long}${takes}${choices} -d ${fishQuote(flag.description)}`,
      );
    }
  }
  lines.push(
    `complete -c parabola -n ${fishQuote("__fish_seen_subcommand_from completion")} -a ${fishQuote(COMPLETION_SHELLS.join(" "))}`,
  );
  return [...new Set(lines)].join("\n");
}

export function renderCompletion(shell: CompletionShell): string {
  if (shell === "bash") {
    return bashCompletion();
  }
  return shell === "zsh" ? zshCompletion() : fishCompletion();
}

// Backslashes are escaped first so an escaped pipe is never read as a trailing backslash.
export const escapeTableCell = (text: string) =>
  text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");

/** The CLI reference page for the docs site, built from the same definitions. */
export function renderCliReferenceMarkdown(): string {
  const sections = CLI_COMMANDS.map((command) =>
    [
      `## \`parabola ${command.name}\``,
      "",
      `${command.summary}.`,
      "",
      "```sh",
      commandUsage(command),
      "```",
      "",
      "| Option | Description |",
      "| --- | --- |",
      ...[...command.flags, ...CLI_GLOBAL_FLAGS].map(
        (flag) =>
          `| \`${escapeTableCell(flagSyntax(flag))}\` | ${escapeTableCell(flag.description + flagNotes(flag))} |`,
      ),
      "",
      "```sh",
      ...command.examples,
      "```",
    ].join("\n"),
  );
  return [
    "# CLI reference",
    "",
    "Generated from the command definitions in `src/cli-commands.ts`. `parabola <command> --help` prints the same options.",
    "",
    ...sections.flatMap((section) => [section, ""]),
    "## Exit codes",
    "",
    "Without `--structured-exit-codes`, any failure exits with 1.",
    "",
    "| Code | Meaning |",
    "| --- | --- |",
    ...CLI_EXIT_CODE_DESCRIPTIONS.map(
      ([code, text]) => `| ${code} | ${text} |`,
    ),
    "",
  ].join("\n");
}
