/**
 * What omac opens, or runs, for a run's harness whatever its sandbox profile
 * says (§7.12). Runs can write most of it, and what they leave there decides
 * what the next run gets, so the engine looks at it before each omac start.
 * Pure: what the engine found on the node goes in, the reasons not to start
 * come out.
 *
 * As read in omac 0.17 and 0.18, and the same on macOS and Linux:
 *
 * - the harness's own folders, writable: Claude Code's config home
 *   (`CLAUDE_CONFIG_DIR`, else `~/.claude`) and `~/.local/share/claude`;
 *   OpenCode's in `~/.config`, `~/.local/state`, `~/.opencode` and in
 *   `$XDG_DATA_HOME` or `~/.local/share`;
 * - the run's tool cache in `$XDG_CACHE_HOME/omac` or `~/.cache/omac`, which
 *   omac itself refuses when it is a link;
 * - readable, the folder of the harness's program, of each link on the way
 *   to it, and the `lib`, `lib64`, `libexec` and `conf` beside each of those
 *   that is a `bin`, `sbin` or `libexec`; and the same of the interpreter its
 *   first line names. OpenCode's program is also run outside the sandbox, to
 *   ask for its version;
 * - programs omac-herdr and omac run by name, from the `PATH`;
 * - omac's own config, with the person's launch command and the sandbox
 *   profiles, which is closed to every run unless a link leads out of it.
 */
import type { Harness } from "../model/harness.ts";
import { type ClosedPath, closedPathReason, pathRelation } from "../model/permission-paths.ts";

/** A path as the engine found it on the node, links followed. */
export interface NodePath {
  real: string;
  directory: boolean;
  /** Where the path itself is, with only the links of its parent folders followed. */
  place?: string | undefined;
  /** Where each link followed on the way is; none when left out. */
  links?: readonly string[] | undefined;
}

/** What looking a path up on the node gave, also when nothing is there. */
export interface LookedUp {
  /** Left out when it isn't there, or a link leads nowhere. */
  found?: NodePath | undefined;
  place?: string | undefined;
  links: readonly string[];
  /** It isn't an absolute path, or has a `.`, `..` or line break in it. */
  odd?: true | undefined;
  /** A program that starts with `#!`. */
  script?: true | undefined;
}

/** What the engine found of what omac opens for the harness. */
export interface HarnessFacts {
  /** Each of {@link openedFolders} by its name there; one named after a variable that isn't set is left out. */
  folders: ReadonlyMap<string, LookedUp>;
  /** The harness's program, as the `PATH`s omac-herdr may run with find it. */
  programs: readonly LookedUp[];
  /** The interpreters those name in their first line. */
  interpreters: readonly LookedUp[];
  /** Every folder omac opens by following the programs and interpreters, there or not. */
  opened: readonly LookedUp[];
  /** The folders on the `PATH`. */
  searched: readonly LookedUp[];
}

/** A place a run on the node can write, now or in an earlier run. */
export interface WritablePlace {
  path: string;
  /** What it is, for the message: "Claude Code's own folder". */
  what: string;
  /**
   * Whether a run can replace the folder itself by a link, too: on macOS
   * omac lets a run remove and make again a folder it may write.
   */
  itself: boolean;
  /** Whether omac opens it for the harness, so its skills need no more. */
  harness?: true;
  /** Whether it is the person's choice to let runs write it, as a set's entry is. */
  chosen?: true;
}

const CLAUDE_HOME = "~/.claude";
const CLAUDE_HOME_ENV = "$CLAUDE_CONFIG_DIR";

/** Where omac's tool caches are: a run writes only its own in there. */
const CACHE_FOLDERS = ["~/.cache/omac", "$XDG_CACHE_HOME/omac"];

/**
 * The folders omac makes writable for each run of a harness, its settings
 * and skills included, so a run can put a link anywhere in them. One that
 * starts with a variable is there only when the node sets it.
 */
export const HARNESS_FOLDERS: Readonly<Record<Harness, readonly string[]>> = {
  claude: [CLAUDE_HOME, CLAUDE_HOME_ENV, "~/.local/share/claude"],
  opencode: [
    "~/.config/opencode",
    "~/.opencode",
    "~/.local/share/opencode",
    "~/.local/share/opentui",
    "~/.local/state/opencode",
    "$XDG_DATA_HOME/opencode",
    "$XDG_DATA_HOME/opentui",
  ],
};

/**
 * Folders under `~/.config` and `~/.local` that say what runs outside the
 * sandbox, or what omac allows: closed to a harness's folder beside what is
 * closed to sets.
 */
