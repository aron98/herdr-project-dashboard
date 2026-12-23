/**
 * What the engine checks of a clone's objects and branches (§7.12), since a
 * run may write all of `objects/` and `refs/heads/board/` there: omac's
 * rules allow a folder, not one name in it, and can't allow creating a file
 * without replacing it. Both are checks before use: a run still under way
 * can write between the check and the command that follows (§15).
 */
import type { Run } from "@herdr-board/core";
import { type Exec, NETWORK_TIMEOUT } from "./checkout.ts";
import { guardedScript } from "./git.ts";

/**
 * Where the engine records the head of a ticket's branch in its clone: a ref
 * outside the folder a sandboxed run may write.
 */
export function recordedHeadRef(ticket: string): string {
  return `refs/board/heads/${ticket}`;
}

/**
 * `$1` clone, `$2` commit: every object of the commit's tree is copied into
 * an empty repository, where git names each by its content; one that is then
 * missing had other content than its name says.
 */
const HASH_SCRIPT = `board_guard "$1"
cd "$bg_dir" || exit 1
at=$(board_git rev-parse --verify --quiet "$2^{commit}") || { echo "no commit $2 in the clone" >&2; exit 1; }
t=$(mktemp -d) || exit 1
trap 'rm -rf "$t"' EXIT
wrong() { echo "an object of $2 ($at) can't be trusted: $1; fetch it again into a fresh clone" >&2; exit 1; }
format=$(board_git rev-parse --show-object-format) || exit 1
git init -q --bare --template= --object-format="$format" "$t/check" || exit 1
board_git rev-list --objects --no-walk "$at" >"$t/list" 2>"$t/said" || wrong "$(head -n 3 "$t/said")" "$2"
cut -d ' ' -f 1 "$t/list" >"$t/names"
board_git pack-objects -q --stdout <"$t/names" >"$t/pack" 2>"$t/said" || wrong "$(head -n 3 "$t/said")" "$2"
git --git-dir="$t/check" index-pack --stdin <"$t/pack" >/dev/null 2>"$t/said" || wrong "$(head -n 3 "$t/said")" "$2"
bad=$(git --git-dir="$t/check" cat-file --batch-check <"$t/names" | sed -n 's/ missing$//p' | head -n 1)
[ -z "$bad" ] || wrong "the content of $bad doesn't match its name" "$2"
`;

/** Fails the step when an object of `commit`'s tree isn't what its name says (§7.12). */
export async function checkObjects(must: Exec, clone: string, commit: string): Promise<void> {
  await must("objects", guardedScript(HASH_SCRIPT, [clone, commit]), {
    timeoutSeconds: NETWORK_TIMEOUT,
  });
}

/**
 * `$1` clone, `$2` branch, `$3` its recorded head's ref, `$4` the worktree
 * that has it checked out or empty, `$5` the worktree root or empty, `$6` and
 * `$7` where the ticket's own worktree may be, then the heads the board's
 * records know. The ticket's worktree's own reflog tells where its run (or
 * the person) left the branch: no other run can write it. A run can write
 * its own worktree's `HEAD`, though, and so claim another ticket's branch:
 * a worktree under the root must be the ticket's.
 */
const HEAD_SCRIPT = `clone=$1 branch=$2 record=$3 worktree=$4 root=$5 own=$6 last=$7
shift 7
board_guard "$clone"
if [ -n "$worktree" ] && [ -n "$root" ] && root=$(real "$root") && there=$(real "$worktree"); then
  case "$there" in
    "$root"/*)
      if [ "$there" != "$(real "$own")" ] && { [ -z "$last" ] || [ "$there" != "$(real "$last")" ]; }; then
        echo "the branch $branch is checked out in $there, which isn't the ticket's worktree: switch that worktree to its own branch, or remove it" >&2
        exit 1
      fi ;;
  esac
fi
at=$(board_git rev-parse --verify --quiet "refs/heads/$branch^{commit}") || exit 0
known=no
[ "$(board_git rev-parse --verify --quiet "$record^{commit}")" != "$at" ] || known=yes
for head in "$@"; do
  [ "$(board_git rev-parse --verify --quiet "$head^{commit}")" != "$at" ] || known=yes
done
if [ $known = no ] && [ -n "$worktree" ] && [ -e "$worktree/.git" ]; then
  board_guard "$worktree" "$clone"
  if [ "$(cat "$bg_git/HEAD")" = "ref: refs/heads/$branch" ] && [ -f "$bg_git/logs/HEAD" ]; then
    [ "$(tail -n 1 "$bg_git/logs/HEAD" | cut -d ' ' -f 2)" != "$at" ] || known=yes
  fi
fi
if [ $known = no ]; then
  echo "the branch $branch of $clone is at $at, which the board didn't record and its worktree didn't make: something else moved it. To keep it, run git -C $clone update-ref $record $at there; else delete the branch" >&2
  exit 1
fi
board_git update-ref "$record" "$at"
`;

/** What the board knows of a ticket's branch on a node. */
export interface KnownBranch {
  /** The worktree with the branch checked out, when there is one. */
  worktree?: string | undefined;
  /** The worktree root: a worktree under it must be one of {@link own}. */
  root?: string;
  /** Where the ticket's own worktree may be: its path now, and its last run's. */
  own?: readonly string[];
  /** Commits its records name: the last submission, the head taken in. */
  heads: readonly string[];
}

/** What the ticket's latest implementation run says of its branch. */
export function knownBranch(
  run: Pick<Run, "worktree" | "head" | "expected_head"> | undefined,
): KnownBranch {
  const heads = [run?.head?.split("@").at(-1), run?.expected_head].filter(
    (h): h is string => h !== undefined && /^[0-9a-f]{4,64}$/.test(h),
  );
  return { worktree: run?.worktree ?? undefined, heads };
}

/**
 * Checks that the ticket's local branch is where the board last recorded it
 * or its own worktree left it, and records it; fails the step, naming the
 * branch, when something else moved it (§7.12). Nothing to do without the
 * branch.
 */
export async function checkBranchHead(
  must: Exec,
  clone: string,
  ticket: string,
  known: KnownBranch,
): Promise<void> {
  await must(
    "branch",
    guardedScript(HEAD_SCRIPT, [
      clone,
      `board/${ticket}`,
      recordedHeadRef(ticket),
      known.worktree ?? "",
      known.root ?? "",
      known.own?.[0] ?? "",
      known.own?.[1] ?? "",
      ...known.heads,
    ]),
  );
}
