/**
 * What a permission set's `read` and `write` may not open (§7.12): a
 * project's clone, its git folder or a worktree root, the board's own
 * config and data folders, `~/.ssh` and the home folder itself; for `write`
 * also `~/.config`, `~/.local/bin` and the shell's startup files, which run
 * later outside the sandbox.
 *
 * Paths are on whichever node runs the set, so they are compared as
 * written, with `~` for the node's home: an absolute path under `/home/<user>`,
 * `/Users/<user>` or `/root` is read as under `~`, since it is some node
 * user's home folder.
 */

/** The board's own folders under the home folder (§12, D52): config, default clones and worktrees. */
export const BOARD_CONFIG_DIR = "~/.config/herdr-board";
export const BOARD_HOME_DIR = "~/.herdr-board";

/** Shell startup files: what a write there runs in the node user's next shell. */
export const SHELL_STARTUP_FILES = [
  "~/.profile",
  "~/.bashrc",
  "~/.bash_profile",
  "~/.bash_login",
  "~/.bash_logout",
  "~/.zshenv",
  "~/.zprofile",
  "~/.zshrc",
  "~/.zlogin",
  "~/.zlogout",
] as const;

/**
 * A path as segments, `~` first for one under a home folder; `undefined`
 * for a relative one. A trailing slash and repeated slashes don't count.
 */
export function pathSegments(path: string): string[] | undefined {
  let segments: string[];
  if (path === "~" || path.startsWith("~/")) segments = ["~", ...path.slice(1).split("/")];
  else if (path.startsWith("/")) segments = ["", ...path.split("/")];
  else return undefined;
  segments = segments.filter((s, i) => i === 0 || s !== "");
  if (segments[0] === "") {
    const [, top, user] = segments;
    if (top === "root") segments = ["~", ...segments.slice(2)];
    else if ((top === "home" || top === "Users") && user !== undefined) {
      segments = ["~", ...segments.slice(3)];
    }
  }
  return segments;
}

/** How `entry` relates to `protectedPath`: the same, holding it, inside it, or apart. */
export function pathRelation(
  entry: string,
  protectedPath: string,
): "same" | "holds" | "inside" | "apart" {
  const a = pathSegments(entry);
  const b = pathSegments(protectedPath);
  if (!a || !b) return "apart";
  const common = Math.min(a.length, b.length);
  for (let i = 0; i < common; i++) if (a[i] !== b[i]) return "apart";
  if (a.length === b.length) return "same";
  return a.length < b.length ? "holds" : "inside";
}

/** A protected path, and which relations of an entry to it are refused. */
export interface ClosedPath {
  path: string;
  /** What it is, for the message: "the home folder", "a project's clone". */
  what: string;
  /** Refused when the entry is it or holds it; with `inside`, also when it lies inside it. */
  inside: boolean;
}

/** The folders closed to `read` and `write` alike, given the board's settings. */
export function closedPaths(settings: {
  data_dir?: string | undefined;
  worktree_root?: string | undefined;
  /** The defaults for {@link data_dir} and {@link worktree_root}. */
  defaults: { data_dir: string; worktree_root: string };
}): ClosedPath[] {
  return [
    { path: "~", what: "the home folder", inside: false },
    { path: "~/.ssh", what: "~/.ssh", inside: true },
    { path: BOARD_CONFIG_DIR, what: "the board's config folder", inside: true },
    { path: BOARD_HOME_DIR, what: "the board's clones and worktrees", inside: true },
    {
      path: settings.data_dir ?? settings.defaults.data_dir,
      what: "the board's data folder",
      inside: true,
    },
    {
      path: settings.worktree_root ?? settings.defaults.worktree_root,
      what: "the worktree root",
      inside: true,
    },
  ];
}

/** The folders closed to `write` only. */
export function closedToWrite(): ClosedPath[] {
  return [
    { path: "~/.config", what: "~/.config", inside: true },
    { path: "~/.local/bin", what: "~/.local/bin", inside: true },
    ...SHELL_STARTUP_FILES.map((path) => ({ path, what: "a shell startup file", inside: false })),
  ];
}

/**
 * A project's clone (§7.5): no entry may be it or hold it; its git folder is
 * closed inside too, and for `write` the whole clone is (the person's
 * checkout, when `clone` names it).
 */
export function closedClone(clone: string, project: string, kind: "read" | "write"): ClosedPath[] {
  const trimmed = clone.replace(/\/+$/, "");
  return [
    { path: trimmed, what: `project ${project}'s clone`, inside: kind === "write" },
    { path: `${trimmed}/.git`, what: `project ${project}'s git folder`, inside: true },
  ];
}

/**
 * Why `entry` opens what §7.12 keeps closed, or `undefined`. An entry is
 * refused when it is a closed path or holds one, and for paths closed
 * `inside`, when it lies inside one too. A path that holds every home
 * folder (`/`, `/home`, `/Users`) holds the home folder.
 */
export function closedPathReason(entry: string, closed: readonly ClosedPath[]): string | undefined {
  const segments = pathSegments(entry);
  if (!segments) return undefined;
  if (segments[0] === "" && segments.length <= 2) {
    const top = segments[1];
    if (top === undefined || top === "home" || top === "Users") {
      return `${entry} holds the home folder, which no set may open`;
    }
  }
  for (const c of closed) {
    const relation = pathRelation(entry, c.path);
    if (relation === "same") return `${entry} is ${c.what}, which no set may open`;
    if (relation === "holds") return `${entry} holds ${c.what} (${c.path}), which no set may open`;
    if (relation === "inside" && c.inside) {
      return `${entry} is inside ${c.what} (${c.path}), which no set may open`;
    }
  }
  return undefined;
}