export const CONTROL_FOLDERS: readonly ClosedPath[] = [
  { path: "~/.config", what: "~/.config", inside: false },
  { path: "~/.config/omac", what: "omac's config", inside: true },
  { path: "~/.config/omac-herdr", what: "omac-herdr's config", inside: true },
  { path: "~/.config/herdr-app", what: "the Herdr app's config", inside: true },
  { path: "~/.local/bin", what: "~/.local/bin", inside: true },
];

/**
 * What omac goes by in its config folder: who writes it decides what runs get.
 * The folder is closed to runs, but one of these may be a link out of it.
 */
export const OMAC_CONFIG: readonly string[] = ["~/.config/omac", "$XDG_CONFIG_HOME/omac"].flatMap(
  (folder) => [
    folder,
    ...[
      "config.yaml",
      "sandbox-profiles",
      "sidecar.json",
      "approvals.json",
      "skill-config.yaml",
      "skills-v2",
    ].map((name) => `${folder}/${name}`),
  ],
);

/** The folders to look up before a start of `harness`, given the config home its account sets. */
export function openedFolders(harness: Harness, configHome: string | undefined): string[] {
  const own = HARNESS_FOLDERS[harness].filter(
    (f) => configHome === undefined || (f !== CLAUDE_HOME && f !== CLAUDE_HOME_ENV),
  );
  return [...(configHome === undefined ? [] : [configHome]), ...own, ...CACHE_FOLDERS];
}

/**
 * Why where a path leads can't be trusted: a link on the way is in a place a
 * run can write, so a run may have made it, and could so choose what the
 * next one gets. `undefined` when every link is out of the runs' reach.
 */
export function plantedLink(
  links: readonly string[] | undefined,
  writable: readonly WritablePlace[],
): string | undefined {
  for (const link of links ?? []) {
    for (const place of writable) {
      const relation = pathRelation(link, place.path);
      if (relation === "inside" || (relation === "same" && place.itself)) {
        return `${link} is a link in a place runs can write (${place.what}), so a run may have made it`;
      }
    }
  }
  return undefined;
}

export interface HarnessRequest {
  harness: Harness;
  /** The config home the run's account sets (`CLAUDE_CONFIG_DIR`). */
  configHome?: string | undefined;
  facts: HarnessFacts;
  /** The places any run can write on the node. */
  writable: readonly WritablePlace[];
  /** What is closed to a folder omac opens for the harness, on the node. */
  closed: readonly ClosedPath[];
  /** What is closed to a folder omac only makes readable. */
  closedToRead: readonly ClosedPath[];
}

/** Why the run can't start with what omac would open for its harness; empty when it can. */
export function harnessProblems(request: HarnessRequest): string[] {
  const { harness, configHome, facts } = request;
  const problems: string[] = [];
  for (const name of openedFolders(harness, configHome)) {
    const at = facts.folders.get(name);
    if (at === undefined) continue;
    // Claude Code's config home moves with the variable: omac doesn't open the default one then.
    if (name === CLAUDE_HOME && facts.folders.has(CLAUDE_HOME_ENV)) continue;
    const reason = folderProblem(at, CACHE_FOLDERS.includes(name), request);
    if (reason !== undefined) {
      problems.push(`${name}, which omac opens for every ${harness} run: ${reason}`);
    }
  }
  const followed: string[] = [];
  for (const program of facts.programs) {
    const reason = programProblem(program, request);
    if (reason !== undefined) followed.push(`the program ${harness}: ${reason}`);
  }
  for (const interpreter of facts.interpreters) {
    const reason = programProblem(interpreter, request, true);
    if (reason !== undefined) followed.push(`the interpreter of the program ${harness}: ${reason}`);
  }
  // A program that is refused already says more than the folders it leads to.
  if (followed.length === 0) {
    for (const folder of facts.opened) {
      const reason = openedProblem(folder, request);
      if (reason !== undefined) followed.push(`the program ${harness}: ${reason}`);
    }
  }
  problems.push(...followed);
  problems.push(...searchProblems(request), ...configProblems(request));
  return [...new Set(problems)];
}

