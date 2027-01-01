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
  type LookedUp,
  type NodePath,
  OMAC_HARNESS_NAMES,
  OMAC_HOME_ENV,
  type OmacNodeFacts,
  type OmacProfile,
  omacProfile,
  omacProfileName,
  pathsToFind,
  type ResolvedProfile,
  type Run,
  type SkillFolder,
} from "@herdr-board/core";
import { guardedScript } from "../dispatch/git.ts";
import type { ExecResult, NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";

/**
 * What omac reads in a worktree's `.opencode/` besides its skills: its
 * launcher's settings (where the run's tool cache is) and the skills'.
 */
const WORKTREE_SETTINGS = ["oh-my-agentic-coder.yaml", "skill-config.yaml"];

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

/**
 * `walk <path> <index>` follows the links one by one, as the system does, and
 * sets `at` to where they lead. It prints `link=<index> <path>` for each,
 * unless the index is empty.
 */
const WALK_SCRIPT = `nl='
'
walk() {
  at="" rest=$1 n=0
  while [ -n "$rest" ]; do
    c=\${rest%%/*}
    case "$rest" in */*) rest=\${rest#*/} ;; *) rest="" ;; esac
    case "$c" in "" | .) continue ;; ..) at=\${at%/*}; continue ;; *"$nl"*) return 1 ;; esac
    if [ ! -L "$at/$c" ]; then at=$at/$c; continue; fi
    n=$((n + 1))
    [ -z "$2" ] || printf 'link=%s %s\\n' "$2" "$at/$c"
    [ $n -le 40 ] && to=$(readlink "$at/$c") && [ -n "$to" ] || return 1
    case "$to" in /*) at="" ;; esac
    rest=$to\${rest:+/$rest}
  done
  [ -n "$at" ] || at=/
}
`;

/**
 * Prints of each argument, by its index, `path=<index> <d|f> <real path>`
 * when it is there, `place=<index> <path>`, the path with its parent's links
 * followed, and `link=<index> <path>` for each link on the way, the last two
 * also when nothing is there; then `end=yes`. A path with a line break in
 * it, which could pass for a line of its own, counts as not there. One that
 * starts with one of the variables omac goes by is skipped when it isn't
 * set. `odd=<index>` is one that isn't absolute, or has a `.`, `..` or line
 * break in it. Runs after {@link WALK_SCRIPT}.
 */
const FIND_SCRIPT = `i=-1
for p in "$@"; do
  i=$((i + 1))
  case "$p" in
    '$CLAUDE_CONFIG_DIR') p=\${CLAUDE_CONFIG_DIR:-}; [ -n "$p" ] || continue ;;
    '$XDG_DATA_HOME/'*) [ -n "\${XDG_DATA_HOME:-}" ] || continue; p=$XDG_DATA_HOME/\${p#*/} ;;
    '$XDG_CONFIG_HOME/'*) [ -n "\${XDG_CONFIG_HOME:-}" ] || continue; p=$XDG_CONFIG_HOME/\${p#*/} ;;
    '$XDG_CACHE_HOME/'*) [ -n "\${XDG_CACHE_HOME:-}" ] || continue; p=$XDG_CACHE_HOME/\${p#*/} ;;
  esac
  case "$p" in "~") p=$HOME ;; "~/"*) p=$HOME/\${p#"~/"} ;; esac
  case "$p/" in / | *"$nl"* | */./* | */../* | [!/]*) [ "$p" = / ] || echo "odd=$i" ;; esac
  case "$p" in
    /*)
      if walk "$p" $i && [ -e "$at" ]; then
        if [ -d "$at" ]; then d=d; else d=f; fi
        printf 'path=%s %s %s\\n' $i $d "$at"
      fi
      case "$p" in
        *"$nl"*) ;;
        *) if walk "$(dirname "$p")" ""; then printf 'place=%s %s/%s\\n' $i "\${at%/}" "$(basename "$p")"; fi ;;
      esac ;;
  esac
done
echo end=yes
`;

/** What omac opens beside a program's `bin` (its `prefixSupportDirNames`). */
const SUPPORT_FOLDERS = ["lib", "lib64", "libexec", "conf"];

/**
 * Adds to the paths to find the program `$harness`, what omac opens by
 * following it and the folders of the `PATH`, and prints which they are:
 * `program=<index>`, `script=<index>` when it starts with `#!`,
 * `interpreter=<index>` for the program that line names, `opened=<index>` and
 * `searched=<index>`. omac-herdr's wrapper puts three folders before the
 * `PATH`, and without it they come last: both are looked at.
 *
 * The opened folders are those omac's `resolveCommandBinaryDirs` gives: of the
 * program, of each link it leads through and of the file itself, and beside
 * each `bin`, `sbin` or `libexec` its {@link SUPPORT_FOLDERS}; the same of the
 * interpreter. Like omac, it takes `..` out of a link's target by its form,
 * and nothing beside a `bin` in the home folder or one above it. Runs after
 * {@link WALK_SCRIPT}.
 */
const SEARCH_SCRIPT = `tidy() {
  rest=$1 cur=""
  while [ -n "$rest" ]; do
    c=\${rest%%/*}
    case "$rest" in */*) rest=\${rest#*/} ;; *) rest="" ;; esac
    case "$c" in "" | .) ;; ..) cur=\${cur%/*} ;; *) cur=$cur/$c ;; esac
  done
}
search() {
  found="" rest=$2:
  case "$1" in
    /*) [ ! -e "$1" ] || found=$1; return 0 ;;
    */*) found=$1; return 0 ;;
  esac
  while [ -n "$rest" ]; do
    d=\${rest%%:*} rest=\${rest#*:}
    case "$d" in /*) ;; *) continue ;; esac
    if [ -f "$d/$1" ] && [ -x "$d/$1" ]; then found=$d/$1; return 0; fi
  done
}
named_by() {
  set -f
  set -- \${1#??}
  set +f
  name=\${1:-}
  if [ "\${name##*/}" != env ] || [ $# -lt 2 ]; then return 0; fi
  shift
  for name in "$@"; do case "$name" in -*) ;; *) return 0 ;; esac; done
  name=""
}
more="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
followed=""
for all in "$more:$PATH" "$PATH:$more"; do
  search "$harness" "$all"
  [ -n "$found" ] || continue
  program=$found interpreter=""
  echo "program=$#"
  line=$(head -c 256 "$program" 2>/dev/null | LC_ALL=C tr '\\000\\r\\v\\f' '    ' | LC_ALL=C head -n 1)
  case "$line" in '#!'*)
    echo "script=$#"
    named_by "$line"
    if [ -n "$name" ]; then search "$name" "$all"; interpreter=$found; fi ;;
  esac
  set -- "$@" "$program"
  if [ -n "$interpreter" ]; then
    echo "interpreter=$#"
    set -- "$@" "$interpreter"
  fi
  # Both orders mostly find the same.
  [ "$program:$interpreter" != "$followed" ] || continue
  followed=$program:$interpreter
  for p in "$program" "$interpreter"; do
    [ -n "$p" ] || continue
    if walk "$p" ""; then end=$at; else end=""; fi
    tidy "$p"
    hops=0
    while [ -n "$cur" ]; do
      d=\${cur%/*}
      echo "opened=$#"
      set -- "$@" "\${d:-/}"
      case "\${d##*/}" in bin | sbin | libexec)
        prefix=\${d%/*}
        case "\${HOME%/}/" in "$prefix"/*) ;; *)
          for name in ${SUPPORT_FOLDERS.join(" ")}; do
            echo "opened=$#"
            set -- "$@" "$prefix/$name"
          done ;;
        esac ;;
      esac
      if [ -L "$cur" ] && [ $hops -lt 32 ]; then
        hops=$((hops + 1))
        to=$(readlink "$cur")
        case "$to" in /*) tidy "$to" ;; *) tidy "$d/$to" ;; esac
      elif [ "$cur" != "$end" ]; then
        cur=$end
      else
        cur=""
      fi
    done
  done
done
rest=$PATH:
while [ -n "$rest" ]; do
  d=\${rest%%:*} rest=\${rest#*:}
  echo "searched=$#"
  set -- "$@" "$d"
done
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
 * list. So the values are read with their scopes and apart by NUL, which no
 * value can hold; one with a line break (\\001 here) is left out. The ignore
 * list is copied, so `git add` skips the same files, unless its path is
 * relative, which git would look up in the worktree.
 */
const GIT_CONFIG_SCRIPT = `global() {
  board_git config --includes --show-scope -z "$@" 2>/dev/null | LC_ALL=C tr '\\000\\n' '\\n\\001' |
    LC_ALL=C awk 'NR % 2 { scope = $0; next } scope == "global" { value = $0 } END { if (!index(value, "\\001")) print value }'
}
write_git_config() {
  rm -rf "$1" && mkdir -p -m 700 "$1" && config=$(real "$1") && : >"$config/gitconfig" || return 1
  for k in ${COPIED_GIT_KEYS.join(" ")}; do
    v=$(global --get-all "$k")
    if [ -n "$v" ]; then git config --file "$config/gitconfig" "$k" "$v" || return 1; fi
  done
  x=$(global --type=path --get-all core.excludesfile)
  [ -n "$x" ] || x=\${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore
  case "$x" in /*) ;; *) x=/dev/null ;; esac
  if [ -f "$x" ]; then cat "$x"; fi >"$config/ignore" || return 1
  git config --file "$config/gitconfig" core.excludesFile "$config/ignore" &&
    git config --file "$config/gitconfig" core.attributesFile /dev/null
}
`;

/**
 * `$1` {@link PROFILE_FACTS}, `$2` worktree, `$3` clone, `$4` `rw` or `ro`,
 * `$5` the profile's name, `$6` the harness's program, then the paths to
 * find. Writes the run's git
 * config and, for a run that commits, makes the files and folders the profile
 * keeps read-only or opens, since omac skips a path that isn't there: a run
 * could create a missing `config.worktree` itself. git removes the empty
 * folder of `board/` once it has packed the branches in it, and a run
 * under way couldn't make it again, so an empty `.keep` folder, which git
 * doesn't take for a branch, stays in it and in its logs. Prints `key=value` lines,
 * the paths as {@link FIND_SCRIPT} does and omac's skill registries in
 * base64: the person's as `skills`, one in the worktree as `worktree_skills`.
 * `launcher` is the text of omac's own config, in base64, and
 * `worktree_settings` one of omac's own settings files in the worktree
 * that isn't blank.
 */
const FACTS_SCRIPT = `${GIT_CONFIG_SCRIPT}board_guard "$2" "$3"
[ ! -L "$2" ] || refuse "the worktree $2 is a link, which the board didn't make: remove it"
[ "$bg_git" != "$bg_common" ] || { echo "$2 is not a worktree" >&2; exit 1; }
if [ "$4" = rw ]; then
  mkdir -p "$bg_common/objects/info" "$bg_common/refs/heads/board/.keep" "$bg_common/logs/refs/heads/board/.keep" || exit 1
  [ -e "$bg_git/config.worktree" ] || (set -C && : >"$bg_git/config.worktree") || exit 1
fi
write_git_config "${GIT_CONFIGS_DIR}/$5" || { echo "the run's git config can't be written in ${GIT_CONFIGS_DIR}/$5" >&2; exit 1; }
printf 'home=%s\\nworktree=%s\\ngit=%s\\nadmin=%s\\ngit_config=%s\\n' "$(real "$HOME")" "$bg_dir" "$bg_common" "$bg_git" "$config"
f="\${XDG_CONFIG_HOME:-$HOME/.config}/omac/sidecar.json"
if [ -e "$f" ]; then printf 'skills=%s\\n' "$(base64 <"$f" | tr -d '\\n')"; fi
f="\${XDG_CONFIG_HOME:-$HOME/.config}/omac/config.yaml"
if [ -e "$f" ]; then
  text=$(base64 <"$f" | tr -d '\\n') && { [ -n "$text" ] || [ ! -s "$f" ]; } ||
    { echo "omac's config $f can't be read" >&2; exit 1; }
  printf 'launcher=%s\\n' "$text"
fi
f="$bg_dir/.opencode/sidecar.json"
if [ -f "$f" ]; then
  printf 'worktree_skills=%s\\n' "$(base64 <"$f" | tr -d '\\n')"
elif [ -e "$f" ] || [ -L "$f" ]; then
  echo worktree_skills=
fi
for name in ${WORKTREE_SETTINGS.join(" ")}; do
  f="$bg_dir/.opencode/$name"
  if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
  if [ -f "$f" ] && [ -r "$f" ] && ! LC_ALL=C grep -qv '^[[:space:]]*$' "$f"; then continue; fi
  echo "worktree_settings=.opencode/$name"
done
harness=$6
shift 6
${WALK_SCRIPT}${SEARCH_SCRIPT}${FIND_SCRIPT}`;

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
    // One that isn't absolute is in the worktree a run is in, which it reads anyway.
    const folder = entry.skill_dir;
    return typeof folder === "string" && folder.startsWith("/")
      ? { name: entry.name, folder }
      : { name: entry.name };
  });
}

