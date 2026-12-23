/**
 * What the engine puts on a run's node besides its worktree (§7.12): the
 * omac sandbox profile that holds the run to its granted sets, and the
 * scratch folder a review or planning run writes in. Both go when the run
 * ends.
 */
import {
  CONFIG_DEFAULTS,
  grantedPaths,
  type Harness,
  type NodePath,
  OMAC_HARNESS_NAMES,
  type OmacNodeFacts,
  type OmacProfile,
  omacProfile,
  omacProfileName,
  type ResolvedProfile,
  type Run,
} from "@herdr-board/core";
import { guardedScript } from "../dispatch/git.ts";
import type { ExecResult, NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";

/** The names of these commands in `exec` calls (their `$0`). */
export const SCRATCH = "board-scratch";
export const WRITE_PROFILE = "board-omac-profile";
export const REMOVE_FILES = "board-run-files";
/** The first argument of the script that looks for what a profile needs. */
export const PROFILE_FACTS = "omac-profile-facts";

const PROFILES_DIR = `"\${XDG_CONFIG_HOME:-$HOME/.config}/omac/sandbox-profiles"`;

/** `$1` the folder's name: makes it, for the node user alone, and prints its path. */
const SCRATCH_SCRIPT = `base=\${TMPDIR:-/tmp}
base=$(cd -P -- "$base" && pwd -P) || exit
mkdir -m 700 "$base/$1" && printf '%s\\n' "$base/$1"
`;

/**
 * `$1` {@link PROFILE_FACTS}, `$2` worktree, `$3` clone, `$4` `rw` or `ro`,
 * then the sets' paths. For a run that commits, first makes the files and
 * folders the profile keeps read-only or opens, since omac skips a path that
 * isn't there: a run could create a missing `config.worktree` itself. Prints
 * `key=value` lines, the paths as `path=<index> <d|f> <real path>` and omac's
 * skill registries in base64.
 */
const FACTS_SCRIPT = `board_guard "$2" "$3"
[ "$bg_git" != "$bg_common" ] || { echo "$2 is not a worktree" >&2; exit 1; }
if [ "$4" = rw ]; then
  mkdir -p "$bg_common/objects/info" "$bg_common/refs/heads/board" "$bg_common/logs/refs/heads/board" || exit 1
  [ -e "$bg_git/config.worktree" ] || : >"$bg_git/config.worktree" || exit 1
fi
printf 'home=%s\\nworktree=%s\\ngit=%s\\nadmin=%s\\n' "$(real "$HOME")" "$bg_dir" "$bg_common" "$bg_git"
for f in "\${XDG_CONFIG_HOME:-$HOME/.config}/omac/sidecar.json" "$bg_dir/.opencode/sidecar.json"; do
  if [ -e "$f" ]; then printf 'skills=%s\\n' "$(base64 <"$f" | tr -d '\\n')"; fi
done
shift 4
i=0
for p in "$@"; do
  case "$p" in "~") p=$HOME ;; "~/"*) p=$HOME/\${p#"~/"} ;; esac
  if [ -d "$p" ]; then
    printf 'path=%s d %s\\n' $i "$(real "$p")"
  elif [ -e "$p" ]; then
    r=$(realpath -- "$p" 2>/dev/null || readlink -f -- "$p") && printf 'path=%s f %s\\n' $i "$r"
  fi
  i=$((i + 1))
done
echo end=yes
`;

/** `$1` the profile's name, `$2` its text: written whole, for the node user alone. */
const WRITE_PROFILE_SCRIPT = `umask 077
dir=${PROFILES_DIR}
mkdir -p "$dir" || exit
t="$dir/.$1.json.tmp"
printf '%s\\n' "$2" >"$t" && mv -f "$t" "$dir/$1.json"
`;

/** `$1` the profile's name or empty, `$2` the scratch folder or empty, `$3` the name it must have. */
const REMOVE_SCRIPT = `dir=${PROFILES_DIR}
if [ -n "$1" ]; then rm -f "$dir/$1.json" "$dir/$1.pages.json" "$dir/.$1.json.tmp" || exit; fi
case "$2" in
  "") ;;
  /*/"$3")
    if [ -d "$2" ] && [ ! -L "$2" ]; then
      chmod -R u+rwX "$2" 2>/dev/null
      rm -rf "$2"
    fi ;;
  *) echo "$2 isn't the run's scratch folder" >&2; exit 1 ;;
esac
`;

async function must(what: string, node: string, result: Promise<ExecResult>): Promise<string> {
  const { code, timedOut, stdout, stderr } = await result;
  if (code === 0 && !timedOut) return stdout;
  const why = timedOut ? "it timed out" : stderr.trim() || stdout.trim() || `exit code ${code}`;
  throw new Error(`couldn't ${what} on ${node}: ${why.slice(0, 2000)}`);
}

/** Makes the scratch folder of a review or planning run on its node; returns its path. */
export async function makeScratch(
  runtime: NodeRuntime,
  run: Pick<Run, "id" | "node">,
): Promise<string> {
  const made = runtime.exec(run.node, [
    "sh",
    "-c",
    SCRATCH_SCRIPT,
    SCRATCH,
    omacProfileName(run.id),
  ]);
  const path = (await must("make the run's scratch folder", run.node, made)).trim();
  if (!path.startsWith("/")) {
    throw new Error(`couldn't make the run's scratch folder on ${run.node}: it said ${path}`);
  }
  return path;
}

/** The names of the skills in an omac registry (`sidecar.json`); throws when it can't be read. */
function registeredSkills(encoded: string): string[] {
  const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as {
    registered?: unknown;
  } | null;
  const entries = parsed?.registered ?? [];
  if (!Array.isArray(entries)) throw new Error("registered isn't a list");
  return entries.map((entry: { name?: unknown }) => {
    if (typeof entry?.name !== "string") throw new Error("a skill has no name");
    return entry.name;
  });
}

/** Reads what {@link FACTS_SCRIPT} printed; throws when anything of it is missing. */
export function parseProfileFacts(
  output: string,
  entries: readonly string[],
): Omit<OmacNodeFacts, "scratch"> {
  const values = new Map<string, string>();
  const paths = new Map<string, NodePath>();
  const skills: string[] = [];
  for (const line of output.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const [key, value] = [line.slice(0, at), line.slice(at + 1)];
    if (key === "skills") {
      try {
        skills.push(...registeredSkills(value));
      } catch (error) {
        throw new Error(`omac's list of registered skills can't be read: ${String(error)}`);
      }
    } else if (key === "path") {
      const found = /^(\d+) ([df]) (\/.*)$/.exec(value);
      const entry = entries[Number(found?.[1])];
      if (found && entry !== undefined) {
        paths.set(entry, { real: found[3] as string, directory: found[2] === "d" });
      }
    } else {
      values.set(key, value);
    }
  }
  const of = (key: string) => {
    const value = values.get(key);
    if (value === undefined || !value.startsWith("/")) throw new Error(`no ${key} was found`);
    return value;
  };
  // Without its last line the output was cut short, by a line break in a path, say.
  if (values.get("end") !== "yes") throw new Error("the check didn't finish");
  return {
    home: of("home"),
    worktree: of("worktree"),
    git: of("git"),
    admin: of("admin"),
    paths,
    skills,
  };
}

/** Why a run's sets can't be applied: its start fails with it (§7.12). */
export class SetsNotApplied extends Error {
  override readonly name = "SetsNotApplied";
}

/**
 * Writes the omac profile that holds `run` to its granted sets on its node,
 * named after the run; throws {@link SetsNotApplied}, naming each problem,
 * when omac can't hold it to exactly those.
 */
export async function writeOmacProfile(
  runtime: NodeRuntime,
  store: Store,
  run: Run,
  profile: Pick<ResolvedProfile, "argv" | "model">,
  checkout: { worktree: string; clone: string },
): Promise<void> {
  const sets = run.permissions?.sets ?? [];
  const { node } = run;
  const entries = grantedPaths(sets, store.global);
  const facts = parseProfileFacts(
    await must(
      "look up what the run's sandbox needs",
      node,
      runtime.exec(
        node,
        guardedScript(FACTS_SCRIPT, [
          PROFILE_FACTS,
          checkout.worktree,
          checkout.clone,
          run.kind === "implement" ? "rw" : "ro",
          ...entries,
        ]),
        { timeoutSeconds: 30 },
      ),
    ),
    entries,
  );
  const harness = profile.argv[0] as Harness;
  const result = omacProfile({
    run: run.id,
    sets,
    global: store.global,
    defaults: CONFIG_DEFAULTS,
    clones: store
      .projects()
      .flatMap((p) =>
        Object.values(p.nodes ?? {}).map((n) => ({ project: p.slug, clone: n.clone })),
      ),
    harness,
    omacHarness: OMAC_HARNESS_NAMES[harness],
    model: profile.model,
    node: { ...facts, scratch: run.scratch },
  });
  if (!result.ok) {
    throw new SetsNotApplied(
      `omac can't hold the run to its permission sets (${sets.join(", ")}) on ${node}, so it wasn't started: ${result.problems.join("; ")} (§7.12)`,
    );
  }
  const name = omacProfileName(run.id);
  const text = JSON.stringify(result.profile satisfies OmacProfile, null, 2);
  await must(
    "write the run's omac sandbox profile",
    node,
    runtime.exec(node, ["sh", "-c", WRITE_PROFILE_SCRIPT, WRITE_PROFILE, name, text]),
  );
}

/** Removes an ended run's sandbox profile and scratch folder from its node. */
export async function removeRunFiles(runtime: NodeRuntime, run: Run): Promise<void> {
  await must(
    "remove the run's sandbox profile and scratch folder",
    run.node,
    runtime.exec(run.node, [
      "sh",
      "-c",
      REMOVE_SCRIPT,
      REMOVE_FILES,
      run.sandbox_profile ?? "",
      run.scratch ?? "",
      omacProfileName(run.id),
    ]),
  );
}
