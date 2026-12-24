/**
 * A run's granted sets as an omac sandbox profile (§7.12). Pure: what the
 * engine found on the node goes in, the profile or the reasons why the run
 * can't start come out. A set omac can't hold a run to exactly is a reason:
 * the run stops rather than get more, or be held less, than it was granted.
 *
 * omac's rules, as checked with omac 0.16 (Q8):
 *
 * - a folder under `filesystem.allow` is writable whole; a path under
 *   `filesystem.read` inside it stays read-only on Linux, not on macOS;
 * - a named profile replaces omac's `default` one, whose reads (the person's
 *   git config, the toolchains in the home folder, the skills) it must list
 *   itself; omac adds only the system's folders and the harness's own;
 * - a path that isn't there is skipped without a word, a link is followed,
 *   and `$NAME` is expanded;
 * - `network.allow_domain` takes hosts without a port and opens every port
 *   of them; `*.example.com` opens `example.com` too; an empty list opens
 *   every host.
 */
import type { GlobalConfig } from "../model/config.ts";
import type { Harness } from "../model/harness.ts";
import {
  type ClosedPath,
  closedClone,
  closedPathReason,
  closedPaths,
  closedToWrite,
} from "../model/permission-paths.ts";
import {
  DEFAULT_PERMISSION_SET,
  type PermissionSet,
  READONLY_PERMISSION_SET,
} from "../model/permissions.ts";

/** The omac profile's fields the engine writes; omac refuses any it doesn't know. */
export interface OmacProfile {
  meta: { name: string };
  workdir: { access: "none" };
  filesystem: { read: string[]; allow: string[] };
  network: {
    mode: "filtered";
    enforcement: "kernel";
    allow_domain: string[];
    network_prompt: { enabled: false; on_unavailable: "deny" };
  };
  environment: { allow_vars: string[] };
}

/** The name of a run's omac profile (§7.9). */
export function omacProfileName(run: string): string {
  return `board-${run}`;
}

/** The skill every omac run gets. */
export const BOARD_BRIDGE_SKILL = "board-bridge";

/** What a run may read from its environment besides what omac always passes. */
const ALLOWED_VARS = [
  "GIT_CONFIG_*",
  "GIT_AUTHOR_*",
  "GIT_COMMITTER_*",
  "BOARD_RUN",
  "BOARD_TICKET",
];

/**
 * The toolchains in the node user's home folder that omac's own `default`
 * profile makes readable, so a run can use what is installed there: programs
 * and packages, no settings or credentials.
 */
const TOOLCHAIN_FOLDERS = [
  "~/.nvm",
  "~/.bun/bin",
  "~/.cargo/bin",
  "~/.rustup",
  "~/go/bin",
  "~/.local/share/pnpm",
  "~/Library/pnpm",
  "~/.local/share/uv/python",
];

/** The hosts of the model providers an OpenCode model names (`provider/model`). */
const OPENCODE_PROVIDER_HOSTS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["api.anthropic.com"],
  deepseek: ["api.deepseek.com"],
  google: ["generativelanguage.googleapis.com"],
  groq: ["api.groq.com"],
  mistral: ["api.mistral.ai"],
  openai: ["api.openai.com"],
  opencode: ["opencode.ai"],
  openrouter: ["openrouter.ai"],
  xai: ["api.x.ai"],
};

/** Claude Code's API and the host that renews its sign-in. */
const CLAUDE_HOSTS = ["api.anthropic.com", "platform.claude.com"];

/** The hosts the harness reaches its model at; `undefined` when the engine doesn't know them. */
export function providerHosts(
  harness: Harness,
  model: string | undefined,
): readonly string[] | undefined {
  if (harness === "claude") return CLAUDE_HOSTS;
  const provider = model?.split("/")[0] ?? "";
  return Object.hasOwn(OPENCODE_PROVIDER_HOSTS, provider)
    ? OPENCODE_PROVIDER_HOSTS[provider]
    : undefined;
}

/**
 * What of a set omac can't apply, whatever the node: keys omac has no exact
 * rule for. A run granted such a set doesn't start.
 */
export function unappliedKeys(name: string, set: PermissionSet): string[] {
  const problems: string[] = [];
  const ports = (set.network ?? []).filter((host) => host.includes(":"));
  if (ports.length > 0) {
    problems.push(
      `${name}: network ${ports.join(", ")}: omac allows a host on every port or not at all, so name the host without a port if every port may be reached`,
    );
  }
  for (const host of set.network ?? []) {
    if (!host.startsWith("*.") || host.includes(":")) continue;
    const parent = host.slice(2);
    if ((set.network ?? []).some((h) => h.toLowerCase() === parent.toLowerCase())) continue;
    problems.push(
      `${name}: network ${host}: omac opens ${parent} with it, so list ${parent} too if it may be reached`,
    );
  }
  if ((set.secrets?.length ?? 0) > 0) {
    problems.push(
      `${name}: secrets ${set.secrets?.join(", ")}: omac gives a secret only to the skill that declares it, never to the run; grant that skill instead`,
    );
  }
  if (set.git_push === true) {
    problems.push(
      `${name}: git_push: omac can open the SSH port only to every host, not to the project's remote alone; the board pushes the branch itself (§8.5)`,
    );
  }
  const expanded = [...(set.read ?? []), ...(set.write ?? [])].filter((p) => p.includes("$"));
  if (expanded.length > 0) {
    problems.push(`${name}: ${expanded.join(", ")}: omac would expand the $ in the path`);
  }
  return problems;
}