/** Whether the worktree's own registry, which a run can write, holds anything but an empty list. */
function hasSkills(encoded: string): boolean {
  try {
    return registeredSkills(encoded).length > 0;
  } catch {
    return true;
  }
}

/** Reads what {@link FIND_SCRIPT} printed of each path, by its index; other lines are left alone. */
function readLookups(output: string): Map<number, LookedUp> {
  const all = new Map<number, LookedUp & { links: string[] }>();
  const of = (index: string | undefined) => {
    const at = all.get(Number(index)) ?? { links: [] };
    all.set(Number(index), at);
    return at;
  };
  for (const line of output.split("\n")) {
    const [, index, kind, real] = /^path=(\d+) ([df]) (\/.*)$/.exec(line) ?? [];
    if (real !== undefined) of(index).found = { real, directory: kind === "d" };
    const [, what, where, path] = /^(place|link)=(\d+) (\/.*)$/.exec(line) ?? [];
    if (what === "place") of(where).place = path;
    else if (path !== undefined) of(where).links.push(path);
    const [, mark, marked] = /^(odd|script)=(\d+)$/.exec(line) ?? [];
    if (mark !== undefined) of(marked)[mark as "odd" | "script"] = true;
  }
  for (const { found, place, links } of all.values()) {
    if (found === undefined) continue;
    if (place !== undefined) found.place = place;
    if (links.length > 0) found.links = links;
  }
  return all;
}

