/**
 * A push with the App's token (§8.5, §8.6). The engine mints a token for
 * that push only (one repository, Contents and, when the App has it,
 * Workflows write) and runs `git push` on the run's node through the node
 * runtime, to the repository's HTTPS address:
 *
 * - the token is in the environment of that one `exec` only, as
 *   `BOARD_GITHUB_TOKEN`, never in its arguments, a file, a worktree or the
 *   git config;
 * - git reads it through a one-shot credential helper given on the command
 *   line (`-c credential.helper=…`), after an empty `credential.helper` that
 *   drops every helper the node's git config names, so none of them is
 *   asked for a password or told to store the token;
 * - the token is revoked as soon as the push ends, whatever its outcome.
 *
 * Agents never get it: it is never put in a terminal's environment.
 */
import type { ExecOptions, ExecResult } from "../../runtime/types.ts";
import type { GitHubApp } from "./app.ts";
import { type GitHubRepo, httpsUrl } from "./remote.ts";

/** The environment variable the push's credential helper reads. */
export const PUSH_TOKEN_ENV = "BOARD_GITHUB_TOKEN";

/**
 * The credential helper: for `get`, the App's token as the password of the
 * user `x-access-token`; nothing for `store` and `erase`.
 */
export const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${PUSH_TOKEN_ENV}"; }; f`;

/** How long a push may take, in s (as other network steps, §7.5). */
export const PUSH_TIMEOUT = 600;

/** Runs a command on the run's node (the node runtime's `exec`). */
export type NodeExec = (argv: string[], options: ExecOptions) => Promise<ExecResult>;

export interface PushRequest {
  repo: GitHubRepo;
  /** The clone (or worktree) to push from, on the node. */
  clone: string;
  /** `<commit or branch>:refs/heads/<branch>`. */
  refspec: string;
  /**
   * `--force-with-lease` for the pushed ref: the commit the remote branch
   * must still be at, or `""` when it must not exist (§8.5). A plain push
   * (fast-forward only) without it.
   */
  lease?: { ref: string; expected: string };
}

export type PushOutcome =
  | { ok: true; stdout: string; stderr: string }
  | {
      ok: false;
      /** Why, for `pr_failed` or `integration_failed`. */
      reason: string;
      /** The remote refused it (a lease that no longer holds, a rule), rather than it not running. */
      refused: boolean;
    };

/** The `git push` command line: the token is only named, never in it. */
export function pushArgv(request: PushRequest): string[] {
  const argv = [
    "git",
    "-c",
    "credential.helper=",
    "-c",
    `credential.helper=${CREDENTIAL_HELPER}`,
    "-C",
    request.clone,
    "push",
    "--porcelain",
  ];
  if (request.lease) {
    argv.push(`--force-with-lease=${request.lease.ref}:${request.lease.expected}`);
  }
  argv.push(httpsUrl(request.repo), request.refspec);
  return argv;
}

/**
 * Pushes with a token minted for this push only, and revokes it when the
 * push ends. Never throws: a token GitHub won't give (the App isn't
 * installed, lacks Contents write) or a push that fails is an outcome with
 * the reason.
 */
export async function pushWithAppToken(
  app: GitHubApp,
  exec: NodeExec,
  request: PushRequest,
): Promise<PushOutcome> {
  let token: string;
  try {
    token = (await app.pushToken(request.repo)).token;
  } catch (error) {
    return { ok: false, reason: (error as Error).message, refused: false };
  }
  try {
    const result = await exec(pushArgv(request), {
      env: { [PUSH_TOKEN_ENV]: token, GIT_TERMINAL_PROMPT: "0" },
      timeoutSeconds: PUSH_TIMEOUT,
    });
    if (result.code === 0 && !result.timedOut) {
      return { ok: true, stdout: result.stdout, stderr: result.stderr };
    }
    const said = scrub((result.stderr.trim() || result.stdout.trim()).slice(0, 2000), token);
    if (result.timedOut) return { ok: false, reason: "the push timed out", refused: false };
    return {
      ok: false,
      reason: said === "" ? `git push exited with ${result.code}` : said,
      // `--porcelain` marks a ref the remote refused with `!`.
      refused: /^!\t/m.test(result.stdout) || /\[(remote )?rejected\]/.test(said),
    };
  } catch (error) {
    return { ok: false, reason: scrub((error as Error).message, token), refused: false };
  } finally {
    await app.revoke(token).catch(() => {
      // It lapses within the hour anyway (§8.6).
    });
  }
}

/** A message with the token taken out, in case anything echoed it. */
function scrub(text: string, token: string): string {
  return token === "" ? text : text.split(token).join("***");
}