/** A path as the engine found it on the node, links followed. */
export interface NodePath {
  real: string;
  directory: boolean;
}

/** What the engine found on the run's node. */
export interface OmacNodeFacts {
  /** The node user's home folder, links followed. */
  home: string;
  /** Absolute, links followed: the worktree, the clone's git folder and the worktree's own in it. */
  worktree: string;
  git: string;
  admin: string;
  /** The run's scratch folder, for a review or planning run. */
  scratch?: string | undefined;
  /** The folder with the git config the engine wrote for the run (`GIT_CONFIG_GLOBAL`). */
  gitConfig: string;
  /** Each of {@link pathsToFind}; left out when it isn't there. */
  paths: ReadonlyMap<string, NodePath>;
  /** The names of the skills registered with omac there, for any harness. */
  skills: readonly string[];
  /** The folders of the granted ones of those skills, which the run reads and runs. */
  skillFolders: readonly string[];
}

export interface OmacProfileRequest {
  /** The run's id. */
  run: string;
  /** The run's granted sets, `default` or `readonly` first. */
  sets: readonly string[];
  global: Pick<GlobalConfig, "permissions" | "worktree_root" | "data_dir"> | undefined;
  /** The defaults of the closed folders the config can move. */
  defaults: { data_dir: string; worktree_root: string };
  /** The projects' own clones on the node (`[nodes.<name>] clone`), which no entry may lead to. */
  clones?: readonly { project: string; clone: string }[];
  harness: Harness;
  /** omac's own name of the harness (`claude-code`). */
  omacHarness: string;
  model?: string | undefined;
  node: OmacNodeFacts;
}

export type OmacProfileResult =
  | { ok: true; profile: OmacProfile }
  | { ok: false; problems: string[] };

/** The settings that say which folders are closed. */
type ClosedSettings = Pick<OmacProfileRequest, "global" | "defaults" | "clones">;

/**
 * The paths the engine looks up on the node, links followed: the `read` and
 * `write` entries of the granted sets, the closed folders those are held
 * against, and the toolchains.
 */
export function pathsToFind(sets: readonly string[], settings: ClosedSettings): string[] {
  const entries = grantedSets(sets, settings.global).flatMap(([, set]) => [
    ...(set?.read ?? []),
    ...(set?.write ?? []),
  ]);
  return [
    ...new Set([
      ...entries,
      ...closedAsWritten(settings, "write").map((c) => c.path),
      ...TOOLCHAIN_FOLDERS,
    ]),
  ];
}

/** The skills a run with these sets gets: `board-bridge` and those its sets name. */
export function grantedSkills(
  sets: readonly string[],
  global: Pick<GlobalConfig, "permissions"> | undefined,
): string[] {
  const named = grantedSets(sets, global).flatMap(([, set]) => set?.skills ?? []);
  return [...new Set([BOARD_BRIDGE_SKILL, ...named])];
}

/** The granted sets as configured; `readonly` is always the built-in one, `default` may be. */
function grantedSets(
  names: readonly string[],
  global: Pick<GlobalConfig, "permissions"> | undefined,
): [string, PermissionSet | undefined][] {
  const sets = global?.permissions ?? {};
  return names.map((name) => [
    name,
    name === READONLY_PERMISSION_SET
      ? {}
      : Object.hasOwn(sets, name)
        ? sets[name]
        : name === DEFAULT_PERMISSION_SET
          ? {}
          : undefined,
  ]);
}

/** The closed folders as the config and the spec name them. */
function closedAsWritten(settings: ClosedSettings, kind: "read" | "write"): ClosedPath[] {
  const { global, defaults, clones = [] } = settings;
  return [
    ...closedPaths({ ...global, defaults }),
    ...clones.flatMap((c) => closedClone(c.clone, c.project, kind)),
    ...(kind === "write" ? closedToWrite() : []),
  ];
}

/**
 * The closed folders on the node itself, for an entry whose links were
 * followed: each by its name and, when that is or lies behind a link, by
 * where it leads.
 */
function closedOnNode(request: OmacProfileRequest, kind: "read" | "write"): ClosedPath[] {
  const { node } = request;
  // A home folder outside the usual places isn't read as `~` by its form.
  const inHome = (path: string) => (path.startsWith("~/") ? `${node.home}/${path.slice(2)}` : path);
  return [
    ...closedAsWritten(request, kind).flatMap((c) => {
      const named = c.path === "~" ? node.home : inHome(c.path);
      const real = node.paths.get(c.path)?.real ?? named;
      return [...new Set([named, real])].map((path) => ({ ...c, path }));
    }),
    { path: node.git, what: "the clone's git folder", inside: true },
    { path: node.worktree, what: "the run's worktree", inside: kind === "write" },
  ];
}