/** Those of `entries` that are there, by their name. */
function pathsThere(
  lookups: ReadonlyMap<number, LookedUp>,
  entries: readonly string[],
): Map<string, NodePath> {
  return new Map(
    entries.flatMap((entry, i) => {
      const found = lookups.get(i)?.found;
      return found === undefined ? [] : [[entry, found] as const];
    }),
  );
}

/** Throws when the output of {@link FIND_SCRIPT} was cut short: a link could be missing. */
function requireEnd(output: string): void {
  if (!output.split("\n").includes("end=yes")) throw new Error("the check didn't finish");
}

/** What the engine found on the node, with every registered skill. */
type ProfileFacts = Omit<OmacNodeFacts, "scratch" | "skills" | "skillFolders"> & {
  skills: RegisteredSkill[];
};

/** Reads what {@link FACTS_SCRIPT} printed; throws when anything of it is missing. */
export function parseProfileFacts(output: string, entries: readonly string[]): ProfileFacts {
  const values = new Map<string, string>();
  const skills: RegisteredSkill[] = [];
  const worktreeSettings: string[] = [];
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
    } else if (key === "worktree_settings") {
      worktreeSettings.push(value);
    } else {
      values.set(key, value);
    }
  }
  const of = (key: string) => {
    const value = values.get(key);
    if (value === undefined || !value.startsWith("/")) throw new Error(`no ${key} was found`);
    return value;
  };
  requireEnd(output);
  const own = values.get("worktree_skills");
  const lookups = readLookups(output);
  const listed = (key: string) =>
    [...output.matchAll(new RegExp(`^${key}=(\\d+)$`, "gm"))].map(
      (m): LookedUp => lookups.get(Number(m[1])) ?? { links: [] },
    );
  return {
    home: of("home"),
    worktree: of("worktree"),
    git: of("git"),
    admin: of("admin"),
    gitConfig: of("git_config"),
    paths: pathsThere(lookups, entries),
    skills,
    worktreeSkills: own !== undefined && hasSkills(own),
    worktreeSettings,
    launcher: Buffer.from(values.get("launcher") ?? "", "base64").toString("utf8"),
    harness: {
      folders: new Map(
        entries.flatMap((entry, i) => {
          const at = lookups.get(i);
          return at === undefined ? [] : [[entry, at] as const];
        }),
      ),
      programs: listed("program"),
      interpreters: listed("interpreter"),
      opened: listed("opened"),
      searched: listed("searched"),
    },
  };
}

