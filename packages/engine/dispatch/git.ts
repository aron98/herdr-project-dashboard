/**
 * Every git command the engine runs on a project's clone or one of its
 * worktrees (§7.12). A run can write part of the clone's git folder, and the
 * person's own checkout can be the clone, so before each command, in the same
 * `exec` on the node:
 *
 * - the worktree's `.git` file, its `commondir` and its `gitdir` must name
 *   each other, and the clone the caller expects;
 * - `objects/info/` must hold no `alternates` or `http-alternates`;
 * - the folders a run can write must hold no link git would write or read
 *   through, nor be one: git makes none there;
 * - `config`, the worktree's `config.worktree` and nothing they include must
 *   set a key that runs a program ({@link REFUSED_GIT_KEYS_ERE});
 *
 * and git then runs with hooks, pager, editor, askpass and the system config
 * off, and with the git folder and work tree given. A refusal is a
 * {@link GitRefused} whatever the caller does with a failing command.
 */
import { GIT_OVERRIDES, REFUSED_GIT_KEYS_ERE } from "@herdr-board/core";
import type { ExecOptions, ExecResult, NodeRuntime } from "../runtime/types.ts";

/** The argument that names a guarded git command in `exec` calls (its `$0`). */
export const GIT_GUARD = "board-git";

/** The guard's exit code for a refusal; git itself has none of it. */
const REFUSED = 97;
const REFUSAL = `${GIT_GUARD}: refused: `;