/**
 * The omac profile of a run (§7.12): the union of its granted sets on top of
 * what its kind of run gets. omac's own access to the working folder is
 * `none`, since it would open the clone's whole git folder with it; the
 * profile names each path instead.
 */
export function omacProfile(request: OmacProfileRequest): OmacProfileResult {
  const { node } = request;
  const problems: string[] = [];
  const readonly = request.sets.includes(READONLY_PERMISSION_SET);
  if (request.sets.length === 0) problems.push("the run has no permission set");
  if (readonly && request.sets.length > 1) {
    problems.push("a read-only run gets no other set");
  }
  const own = [
    node.worktree,
    node.git,
    node.admin,
    node.gitConfig,
    ...node.skillFolders,
    ...(node.scratch ? [node.scratch] : []),
  ];
  for (const path of own) {
    if (!path.startsWith("/") || /[$\n]/.test(path)) {
      problems.push(`omac can't be given the path ${path}: it would expand the $ in it`);
    }
  }

  const read = [node.git, node.gitConfig, ...node.skillFolders];
  for (const folder of TOOLCHAIN_FOLDERS) {
    const found = node.paths.get(folder);
    // One that leads somewhere closed, or that omac would misread, is left out.
    if (found?.directory !== true || /[$\n]/.test(found.real)) continue;
    if (closedPathReason(found.real, closedOnNode(request, "read")) === undefined) {
      read.push(found.real);
    }
  }
  const allow: string[] = [];
  if (readonly) {
    read.push(node.worktree);
  } else {
    allow.push(
      node.worktree,
      `${node.git}/objects`,
      `${node.git}/refs/heads/board`,
      `${node.git}/logs/refs/heads/board`,
      node.admin,
    );
    read.push(
      `${node.worktree}/.git`,
      `${node.admin}/commondir`,
      `${node.admin}/gitdir`,
      `${node.admin}/config.worktree`,
      `${node.git}/objects/info`,
    );
  }
  if (node.scratch !== undefined) allow.push(node.scratch);

  const hosts = new Set<string>();
  const provider = providerHosts(request.harness, request.model);
  for (const host of provider ?? []) hosts.add(host);
  const skills = new Set(grantedSkills(request.sets, request.global));
  for (const [name, set] of grantedSets(request.sets, request.global)) {
    if (set === undefined) {
      problems.push(`${name}: the config no longer defines this set`);
      continue;
    }
    problems.push(...unappliedKeys(name, set));
    for (const kind of ["read", "write"] as const) {
      for (const entry of set[kind] ?? []) {
        const found = node.paths.get(entry);
        if (found === undefined) {
          problems.push(`${name}: ${kind} ${entry} isn't there: create it on the node`);
          continue;
        }
        if (kind === "write" && !found.directory) {
          problems.push(`${name}: write ${entry} isn't a folder`);
          continue;
        }
        const reason = /[$\n]/.test(found.real)
          ? "omac would expand the $ in the path"
          : closedPathReason(found.real, closedOnNode(request, kind));
        if (reason !== undefined) {
          problems.push(
            `${name}: ${kind} ${entry}${found.real === entry ? "" : ` leads to ${found.real}`}: ${reason}`,
          );
          continue;
        }
        (kind === "read" ? read : allow).push(found.real);
      }
    }
    for (const host of set.network ?? []) if (!host.includes(":")) hosts.add(host.toLowerCase());
  }
  if (provider === undefined && (hosts.size === 0 || readonly)) {
    problems.push(
      `the engine doesn't know the hosts of the model ${request.model ?? "(none set)"} of ${request.omacHarness}: use a model of ${Object.keys(OPENCODE_PROVIDER_HOSTS).join(", ")}${readonly ? "" : ", or list the provider's host in [permissions.default] network"}`,
    );
  }

  // omac starts every skill registered for the harness, whichever set names
  // it; its registry doesn't say for sure which harness that is, so each counts.
  for (const skill of skills) {
    if (!node.skills.includes(skill)) {
      problems.push(`the skill ${skill} isn't registered with omac on the node`);
    }
  }
  const extra = [...new Set(node.skills)].filter((name) => !skills.has(name));
  if (extra.length > 0) {
    problems.push(
      `omac would also give the run the skill${extra.length === 1 ? "" : "s"} ${extra.join(", ")}, registered on the node but not granted: omac can't leave a registered skill out of one start, so remove ${extra.length === 1 ? "it" : "them"} there or grant a set with ${extra.length === 1 ? "it" : "them"}`,
    );
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    profile: {
      meta: { name: omacProfileName(request.run) },
      workdir: { access: "none" },
      filesystem: { read: [...new Set(read)], allow: [...new Set(allow)] },
      network: {
        mode: "filtered",
        enforcement: "kernel",
        // Never empty: omac reads an empty list as every host.
        allow_domain: [...hosts],
        network_prompt: { enabled: false, on_unavailable: "deny" },
      },
      environment: { allow_vars: ALLOWED_VARS },
    },
  };
}
