/**
 * What a permission set's `read` and `write` may not open (§7.12): a
 * project's clone, its git folder or a worktree root, the board's own
 * config and data folders, `~/.ssh`, `~/.git-credentials` and the home
 * folder itself; for `write` also `~/.config`, `~/.local/bin`,
 * `~/.gitconfig` and the shell's startup files, which run later outside the
 * sandbox.
 *
 * Paths are on whichever node runs the set, so they are compared by form,
 * with `~` for the node's home: an absolute path under `/home/<user>`,
 * `/var/home/<user>`, `/Users/<user>` or `/System/Volumes/Data/Users/<user>`
 * (but not their `Shared`), `/root` or macOS's `/var/root`
 * (`/private/var/root`) is read as under `~`, since it is some node user's
 * home folder. Case is ignored, since macOS's file systems ignore it:
 * `~/.SSH` is `~/.ssh` there.
 */

/** The board's own folders under the home folder (§12, D52): config, default clones and worktrees. */
export const BOARD_CONFIG_DIR = "~/.config/herdr-board";
export const BOARD_HOME_DIR = "~/.herdr-board";

/**
 * Files in the home folder that git reads (§7.12): the node user's global
 * git config, which every git command the engine runs reads unchecked, and
 * the credential store's file, which holds tokens.
 */
export const GIT_CONFIG_FILE = "~/.gitconfig";
export const GIT_CREDENTIALS_FILE = "~/.git-credentials";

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
 * A path as lower-case segments, `~` first for one under a home folder;
 * `undefined` for a relative one. A trailing slash and repeated slashes
 * don't count, and neither does case (macOS's file systems ignore it).
 */
export function pathSegments(path: string): string[] | undefined {
  let segments: string[];
  const folded = path.toLowerCase();
  if (folded === "~" || folded.startsWith("~/")) segments = ["~", ...folded.slice(1).split("/")];
  else if (folded.startsWith("/")) segments = ["", ...folded.split("/")];
  else return undefined;
  segments = segments.filter((s, i) => i === 0 || s !== "");
  if (segments[0] === "") {
    const [, top, user] = segments;
    if (top === "root") segments = ["~", ...segments.slice(2)];
    else if (top === "var" && user === "root") segments = ["~", ...segments.slice(3)];
    else if (top === "private" && user === "var" && segments[3] === "root") {
      segments = ["~", ...segments.slice(4)];
    } else if (top === "home" && user !== undefined) segments = ["~", ...segments.slice(3)];
    else if (top === "var" && user === "home" && segments[3] !== undefined) {
      // Fedora Atomic and its kind: /home links to /var/home.
      segments = ["~", ...segments.slice(4)];
    } else if (top === "users" && user !== undefined && user !== "shared") {
      segments = ["~", ...segments.slice(3)];
    } else if (
      segments.slice(1, 5).join("/") === "system/volumes/data/users" &&
      segments[5] !== undefined &&
      segments[5] !== "shared"
    ) {
      // macOS's firmlink of /Users.
      segments = ["~", ...segments.slice(6)];
    }
  }
  return segments;
}

/** The folders that hold a home folder, lower case, without the leading `/`. */
const HOME_HOLDERS = new Set([
  "",
  "home",
  "users",
  "var",
  "var/home",
  "private",
  "private/var",
  "system",
  "system/volumes",
  "system/volumes/data",
  "system/volumes/data/users",
]);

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
    { path: GIT_CREDENTIALS_FILE, what: "git's credential store", inside: false },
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
    { path: GIT_CONFIG_FILE, what: "the node user's global git config", inside: false },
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
 * `inside`, when it lies inside one too. A path that holds a home folder
 * (`/`, `/home`, `/Users`, `/var`, `/var/home`, `/private`, `/private/var`,
 * `/System`, `/System/Volumes`, `/System/Volumes/Data` and its `Users`)
 * holds the home folder.
 *
 * Case folding here is `toLowerCase`, not Unicode's, and a file system may
 * fold or normalise more (`~/.ſsh` may be `~/.ssh` on macOS). So an entry
 * with characters outside ASCII is also checked as it reads with them
 * folded to their ASCII look-alikes, and refused when that opens a closed
 * path: such an entry can be written in ASCII.
 */
export function closedPathReason(entry: string, closed: readonly ClosedPath[]): string | undefined {
  const reason = asWritten(entry, closed);
  if (reason !== undefined || !NON_ASCII.test(entry)) return reason;
  const folded = foldLookalikes(entry);
  const loose = folded === entry ? undefined : asWritten(folded, closed);
  return loose && `${entry} may name ${folded} on a node's file system, and ${loose}`;
}

const NON_ASCII = /[^ -~\t\n\r]/;

/**
 * `path` with compatibility forms decomposed (`ſ` is `s`), accents dropped
 * and upper and lower case folded as Unicode's full mapping does (`ß` is
 * `ss`), so look-alikes of a closed name compare as it.
 */
function foldLookalikes(path: string): string {
  return path.normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase().toLowerCase();
}

function asWritten(entry: string, closed: readonly ClosedPath[]): string | undefined {
  const segments = pathSegments(entry);
  if (!segments) return undefined;
  if (segments[0] === "" && HOME_HOLDERS.has(segments.slice(1).join("/"))) {
    return `${entry} holds the home folder, which no set may open`;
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
