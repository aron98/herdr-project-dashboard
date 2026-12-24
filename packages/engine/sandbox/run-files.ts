/**
 * What the engine puts on a run's node besides its worktree (§7.12): the
 * omac sandbox profile that holds the run to its granted sets, the git config
 * an omac run reads instead of the person's, and the scratch folder a review
 * or planning run writes in. All go when the run ends.
 */
import {
  CONFIG_DEFAULTS,
  grantedSkills,
  type Harness,
  type NodePath,
  OMAC_HARNESS_NAMES,
  type OmacNodeFacts,
  type OmacProfile,
  omacProfile,
  omacProfileName,
  pathsToFind,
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
/** The first argument of the script that follows the links of paths. */
export const FIND_PATHS = "omac-profile-paths";

/** omac 0.17 follows `XDG_CONFIG_HOME` for its profiles, older ones don't: both places get it. */
const PROFILES_DIRS = `"$HOME/.config/omac/sandbox-profiles" "\${XDG_CONFIG_HOME:-$HOME/.config}/omac/sandbox-profiles"`;

/** Where the git configs of omac runs are, a folder each: closed to every set, so no run can write it. */
const GIT_CONFIGS_DIR = `$HOME/.herdr-board/runs`;

/**
 * The longest path a scratch folder may have. On macOS omac makes a socket
 * under `$TMPDIR` (`/omac/omac-<10 digits>/bridge.sock`), whose whole path
 * may have 103 characters; the user's own temporary folder there is too long.
 */
const MAX_SCRATCH_PATH = 70;

/** `$1` the folder's name: makes it, for the node user alone, and prints its path. */
const SCRATCH_SCRIPT = `base=\${TMPDIR:-/tmp}
base=$(cd -P -- "$base" && pwd -P) || exit
at=$base/$1
[ \${#at} -le ${MAX_SCRATCH_PATH} ] || base=$(cd -P /tmp && pwd -P) || exit
mkdir -m 700 "$base/$1" && printf '%s\\n' "$base/$1"
`;

/** Prints each argument that is there as `path=<index> <d|f> <real path>`, then `end=yes`. */
const FIND_SCRIPT = `i=0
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

/**
 * What of the person's global git config a run gets: who commits, how line
 * endings are read (else files the engine checked out look changed) and
 * git-lfs's filter (else a commit would hold the files themselves).
 */
const COPIED_GIT_KEYS = [
  "user.name",
  "user.email",
  "author.name",
  "author.email",
  "committer.name",
  "committer.email",
  "core.autocrlf",
  "core.eol",
  "core.safecrlf",
  "core.quotepath",
  "filter.lfs.clean",
  "filter.lfs.smudge",
  "filter.lfs.process",
  "filter.lfs.required",
];

/**
 * Writes the run's own global git config into the folder `$1`: the person's
 * file can hold tokens (`http.<url>.extraHeader`, `url.<token>.insteadOf`)
 * and isn't readable in the sandbox, where git on macOS then fails outright.
 * Only the person's own config counts, not the clone's: a run could have
 * written the clone's, to have a file of its choosing copied as the ignore
 * list. The ignore list is copied, so `git add` skips the same files.
 */
const GIT_CONFIG_SCRIPT = `global() { board_git config --includes --show-scope "$@" 2>/dev/null | grep '^global' | tail -n 1 | cut -f 2-; }
write_git_config() {
  rm -rf "$1" && mkdir -p -m 700 "$1" && config=$(real "$1") && : >"$config/gitconfig" || return 1
  for k in ${COPIED_GIT_KEYS.join(" ")}; do
    v=$(global --get-all "$k")
    if [ -n "$v" ]; then git config --file "$config/gitconfig" "$k" "$v" || return 1; fi
  done
  x=$(global --type=path --get-all core.excludesfile)
  [ -n "$x" ] || x=\${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore
  if [ -f "$x" ]; then cat "$x"; fi >"$config/ignore" || return 1
  git config --file "$config/gitconfig" core.excludesFile "$config/ignore" &&
    git config --file "$config/gitconfig" core.attributesFile /dev/null
}
`;

/**
 * `$1` {@link PROFILE_FACTS}, `$2` worktree, `$3` clone, `$4` `rw` or `ro`,
 * `$5` the profile's name, then the paths to find. Writes the run's git
 * config and, for a run that commits, makes the files and folders the profile
 * keeps read-only or opens, since omac skips a path that isn't there: a run
 * could create a missing `config.worktree` itself. Prints `key=value` lines,
 * the paths as {@link FIND_SCRIPT} does and omac's skill registries in base64.
 */
const FACTS_SCRIPT = `${GIT_CONFIG_SCRIPT}board_guard "$2" "$3"
[ "$bg_git" != "$bg_common" ] || { echo "$2 is not a worktree" >&2; exit 1; }
if [ "$4" = rw ]; then
  mkdir -p "$bg_common/objects/info" "$bg_common/refs/heads/board" "$bg_common/logs/refs/heads/board" || exit 1
  [ -e "$bg_git/config.worktree" ] || : >"$bg_git/config.worktree" || exit 1
fi
write_git_config "${GIT_CONFIGS_DIR}/$5" || { echo "the run's git config can't be written in ${GIT_CONFIGS_DIR}/$5" >&2; exit 1; }
printf 'home=%s\\nworktree=%s\\ngit=%s\\nadmin=%s\\ngit_config=%s\\n' "$(real "$HOME")" "$bg_dir" "$bg_common" "$bg_git" "$config"
for f in "\${XDG_CONFIG_HOME:-$HOME/.config}/omac/sidecar.json" "$bg_dir/.opencode/sidecar.json"; do
  if [ -e "$f" ]; then printf 'skills=%s\\n' "$(base64 <"$f" | tr -d '\\n')"; fi
done
shift 5
${FIND_SCRIPT}`;

/** `$1` the profile's name, `$2` its text: written whole, for the node user alone. */
const WRITE_PROFILE_SCRIPT = `umask 077
for dir in ${PROFILES_DIRS}; do
  mkdir -p "$dir" || exit
  t="$dir/.$1.json.tmp"
  printf '%s\\n' "$2" >"$t" && mv -f "$t" "$dir/$1.json" || exit
done
`;

/** `$1` the profile's name or empty, `$2` the scratch folder or empty, `$3` the name it must have. */
const REMOVE_SCRIPT = `if [ -n "$1" ]; then
  for dir in ${PROFILES_DIRS}; do
    rm -f "$dir/$1.json" "$dir/$1.pages.json" "$dir/.$1.json.tmp" || exit
  done
  rm -rf "${GIT_CONFIGS_DIR}/$1" || exit
fi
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

/** A skill registered with omac; its folder when the registry has the whole path. */
interface RegisteredSkill {
  name: string;
  folder?: string;
}

/** The skills in an omac registry (`sidecar.json`); throws when it can't be read. */
function registeredSkills(encoded: string): RegisteredSkill[] {
  const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as {
    registered?: unknown;
  } | null;
  const entries = parsed?.registered ?? [];
  if (!Array.isArray(entries)) throw new Error("registered isn't a list");
  return entries.map((entry: { name?: unknown; skill_dir?: unknown }) => {
    if (typeof entry?.name !== "string") throw new Error("a skill has no name");
    // One that isn't absolute is in the worktree, which the run reads anyway.
    const folder = entry.skill_dir;
    return typeof folder === "string" && folder.startsWith("/")
      ? { name: entry.name, folder }
      : { name: entry.name };
  });
}

/** Reads a `path=` line of {@link FIND_SCRIPT} into `paths`. */
function readPath(value: string, entries: readonly string[], paths: Map<string, NodePath>): void {
  const found = /^(\d+) ([df]) (\/.*)$/.exec(value);
  const entry = entries[Number(found?.[1])];
  if (found && entry !== undefined) {
    paths.set(entry, { real: found[3] as string, directory: found[2] === "d" });
  }
}

/** What the engine found on the node, with every registered skill. */
type ProfileFacts = Omit<OmacNodeFacts, "scratch" | "skills" | "skillFolders"> & {
  skills: RegisteredSkill[];
};

/** Reads what {@link FACTS_SCRIPT} printed; throws when anything of it is missing. */
export function parseProfileFacts(output: string, entries: readonly string[]): ProfileFacts {
  const values = new Map<string, string>();
  const paths = new Map<string, NodePath>();
  const skills: RegisteredSkill[] = [];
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
      readPath(value, entries, paths);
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
    gitConfig: of("git_config"),
    paths,
    skills,
  };
}

/**
 * Where the skills' own folders are, links followed: a folder in the
 * harness's skills is often a link to one outside it (`~/.agents/skills`),
 * which the run could then not read.
 */
async function skillFolders(
  runtime: NodeRuntime,
  node: string,
  skills: readonly RegisteredSkill[],
): Promise<string[]> {
  const folders = [...new Set(skills.flatMap((s) => (s.folder === undefined ? [] : [s.folder])))];
  if (folders.length === 0) return [];
  const output = await must(
    "look up the folders of the run's skills",
    node,
    runtime.exec(node, guardedScript(`shift\n${FIND_SCRIPT}`, [FIND_PATHS, ...folders]), {
      timeoutSeconds: 30,
    }),
  );
  const paths = new Map<string, NodePath>();
  for (const line of output.split("\n")) {
    if (line.startsWith("path=")) readPath(line.slice("path=".length), folders, paths);
  }
  return [...new Set([...paths.values()].filter((p) => p.directory).map((p) => p.real))];
}

/** Why a run's sets can't be applied: its start fails with it (§7.12). */
export class SetsNotApplied extends Error {
  override readonly name = "SetsNotApplied";
}

/**
 * Writes the omac profile that holds `run` to its granted sets on its node,
 * named after the run; throws {@link SetsNotApplied}, naming each problem,
 * when omac can't hold it to exactly those. Returns the path of the git
 * config the run is given instead of the person's (`GIT_CONFIG_GLOBAL`).
 */
export async function writeOmacProfile(
  runtime: NodeRuntime,
  store: Store,
  run: Run,
  profile: Pick<ResolvedProfile, "argv" | "model">,
  checkout: { worktree: string; clone: string },
): Promise<string> {
  const sets = run.permissions?.sets ?? [];
  const { node } = run;
  const name = omacProfileName(run.id);
  const settings = {
    global: store.global,
    defaults: CONFIG_DEFAULTS,
    clones: store
      .projects()
      .flatMap((p) =>
        Object.values(p.nodes ?? {}).map((n) => ({ project: p.slug, clone: n.clone })),
      ),
  };
  const entries = pathsToFind(sets, settings);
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
          name,
          ...entries,
        ]),
        { timeoutSeconds: 30 },
      ),
    ),
    entries,
  );
  const harness = profile.argv[0] as Harness;
  const granted = grantedSkills(sets, store.global);
  const result = omacProfile({
    run: run.id,
    sets,
    ...settings,
    harness,
    omacHarness: OMAC_HARNESS_NAMES[harness],
    model: profile.model,
    node: {
      ...facts,
      scratch: run.scratch,
      skills: facts.skills.map((s) => s.name),
      skillFolders: await skillFolders(
        runtime,
        node,
        facts.skills.filter((s) => granted.includes(s.name)),
      ),
    },
  });
  if (!result.ok) {
    throw new SetsNotApplied(
      `omac can't hold the run to its permission sets (${sets.join(", ")}) on ${node}, so it wasn't started: ${result.problems.join("; ")} (§7.12)`,
    );
  }
  const text = JSON.stringify(result.profile satisfies OmacProfile, null, 2);
  await must(
    "write the run's omac sandbox profile",
    node,
    runtime.exec(node, ["sh", "-c", WRITE_PROFILE_SCRIPT, WRITE_PROFILE, name, text]),
  );
  return `${facts.gitConfig}/gitconfig`;
}

/** Removes an ended run's sandbox profile, git config and scratch folder from its node. */
export async function removeRunFiles(runtime: NodeRuntime, run: Run): Promise<void> {
  await must(
    "remove the run's sandbox profile, git config and scratch folder",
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
