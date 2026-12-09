/** A small argument parser for the `board` commands: positionals and `--flags`. */

/**
 * How a flag takes its value: `string` once, `list` repeated or
 * comma-separated, `boolean` none. `path` is a `string` that names a file or
 * folder, and `input` one that may also be `-` for standard input: a value
 * that is empty or starts with `-` is refused, as an option given where the
 * path belongs (`--data-dir --help`), not a file to create or read.
 */
export type FlagKind = "string" | "list" | "boolean" | "path" | "input";
export type FlagSpec = Readonly<Record<string, FlagKind>>;

export interface ParsedArgs {
  positionals: string[];
  strings: Map<string, string>;
  lists: Map<string, string[]>;
  booleans: Set<string>;
}

/** A command line the command can't take; exits with 2 and the usage. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * Parses `argv` against `spec`. `--name value` and `--name=value` both work;
 * `--` ends the flags. An unknown flag, or one without its value, is a
 * {@link UsageError}.
 */
export function parseArgs(argv: readonly string[], spec: FlagSpec): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    strings: new Map(),
    lists: new Map(),
    booleans: new Set(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      parsed.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--") || arg === "-") {
      if (arg.startsWith("-") && arg !== "-") throw new UsageError(`unknown option ${arg}`);
      parsed.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const kind = spec[name];
    if (kind === undefined) throw new UsageError(`unknown option --${name}`);
    if (kind === "boolean") {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      parsed.booleans.add(name);
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i++;
    }
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    if (
      (kind === "path" || kind === "input") &&
      (value === "" || (value.startsWith("-") && !(kind === "input" && value === "-")))
    ) {
      throw new UsageError(
        `--${name} takes a path${kind === "input" ? " (or - for standard input)" : ""}, ` +
          `not ${JSON.stringify(value)}`,
      );
    }
    if (kind !== "list") {
      if (parsed.strings.has(name)) throw new UsageError(`--${name} is given twice`);
      parsed.strings.set(name, value);
    } else {
      const items = value
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v !== "");
      parsed.lists.set(name, [...(parsed.lists.get(name) ?? []), ...items]);
    }
  }
  return parsed;
}

/** The positionals, checked against the names the command takes. */
export function positionals(args: ParsedArgs, names: readonly string[], usage: string): string[] {
  if (args.positionals.length < names.length) {
    throw new UsageError(`missing ${names[args.positionals.length]}\n\n${usage}`);
  }
  if (args.positionals.length > names.length) {
    throw new UsageError(`unexpected argument ${args.positionals[names.length]}\n\n${usage}`);
  }
  return args.positionals;
}
