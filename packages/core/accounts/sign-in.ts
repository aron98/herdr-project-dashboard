/**
 * An agent that stopped because its own login no longer works (§7.8): the
 * engine reads the screen of a resting, blocked or ended agent, as for a
 * usage limit (§7.11), and looks for the harness's sign-in screen. Pure.
 */
import type { Harness, RunSignIn } from "../model/index.ts";

/** The first line below Claude Code's transcript: a rule, or the box of its input. */
const RULE = /^(?:[─━▔]{3,}|[╭╰]─)/;
/** What only follows its refusal once the session went on: text, a call, a prompt, a result, a finished turn. */
const WENT_ON = /^[●⏺❯>] |^ {0,2}⎿\s|^∷ |^✻ \S+ for \d+[hms]\b/;
/**
 * Claude Code's own words after `∷`, the whole message (seen on 2.1.357 and
 * 2.1.358): "Login expired · Sign in again to continue", "Login reached its
 * time limit · Please run /login", "Please run /login · API Error: 401 …".
 */
const REFUSAL =
  /^(?:login expired · \S.*|login reached its time limit · \S.*|(?:not logged in|oauth token revoked) · (?:please )?run \/login|please run \/login · api error: 401\b.*)$/i;

/** The lines of its sign-in dialog, in order; the message above it may be out of sight. */
const DIALOG = [
  /^ {0,3}Login$/,
  /^ {0,3}Your login expired\. Sign in again to continue\.$/,
  /^ {0,3}Select login method:$/,
] as const;
const DIALOG_END = /^ {0,3}esc to cancel$/i;

/**
 * Whether a terminal's text ends at the harness's sign-in screen. Only the
 * harness's own message counts, standing where it puts it (after `∷` in the
 * first column, which neither the agent nor a tool can write to) with
 * nothing of the session after it; or its dialog, as the last thing on the
 * screen. When in doubt it is none. Only Claude Code's is known.
 */
export function showsSignIn(harness: Harness, text: string): boolean {
  if (harness !== "claude") return false;
  const lines = text
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const dialog = dialogStart(lines);
  if (dialog !== undefined) return true;
  const at = lines.findLastIndex((line) => /^∷ /.test(line));
  if (at < 0) return false;
  const message = [(lines[at] as string).slice(2)];
  let end = at + 1;
  // Its wrapped lines are indented under it.
  for (; /^ {2,}\S/.test(lines[end] ?? ""); end++) message.push((lines[end] as string).trim());
  if (!REFUSAL.test(message.join(" "))) return false;
  for (const line of lines.slice(end)) {
    if (RULE.test(line)) return true;
    if (WENT_ON.test(line)) return false;
  }
  return true;
}

/** The dialog's first line, when the dialog is the last thing on the screen. */
function dialogStart(lines: readonly string[]): number | undefined {
  if (!DIALOG_END.test(lines.at(-1) ?? "")) return undefined;
  const title = lines.findLastIndex((line) => DIALOG[0].test(line));
  if (title < 0) return undefined;
  const rest = lines.slice(title + 1).filter((line) => line !== "");
  if (!DIALOG[1].test(rest[0] ?? "") || !DIALOG[2].test(rest[1] ?? "")) return undefined;
  return rest.some((line) => /^[●⏺∷✻] /.test(line)) ? undefined : title;
}

/** Which login of the agent it is, and where: `claude on gpu-box (account company)`. */
export function signInSubject(
  signIn: Pick<RunSignIn, "agent" | "account" | "sandbox">,
  node: string,
): string {
  const which = [
    ...(signIn.account !== undefined ? [`account ${signIn.account}`] : []),
    ...(signIn.sandbox !== undefined ? [`in its ${signIn.sandbox} sandbox`] : []),
  ];
  return `${signIn.agent} on ${node}${which.length > 0 ? ` (${which.join(", ")})` : ""}`;
}

/** What an inbox item says of a run that stopped at the sign-in screen (§11). */
export function signInReason(
  signIn: Pick<RunSignIn, "agent" | "account" | "sandbox">,
  node: string,
): string {
  return `${signInSubject(signIn, node)} is signed out: sign in there (run ${signIn.agent}, then /login)`;
}
