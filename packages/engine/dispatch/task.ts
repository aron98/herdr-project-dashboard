/**
 * Task delivery (§7.6): how a run's agent gets its task. A profile with
 * `task = "argv"` gets it as the last argument of its command; one with
 * `task = "send"` gets it typed in once the agent reports `idle`.
 *
 * `hc send` pastes the text wrapped in `<hc from="…">` tags (spike S2), which
 * agents read fine. Text that must arrive verbatim is pressed key by key with
 * `hc keys` instead, which can only type the characters of
 * {@link VERBATIM_CHARACTERS}.
 */
import type { ResolvedProfile } from "@herdr-board/core";
import {
  type EventStream,
  type NodeRuntime,
  RuntimeError,
  type SendResult,
  type TerminalAddress,
} from "../runtime/types.ts";

/**
 * The command of a run without a sandbox (§7.6, §12.1): the profile's argv,
 * then Claude Code's `--model` and `--effort` when the profile sets them,
 * then the task for `task = "argv"`. An omac run's is `runCommand`'s
 * (`omac.ts`).
 */
export function runArgv(
  profile: Pick<ResolvedProfile, "argv" | "task" | "model" | "effort">,
  task: string,
): string[] {
  return [
    ...profile.argv,
    ...(profile.model !== undefined ? ["--model", profile.model] : []),
    ...(profile.effort !== undefined ? ["--effort", profile.effort] : []),
    ...(profile.task === "argv" ? [task] : []),
  ];
}

// ── Verbatim text ─────────────────────────────────────────────────────────────

/** Punctuation `hc keys` presses under its own name (herdr-core 0.1.22). */
const PUNCTUATION = "-,;'=[]\\`/.";

/**
 * The characters {@link keysForText} can type: letters, digits, space and
 * {@link PUNCTUATION}. `hc keys` has no names for shifted punctuation
 * (`! " # { < ?` …), line breaks or characters outside ASCII.
 */
export const VERBATIM_CHARACTERS = `a-z A-Z 0-9, space and ${PUNCTUATION}`;

/**
 * The `hc keys` names that type `text`: a lowercase letter, digit or
 * punctuation mark is its own name, an uppercase letter is `shift+<letter>`
 * (`hc keys` types `A` as `a`), a space is `space`. Throws a `RuntimeError`
 * (`invalid_params`) for a character `hc keys` can't type.
 */
export function keysForText(text: string): string[] {
  const keys: string[] = [];
  for (const char of text) {
    if (/^[a-z0-9]$/.test(char) || PUNCTUATION.includes(char)) keys.push(char);
    else if (/^[A-Z]$/.test(char)) keys.push(`shift+${char.toLowerCase()}`);
    else if (char === " ") keys.push("space");
    else {
      throw new RuntimeError(
        "invalid_params",
        `can't type ${JSON.stringify(char)} verbatim`,
        `hc keys can type ${VERBATIM_CHARACTERS}; use send for other text`,
      );
    }
  }
  return keys;
}

/**
 * Types `text` exactly as it is, with `hc keys`, then presses Enter. Unlike
 * `send`, it doesn't wait or check the agent's status: it is also how a
 * blocked agent's dialog is answered.
 */
export async function typeVerbatim(
  runtime: NodeRuntime,
  terminal: TerminalAddress,
  text: string,
  options: { enter?: boolean } = {},
): Promise<void> {
  const keys = keysForText(text);
  if (options.enter ?? true) keys.push("enter");
  await runtime.keys(terminal, keys);
}

// ── Waiting for idle ──────────────────────────────────────────────────────────

/** How long a `send` profile's agent may take to report `idle` after it starts. */
export const IDLE_TIMEOUT_MS = 5 * 60_000;

export interface WaitOptions {
  /** Labels the terminal carries, to narrow the subscription (`board.run`). */
  labels?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Resolves once `terminal` reports `idle` (OSC 7501), at once if it already
 * does. Rejects with a `RuntimeError`: `timeout` when it doesn't within
 * `timeoutMs`, `finished` when its program ends first, `not_found` when the
 * runtime doesn't know it, or the error that ended the event stream.
 */
export function waitForIdle(
  runtime: NodeRuntime,
  terminal: TerminalAddress,
  options: WaitOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? IDLE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let done = false;
    let stream: EventStream | undefined;
    const finish = (error?: RuntimeError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream?.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () =>
        finish(
          new RuntimeError(
            "timeout",
            `${terminal} didn't report idle within ${Math.round(timeoutMs / 1000)} s`,
          ),
        ),
      timeoutMs,
    );
    const ended = () => new RuntimeError("finished", `${terminal} ended before it was idle`);
    stream = runtime.events(options.labels ? { labels: options.labels } : {}, (event) => {
      if (event.type === "snapshot") {
        const info = event.terminals.find((t) => t.address === terminal);
        if (!info) finish(new RuntimeError("not_found", `no terminal ${terminal}`));
        else if (info.state === "finished") finish(ended());
        else if (info.status?.state === "idle") finish();
      } else if (event.terminal !== terminal) {
        return;
      } else if (event.type === "status" && event.status?.state === "idle") {
        finish();
      } else if (event.type === "finished") {
        finish(ended());
      }
    });
    if (done) stream.close();
    stream.ready.catch((error: unknown) => finish(asRuntimeError(error)));
    void stream.closed.then(({ error }) =>
      finish(error ?? new RuntimeError("unavailable", "the event stream ended")),
    );
  });
}

function asRuntimeError(error: unknown): RuntimeError {
  return error instanceof RuntimeError
    ? error
    : new RuntimeError("unavailable", error instanceof Error ? error.message : String(error));
}

// ── Delivery ──────────────────────────────────────────────────────────────────

export interface DeliverOptions extends WaitOptions {
  /** Type the task with `hc keys` so it arrives without `<hc>` tags. */
  verbatim?: boolean;
}

/**
 * Delivers a run's task after its terminal started (§7.6). For `task =
 * "argv"` the task is already in the command ({@link runArgv}): nothing to
 * do, `null`. For `task = "send"` it waits for `idle`, then types the task in
 * with `send`, or verbatim with `keys`; `send` answers with its result.
 */
export async function deliverTask(
  runtime: NodeRuntime,
  terminal: TerminalAddress,
  profile: Pick<ResolvedProfile, "task">,
  task: string,
  options: DeliverOptions = {},
): Promise<SendResult | null> {
  if (profile.task === "argv") return null;
  // Check before waiting: a task `keys` can't type fails at once.
  const keys = options.verbatim ? [...keysForText(task), "enter"] : undefined;
  await waitForIdle(runtime, terminal, options);
  if (!keys) return runtime.send(terminal, task);
  await runtime.keys(terminal, keys);
  return null;
}
