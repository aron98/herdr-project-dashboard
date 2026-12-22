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
 *   asked for a password or told to store the token; the helper answers
 *   for `github.com` only;
 * - no header the node's git config adds is sent: an `http.extraHeader`
 *   (an `AUTHORIZATION` one, say, that a CI checkout leaves behind) would
 *   go out beside the token, so an empty one for the whole address, which
 *   no other rule outdoes, and an empty unscoped one clear the list;
 * - the push can't go anywhere else with the node's own credentials: a
 *   `url.<base>.insteadOf` or `pushInsteadOf` in the node's git config is
 *   outdone by rules for the whole address that map it to itself (git
 *   takes the longest match), and only HTTPS is allowed
 *   (`protocol.allow=never`, `protocol.https.allow=always`): a rewrite git
 *   still prefers (a `pushInsteadOf` of the whole address) fails the push
 *   with a reason that says so when it leads to SSH or a file, and gets no
 *   token when it leads to another HTTPS host, rather than pushing as the
 *   node's user;
 * - no hook runs (`core.hooksPath=/dev/null`): the push runs in the run's
 *   worktree with the token in its environment, and a `pre-push` hook
 *   there could read it;
 * - the token is revoked as soon as the push ends, whatever its outcome.
 *
 * Agents never get it: it is never put in a terminal's environment.
 */
import type { ExecOptions, ExecResult } from "../../runtime/types.ts";
import type { GitHubApp } from "./app.ts";
import { type GitHubRepo, httpsUrl, parseGitHubRepo, sameRepo } from "./remote.ts";

/** The environment variable the push's credential helper reads. */
export const PUSH_TOKEN_ENV = "BOARD_GITHUB_TOKEN";

/**
 * The credential helper: for `get` on `github.com`, the App's token as the
 * password of the user `x-access-token`; nothing for another host (a push
 * an HTTPS rewrite sends elsewhere), nor for `store` and `erase`.
 */
export const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; h=; while IFS= read -r l && test -n "$l"; do case "$l" in host=*) h="\${l#host=}";; esac; done; test "$h" = github.com || exit 0; echo username=x-access-token; echo "password=$${PUSH_TOKEN_ENV}"; }; f`;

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
      /** Refused because the remote branch isn't at the lease's commit. */
      stale?: boolean;
    };

/** The `git push` command line: the token is only named, never in it. */
export function pushArgv(request: PushRequest): string[] {
  const url = httpsUrl(request.repo);
  const argv = [
    "git",
    "-c",
    "credential.helper=",
    "-c",
    `credential.helper=${CREDENTIAL_HELPER}`,
    "-c",
    "http.extraHeader=",
    "-c",
    `http.${url}.extraHeader=`,
    "-c",
    `url.${url}.insteadOf=${url}`,
    "-c",
    `url.${url}.pushInsteadOf=${url}`,
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "core.hooksPath=/dev/null",
    "-C",
    request.clone,
    "push",
    "--porcelain",
  ];
  if (request.lease) {
    argv.push(`--force-with-lease=${request.lease.ref}:${request.lease.expected}`);
  }
  argv.push(url, request.refspec);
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
    const transport = /transport '([^']+)' not allowed/.exec(said)?.[1];
    if (transport !== undefined) {
      return {
        ok: false,
        reason: `the node's git config rewrites ${httpsUrl(request.repo)} to an address over ${transport} (url.<base>.insteadOf or pushInsteadOf), and the App's push goes over HTTPS to GitHub only, never with the node's own credentials: remove or narrow that rule on the node (${said})`,
        refused: false,
      };
    }
    return {
      ok: false,
      reason: said === "" ? `git push exited with ${result.code}` : said,
      // `--porcelain` marks a ref the remote refused with `!`.
      refused: /^!\t/m.test(result.stdout) || /\[(remote )?rejected\]/.test(said),
      ...(/\(stale info\)/.test(`${result.stdout}\n${result.stderr}`) ? { stale: true } : {}),
    };
  } catch (error) {
    return { ok: false, reason: scrub((error as Error).message, token), refused: false };
  } finally {
    await app.revoke(token).catch(() => {
      // It lapses within the hour anyway (§8.6).
    });
  }
}

/**
 * Whether the clone's `origin` is `repo`: only then does a push to the
 * repository's HTTPS address say where `origin`'s branch is now.
 */
export async function originIsRepo(
  exec: NodeExec,
  clone: string,
  repo: GitHubRepo,
): Promise<boolean> {
  const origin = await exec(["git", "-C", clone, "remote", "get-url", "origin"], {}).catch(
    () => undefined,
  );
  const originRepo = origin ? parseGitHubRepo(origin.stdout) : undefined;
  return originRepo !== undefined && sameRepo(originRepo, repo);
}

/** A message with the token taken out, in case anything echoed it. */
function scrub(text: string, token: string): string {
  return token === "" ? text : text.split(token).join("***");
}