/**
 * Where the folders of `skills` are, links followed: a folder in the
 * harness's skills is often a link to one outside it (`~/.agents/skills`),
 * which the run could then not read.
 */
async function skillFolders(
  runtime: NodeRuntime,
  node: string,
  skills: readonly RegisteredSkill[],
): Promise<SkillFolder[]> {
  const folders = [...new Set(skills.flatMap((s) => (s.folder === undefined ? [] : [s.folder])))];
  if (folders.length === 0) return [];
  const output = await must(
    "look up the folders of the run's skills",
    node,
    runtime.exec(
      node,
      guardedScript(`shift\n${WALK_SCRIPT}${FIND_SCRIPT}`, [FIND_PATHS, ...folders]),
      {
        timeoutSeconds: 30,
      },
    ),
  );
  requireEnd(output);
  const paths = pathsThere(readLookups(output), folders);
  return skills.flatMap(({ name: skill, folder: path }) =>
    path === undefined ? [] : [{ skill, path, found: paths.get(path) }],
  );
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
  /** What the run's account sets in its environment (§7.11). */
  accountEnv: Readonly<Record<string, string>> = {},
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
  const harness = profile.argv[0] as Harness;
  const homeEnv = OMAC_HOME_ENV[harness];
  const configHome = homeEnv === null ? undefined : accountEnv[homeEnv] || undefined;
  const entries = pathsToFind(sets, settings, harness, configHome);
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
          harness,
          ...entries,
        ]),
        { timeoutSeconds: 30 },
      ),
    ),
    entries,
  );
  const granted = grantedSkills(sets, store.global);
  const result = omacProfile({
    run: run.id,
    sets,
    ...settings,
    harness,
    omacHarness: OMAC_HARNESS_NAMES[harness],
    model: profile.model,
    configHome,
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