/** What is wrong with a folder omac opens, and what to do. */
function folderProblem(at: LookedUp, cache: boolean, request: HarnessRequest): string | undefined {
  const { found, place, links } = at;
  if (at.odd) return "it isn't named by a plain absolute path: name the folder itself";
  const real = found?.real ?? place;
  if (real === undefined) return "it can't be followed: put a folder there";
  if (!cache && place !== undefined && links.includes(place)) {
    const to = found === undefined ? "nowhere" : found.real;
    return `${place} is a link to ${to}. omac would open what it leads to, and a run may have made it, so it is refused also when it is your own: remove the link and put the folder itself there`;
  }
  const planted = plantedLink(links, request.writable);
  if (planted !== undefined) return `${planted}: remove the link and put the folder itself there`;
  if (/[$\n]/.test(real)) return `omac would expand the $ in ${real}: use another folder`;
  const closed = closedPathReason(real, request.closed);
  if (closed !== undefined) return `${closed}: use another folder`;
  if (found?.directory === false) return `${real} isn't a folder: remove it`;
  return undefined;
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/** Whether `path` lies in the place, or is it. */
const isIn = (path: string, place: WritablePlace) =>
  ["inside", "same"].includes(pathRelation(path, place.path));

/** The folders beside which omac looks for a program's `lib`. */
const PROGRAM_FOLDERS = ["bin", "sbin", "libexec"];

/** What is wrong with the harness's program or its interpreter, and what to do. */
function programProblem(
  program: LookedUp,
  request: HarnessRequest,
  interpreter = false,
): string | undefined {
  const { found, place, links } = program;
  const elsewhere = `install ${interpreter ? "it" : request.harness} where no run can write, such as with npm install -g or Homebrew`;
  if (found === undefined) return `it can't be followed on the node's disk: ${elsewhere}`;
  const planted = plantedLink(links, request.writable);
  if (planted !== undefined) {
    return `${planted}, and omac opens the folder it leads to: remove the link, or ${elsewhere}`;
  }
  const { real } = found;
  const home = request.writable.find((w) => isIn(real, w));
  if (home !== undefined) {
    if (request.harness === "opencode") {
      return `${real} is in a place runs can write (${home.what}), and omac runs it outside the sandbox to ask for its version: ${elsewhere}`;
    }
    if (program.script) {
      return `${real} is a script in a place runs can write (${home.what}), and omac opens the folder of whatever its first line names: ${elsewhere}`;
    }
    const folder = folderOf(real);
    if (!interpreter && PROGRAM_FOLDERS.includes(folder.slice(folder.lastIndexOf("/") + 1))) {
      return `${real} is in a place runs can write (${home.what}), and omac opens the lib folder beside its own, which may be a link: ${elsewhere}`;
    }
  }
  for (const hop of [...(place === undefined ? [] : [place]), ...links, real]) {
    const closed = closedPathReason(folderOf(hop), request.closedToRead);
    if (closed !== undefined) return `omac opens the folder of ${hop}, but ${closed}: ${elsewhere}`;
  }
  return undefined;
}

/** What is wrong with a folder omac opens by following the program, and what to do. */
function openedProblem(at: LookedUp, request: HarnessRequest): string | undefined {
  const { found, place, links } = at;
  if (at.odd) return "omac opens a folder on the way to it that has a line break in its path";
  const planted = plantedLink(links, request.writable);
  if (planted !== undefined) {
    return `${planted}, and omac opens what it leads to, as a folder the program may need: remove the link and put the folder itself there`;
  }
  const closed = found?.directory ? closedPathReason(found.real, request.closedToRead) : undefined;
  return closed && `omac opens ${place ?? found?.real}, but ${closed}: use another folder`;
}

/**
 * Folders on the `PATH` a run can write: a program it puts there is run by
 * omac, omac-herdr or the engine outside the sandbox. A folder the person
 * opened with a set is theirs to share (§7.12).
 */
function searchProblems({ facts, writable }: HarnessRequest): string[] {
  const agents = writable.filter((w) => !w.chosen);
  return facts.searched.flatMap((folder) => {
    if (folder.odd) {
      return [
        "the PATH there has an entry that isn't an absolute folder, such as an empty one, so programs are looked for in the run's own worktree: remove it from the PATH herdr-core runs with",
      ];
    }
    const hops = [folder.place, ...folder.links, folder.found?.real];
    for (const hop of hops) {
      const place = hop === undefined ? undefined : agents.find((w) => isIn(hop, w));
      if (place !== undefined) {
        return [
          `the PATH there has ${hop}, which runs can write (${place.what}), so a run may have put a program there that runs outside the sandbox: remove it from the PATH herdr-core runs with`,
        ];
      }
    }
    return [];
  });
}

/** What of omac's own config leads to a place a run can write, a set's `write` folder included. */
function configProblems({ facts, writable }: HarnessRequest): string[] {
  return OMAC_CONFIG.flatMap((name) => {
    const at = facts.folders.get(name);
    if (at === undefined) return [];
    for (const hop of [...at.links, at.found?.real]) {
      const place = hop === undefined ? undefined : writable.find((w) => isIn(hop, w));
      if (place !== undefined) {
        return [
          `${name}, which says what omac allows, leads to ${hop}, which runs can write (${place.what}): keep it where no run can write`,
        ];
      }
    }
    return [];
  });
}