/** The engine refused to run git on a clone: the message names the file, and the key. */
export class GitRefused extends Error {
  override readonly name = "GitRefused";
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const OVERRIDES = GIT_OVERRIDES.map((o) => `-c ${quoted(o)}`).join(" ");

/** The environment every git command of the engine runs with. */
const GIT_ENV = `unset CDPATH GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_ASKPASS GIT_EXTERNAL_DIFF GIT_PROXY_COMMAND
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat GIT_EDITOR=false GIT_SEQUENCE_EDITOR=false
if [ -z "\${GIT_SSH_COMMAND:-}" ]; then
  GIT_SSH_COMMAND=$(cd / && git config --global --includes --get core.sshCommand 2>/dev/null) || GIT_SSH_COMMAND=
  [ -n "$GIT_SSH_COMMAND" ] || GIT_SSH_COMMAND=ssh
fi
export GIT_SSH_COMMAND
`;

/**
 * Shell functions for the scripts that run git more than once:
 * `board_guard <folder> [<its clone>]` checks the folder and sets `bg_dir`,
 * `bg_git` (its git folder) and `bg_common` (the clone's); `board_git …`
 * runs git there. `board_remove_worktree <worktree>` removes it from its clone.
 */
export const GIT_GUARD_LIB = `${GIT_ENV}refuse() { printf '${REFUSAL}%s\\n' "$1" >&2; exit ${REFUSED}; }
real() { (cd -P -- "$1" 2>/dev/null && pwd -P); }
board_guard() {
  bg_dir=$(real "$1") || { echo "fatal: cannot change to '$1'" >&2; exit 128; }
  bg_clone=""
  if [ -n "\${2:-}" ]; then bg_clone=$(real "$2") || refuse "the clone $2 is gone"; fi
  if [ -d "$bg_dir/.git" ]; then
    [ -z "$bg_clone" ] || [ "$bg_clone" = "$bg_dir" ] || refuse "$bg_dir/.git is a folder, not the file git wrote for this worktree of $bg_clone"
    bg_git=$(real "$bg_dir/.git") || refuse "$bg_dir/.git can't be opened"
    bg_common=$bg_git
  elif [ -L "$bg_dir/.git" ]; then
    refuse "$bg_dir/.git is a link"
  elif [ -f "$bg_dir/.git" ]; then
    bg_line=$(cat "$bg_dir/.git") || refuse "$bg_dir/.git can't be read"
    case "$bg_line" in "gitdir: "*) bg_to=\${bg_line#gitdir: } ;; *) refuse "$bg_dir/.git doesn't name a worktree's git folder" ;; esac
    case "$bg_to" in /*) ;; *) bg_to=$bg_dir/$bg_to ;; esac
    bg_git=$(real "$bg_to") || refuse "$bg_dir/.git names $bg_to, which isn't there"
    for bg_f in commondir gitdir; do
      if [ -L "$bg_git/$bg_f" ] || [ ! -f "$bg_git/$bg_f" ]; then refuse "$bg_dir/.git names $bg_git, which has no $bg_f file"; fi
    done
    bg_to=$(cat "$bg_git/commondir")
    case "$bg_to" in /*) ;; *) bg_to=$bg_git/$bg_to ;; esac
    bg_common=$(real "$bg_to") || refuse "$bg_git/commondir names a folder that isn't there"
    [ "\${bg_git%/*}" = "$bg_common/worktrees" ] || refuse "$bg_git/commondir doesn't name the clone the worktree is of"
    bg_to=$(cat "$bg_git/gitdir")
    case "$bg_to" in /*) ;; *) bg_to=$bg_git/$bg_to ;; esac
    [ "$(real "\${bg_to%/*}")/\${bg_to##*/}" = "$bg_dir/.git" ] || refuse "$bg_git/gitdir doesn't name the worktree $bg_dir"
    if [ -n "$bg_clone" ] && [ -d "$bg_clone/.git" ] && [ "$(real "$bg_clone/.git")" != "$bg_common" ]; then
      refuse "$bg_dir/.git names $bg_git, which isn't in the clone $bg_clone"
    fi
  else
    echo "fatal: not a git repository: $bg_dir" >&2
    exit 128
  fi
  for bg_f in alternates http-alternates; do
    if [ -e "$bg_common/objects/info/$bg_f" ] || [ -L "$bg_common/objects/info/$bg_f" ]; then
      refuse "the clone has $bg_common/objects/info/$bg_f, which takes objects from another folder"
    fi
  done
  for bg_f in objects objects/info refs/heads/board logs/refs/heads/board; do
    [ ! -L "$bg_common/$bg_f" ] || refuse "$bg_common/$bg_f is a link, which git didn't make: put the folder back"
  done
  bg_f=$(find "$bg_common/refs/heads/board" "$bg_common/logs/refs/heads/board" -type l 2>/dev/null | head -n 1)
  if [ -z "$bg_f" ] && [ "$bg_git" != "$bg_common" ]; then
    bg_f=$(find "$bg_git" -name modules -prune -o -type l -print 2>/dev/null | head -n 1)
  fi
  [ -z "$bg_f" ] || refuse "$bg_f is a link, which git didn't make: remove it"
  for bg_f in "$bg_common/config" "$bg_common/config.worktree" "$bg_git/config.worktree"; do
    if [ ! -e "$bg_f" ] && [ ! -L "$bg_f" ]; then continue; fi
    bg_keys=$(cd / && git config --file "$bg_f" --no-includes --name-only --list) || refuse "the clone's config $bg_f can't be read"
    bg_key=$(printf '%s\\n' "$bg_keys" | LC_ALL=C grep -E ${quoted(REFUSED_GIT_KEYS_ERE)} | head -n 1)
    [ -z "$bg_key" ] || refuse "the clone's config $bg_f sets $bg_key, which can make git run a program or read another config: remove it there, or move it to the node user's global git config"
  done
}
board_git() { git --git-dir="$bg_git" --work-tree="$bg_dir" ${OVERRIDES} "$@"; }
board_remove_worktree() {
  board_guard "$1"
  [ "$bg_git" != "$bg_common" ] || { echo "fatal: $1 is not a worktree" >&2; exit 1; }
  (cd / && git --git-dir="$bg_common" ${OVERRIDES} worktree remove --force "$1")
}
`;

/** `$1` the folder, `$2` its clone or empty, then git's arguments. */
const GUARDED = `${GIT_GUARD_LIB}board_guard "$1" "$2"
cd "$bg_dir" || exit 128
shift 2
exec git --git-dir="$bg_git" --work-tree="$bg_dir" ${OVERRIDES} "$@"
`;

/** A git command on no clone yet (`git clone`): the overrides alone. */
const UNGUARDED = `${GIT_ENV}exec git ${OVERRIDES} "$@"
`;

/** What a git command may say about the folder it runs in. */
export interface GitExecOptions extends ExecOptions {
  /** The clone the folder must be a worktree of, when the caller knows it. */
  clone?: string | undefined;
}

/**
 * The command that runs `argv`, a `git [-c <key>=<value>]… -C <folder> …` or
 * a `git clone …`, with the engine's checks and overrides. Any other form is
 * a mistake in the engine.
 */
export function guardedGit(argv: readonly string[], clone?: string): string[] {
  const options: string[] = [];
  let at = 1;
  while (argv[at] === "-c") {
    options.push("-c", argv[at + 1] ?? "");
    at += 2;
  }
  if (argv[at] === "clone") {
    return ["sh", "-c", UNGUARDED, GIT_GUARD, ...options, ...argv.slice(at)];
  }
  const folder = argv[at + 1];
  if (argv[0] !== "git" || argv[at] !== "-C" || folder === undefined) {
    throw new Error(`a git command names its folder with -C: ${argv.join(" ")}`);
  }
  return ["sh", "-c", GUARDED, GIT_GUARD, folder, clone ?? "", ...options, ...argv.slice(at + 2)];
}

/** A script that runs guarded git itself ({@link GIT_GUARD_LIB}), with its arguments. */
export function guardedScript(script: string, args: readonly string[]): string[] {
  return ["sh", "-c", `${GIT_GUARD_LIB}${script}`, GIT_GUARD, ...args];
}

/**
 * Runs `argv` on the node, a git command with the engine's checks
 * ({@link guardedGit}). Throws {@link GitRefused} when they refuse.
 */
export async function execGuarded(
  runtime: NodeRuntime,
  node: string,
  argv: string[],
  options: GitExecOptions = {},
): Promise<ExecResult> {
  const { clone, ...execOptions } = options;
  const command = argv[0] === "git" ? guardedGit(argv, clone) : argv;
  const result = await runtime.exec(node, command, execOptions);
  if (result.code === REFUSED && command[3] === GIT_GUARD) {
    const line = result.stderr.split("\n").find((l) => l.startsWith(REFUSAL));
    if (line !== undefined) {
      throw new GitRefused(`git isn't run on ${node}: ${line.slice(REFUSAL.length)} (§7.12)`);
    }
  }
  return result;
}

/**
 * The plain git command inside a guarded one, for tests and messages:
 * `git [-c …] -C <folder> …`; any other command as it is.
 */
export function plainGit(argv: readonly string[]): string[] {
  if (argv[0] !== "sh" || argv[3] !== GIT_GUARD) return [...argv];
  if (argv[2] === UNGUARDED) return ["git", ...argv.slice(4)];
  if (argv[2] !== GUARDED) return ["sh", ...argv.slice(4)];
  const [folder = "", , ...rest] = argv.slice(4);
  return ["git", "-C", folder, ...rest];
}
