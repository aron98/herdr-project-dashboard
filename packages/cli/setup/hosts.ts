/**
 * Where guided setup runs its shell scripts (§4.7): this machine, or another
 * over SSH ({@link Node}). Both run `sh -s` with the script on its standard
 * input, so every step is the same script wherever it runs.
 */

import { CliError } from "../client.ts";
import { Node, type RunOptions, SH_TIMEOUT_MS, shQuote, why } from "../commands/engine-install.ts";
import { spawnExec } from "../commands/nodes.ts";
import type { CliContext, Exec, ExecResult } from "../context.ts";
import { execFor, labelOf } from "../progress.ts";

export interface Host {
  /** How messages name it: its SSH host, or "this machine". */
  readonly name: string;
  /** Whether it is this machine. */
  readonly local: boolean;
  run(script: string, options?: RunOptions): Promise<ExecResult>;
  sh(script: string, what: string, options?: RunOptions): Promise<string>;
}

/** This machine, through `sh -s`. */
export class LocalHost implements Host {
  readonly name = "this machine";
  readonly local = true;
  constructor(private readonly exec: Exec) {}

  run(script: string, options: RunOptions = {}): Promise<ExecResult> {
    return this.exec(["sh", "-s"], {
      ...options,
      input: script,
      timeoutMs: options.timeoutMs ?? SH_TIMEOUT_MS,
    });
  }

  async sh(script: string, what: string, options: RunOptions = {}): Promise<string> {
    const result = await this.run(script, { step: labelOf(what, this.name), ...options });
    if (result.code !== 0) throw new CliError(`${what} on ${this.name} failed: ${why(result)}`);
    return result.stdout;
  }
}

/** Another machine over SSH, with a key. */
export class SshHost implements Host {
  readonly local = false;
  readonly node: Node;
  constructor(
    readonly name: string,
    exec: Exec,
  ) {
    this.node = new Node(name, exec);
  }

  run(script: string, options: RunOptions = {}): Promise<ExecResult> {
    return this.node.run(script, options);
  }

  sh(script: string, what: string, options: RunOptions = {}): Promise<string> {
    return this.node.sh(script, what, options);
  }
}

const ANSWER = "board-setup-answer-begins";
const ANSWER_END = "board-setup-answer-ends";

/**
 * Runs a script whose output is read: only what the script itself printed is
 * returned, whatever the machine's login shell prints around it. Throws when
 * a script that ended well has no such output, so that an answer that
 * couldn't be read is never taken for one.
 */
export async function ask(
  host: Host,
  script: string,
  options: RunOptions = {},
): Promise<ExecResult> {
  const result = await host.run(
    `echo ${ANSWER}\n(\n${script})\ncode=$?\nprintf '\\n%s\\n' ${ANSWER_END}\nexit $code\n`,
    options,
  );
  const begin = result.stdout.indexOf(`${ANSWER}\n`);
  const from = begin + ANSWER.length + 1;
  const to = result.stdout.lastIndexOf(`\n${ANSWER_END}`);
  if (begin >= 0 && to >= from) return { ...result, stdout: result.stdout.slice(from, to) };
  if (result.code !== 0) return result;
  const look = host.local
    ? ""
    : `see what its login shell does with a script (echo 'echo hello' | ssh ${host.name} sh -s must print hello), then `;
  throw new CliError(
    `can't read what ${host.name} answered: the output of setup's script isn't in what came back; ${look}run board setup again`,
  );
}

/** {@link ask}, for a script that must end well: what it printed. */
export async function askText(host: Host, script: string, what: string): Promise<string> {
  const result = await ask(host, script, { step: labelOf(what, host.name) });
  if (result.code !== 0) throw new CliError(`${what} on ${host.name} failed: ${why(result)}`);
  return result.stdout;
}

export function hostFor(target: string | undefined, context: CliContext): Host {
  const exec = execFor(context, spawnExec);
  return target === undefined ? new LocalHost(exec) : new SshHost(target, exec);
}

/**
 * Shell lines that write `content` to `path` (from the home folder) with
 * `mode`, through a temporary file renamed into place.
 */
export function writeFileScript(path: string, content: string, mode = "600"): string {
  const file = `"$HOME"/${shQuote(path)}`;
  return `mkdir -p "$(dirname ${file})"
printf '%s' ${shQuote(content)} > ${file}.board-new
chmod ${mode} ${file}.board-new
mv -f ${file}.board-new ${file}
`;
}

/**
 * Shell lines that add `line` to `path` (from the home folder) unless a line
 * with `marker` (a fixed string) is there already. They stop at the first
 * line that fails, and exit with its status.
 */
export function appendLineScript(path: string, line: string, marker: string, mode = "600"): string {
  const file = `"$HOME"/${shQuote(path)}`;
  return `(set -e
mkdir -p "$(dirname ${file})"
touch ${file}
chmod ${mode} ${file}
if ! grep -qF -- ${shQuote(marker)} ${file}; then
  if [ -s ${file} ] && [ "$(tail -c 1 ${file} | od -An -c | tr -d ' ')" != '\\n' ]; then echo >> ${file}; fi
  printf '%s\\n' ${shQuote(line)} >> ${file}
fi
)
`;
}

/**
 * Shell lines that put `line` in `~/.ssh/authorized_keys`, replacing any line
 * with the key's `blob`. They stop at the first line that fails, and exit with
 * its status.
 */
export function replaceKeyScript(line: string, blob: string): string {
  return `(set -e
f="$HOME/.ssh/authorized_keys"
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
touch "$f"
chmod 600 "$f"
grep -vF ${shQuote(blob)} "$f" > "$f.board-new" || true
printf '%s\\n' ${shQuote(line)} >> "$f.board-new"
cat "$f.board-new" > "$f"
rm -f "$f.board-new"
)
`;
}

/** `key=value` lines as a map. */
export function facts(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  return map;
}
