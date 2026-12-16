/**
 * How guided setup asks (§4.7): every change to the person's machine or a
 * server is shown first, and made only with a yes (or `--yes`). A change
 * that isn't made is printed as what to do by hand.
 */
import { createInterface } from "node:readline/promises";
import { terminalAsk } from "../commands/mods.ts";
import type { CliContext } from "../context.ts";

export interface Asker {
  /** Prints progress; with `--json`, on standard error, and only when it may ask. */
  say(text: string): void;
  /**
   * Shows `what` (a file's text, a command), then asks `question`; true
   * with `--yes`. A no prints `byHand`, what to do instead.
   */
  confirm(question: string, what: string | undefined, byHand: string): Promise<boolean>;
  /** Asks for a line of text; `fallback` without a terminal or for an empty answer. */
  text(question: string, fallback?: string): Promise<string | undefined>;
  /** What was left to do by hand, in order. */
  readonly todo: string[];
  /** `--yes`: agree to every change, and ask for no text either. */
  readonly yes: boolean;
}

export function askerFor(context: CliContext, yes: boolean): Asker {
  // With --json, standard output is the JSON answer only; what each change
  // is still has to be shown before it is asked for, so it goes to stderr.
  const say = (text: string) => {
    if (!context.json) context.out(text);
    else if (!yes) context.err(text);
  };
  const ask = context.ask ?? terminalAsk(context, "pass --yes to agree");
  const prompt = context.prompt ?? terminalPrompt;
  const todo: string[] = [];
  return {
    say,
    todo,
    yes,
    async confirm(question, what, byHand) {
      if (what !== undefined) say(indent(what));
      if (yes || (await ask(question)) === true) return true;
      todo.push(byHand);
      say(`Not done. To do it by hand:\n${indent(byHand)}`);
      return false;
    },
    async text(question, fallback) {
      const answer = (await prompt(question))?.trim();
      return answer ? answer : fallback;
    },
  };
}

/** Asks on the terminal; `undefined` without one. */
async function terminalPrompt(question: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(`${question} `);
  } finally {
    rl.close();
  }
}

export function indent(text: string): string {
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}
