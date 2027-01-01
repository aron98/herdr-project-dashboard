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
import { OMAC_HOME_ENV } from "../model/accounts.ts";
import type { GlobalConfig } from "../model/config.ts";
import type { Harness } from "../model/harness.ts";
import {
  BOARD_HOME_DIR,
  type ClosedPath,
  closedClone,
  closedPathReason,
  closedPaths,
  closedToWrite,
  pathRelation,
} from "../model/permission-paths.ts";
import {
  DEFAULT_PERMISSION_SET,
  type PermissionSet,
  READONLY_PERMISSION_SET,
} from "../model/permissions.ts";
import {
  CONTROL_FOLDERS,
  HARNESS_FOLDERS,
  type HarnessFacts,
  harnessProblems,
  type NodePath,
  OMAC_CONFIG,
  openedFolders,
  plantedLink,
  type WritablePlace,
} from "./omac-harness.ts";
import { launcherProblems } from "./omac-launcher.ts";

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

/**
 * The folders for skills that no harness owns: omac gives them to a run
 * read-only, unlike the harnesses' own, so a link there is the person's.
 */
const SKILL_BASES = ["~/.agents/skills", "~/.config/agents/skills"];

/** The temporary folders omac makes writable for every run on macOS. */
const SHARED_TEMP_FOLDERS = ["/var/folders", "/private/var/folders"];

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

/** The folder of a granted skill, as omac's registry in the node user's config names it. */
export interface SkillFolder {
  skill: string;
  path: string;
  /** Left out when it isn't there. */
  found?: NodePath | undefined;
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
  /** The names of the skills the node user registered with omac there, for any harness. */
  skills: readonly string[];
  /** The folders of the granted ones of those skills. */
  skillFolders: readonly SkillFolder[];
  /** Whether the worktree has an omac registry of its own that isn't an empty one. */
  worktreeSkills: boolean;
  /** omac's own settings files in the worktree that set anything. */
  worktreeSettings: readonly string[];
  /** The text of omac's `config.yaml`, when there is one. */
  launcher?: string | undefined;
  /** What omac opens for the harness, whatever the profile says. */
  harness: HarnessFacts;
}

export interface OmacProfileRequest {
  /** The run's id. */
  run: string;
  /** The run's granted sets, `default` or `readonly` first. */
  sets: readonly string[];
  global: Pick<GlobalConfig, "permissions" | "worktree_root" | "data_dir" | "accounts"> | undefined;
  /** The defaults of the closed folders the config can move. */
  defaults: { data_dir: string; worktree_root: string };
  /** The projects' own clones on the node (`[nodes.<name>] clone`), which no entry may lead to. */
  clones?: readonly { project: string; clone: string }[];
  harness: Harness;
  /** omac's own name of the harness (`claude-code`). */
  omacHarness: string;
  model?: string | undefined;
  /** The config home the run's account sets ({@link OMAC_HOME_ENV}). */
  configHome?: string | undefined;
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
 * against, the places a run can write, the toolchains, the granted skills'
 * folders outside the harnesses' own and the folders omac opens for the
 * run's harness.
 */
export function pathsToFind(
  sets: readonly string[],
  settings: ClosedSettings,
  harness: Harness,
  configHome?: string,
): string[] {
  const entries = grantedSets(sets, settings.global).flatMap(([, set]) => [
    ...(set?.read ?? []),
    ...(set?.write ?? []),
  ]);
  return [
    ...new Set([
      ...entries,
      ...closedAsWritten(settings, "write").map((c) => c.path),
      ...writableAsWritten(settings).map((w) => w.path),
      ...TOOLCHAIN_FOLDERS,
      ...grantedSkills(sets, settings.global).flatMap(skillPaths),
      ...CONTROL_FOLDERS.map((c) => c.path),
      ...openedFolders(harness, configHome),
      ...OMAC_CONFIG,
    ]),
  ];
}

/** Where a skill may be outside the harnesses' own folders. */
const skillPaths = (skill: string) => SKILL_BASES.map((base) => `${base}/${skill}`);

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
function closedOnNode(
  request: OmacProfileRequest,
  kind: "read" | "write",
  more: readonly ClosedPath[] = [],
): ClosedPath[] {
  const { node } = request;
  // A home folder outside the usual places isn't read as `~` by its form.
  const inHome = (path: string) => (path.startsWith("~/") ? `${node.home}/${path.slice(2)}` : path);
  return [
    ...[...closedAsWritten(request, kind), ...more].flatMap((c) => {
      const named = c.path === "~" ? node.home : inHome(c.path);
      const real = node.paths.get(c.path)?.real ?? named;
      return [...new Set([named, real])].map((path) => ({ ...c, path }));
    }),
    { path: node.git, what: "the clone's git folder", inside: true },
    { path: node.worktree, what: "the run's worktree", inside: kind === "write" },
  ];
}

/** The places runs can write, as the config and the spec name them: any run's, not this one's alone. */
function writableAsWritten(settings: ClosedSettings): WritablePlace[] {
  const { global, defaults, clones = [] } = settings;
  const homes = Object.values(global?.accounts ?? {}).flatMap((account) => {
    const name = OMAC_HOME_ENV[account.harness];
    const home = name === null ? undefined : account.env?.[name];
    return home === undefined ? [] : [home];
  });
  return [
    ...Object.entries(global?.permissions ?? {}).flatMap(([name, set]) =>
      (set.write ?? []).map((path) => ({
        path,
        what: `the set ${name}'s ${path}`,
        itself: true,
        chosen: true as const,
      })),
    ),
    ...[...Object.values(HARNESS_FOLDERS).flat(), ...homes].map((path) => ({
      path,
      what: `the agents' own ${path}`,
      itself: true,
      harness: true as const,
    })),
    ...[
      global?.worktree_root ?? defaults.worktree_root,
      BOARD_HOME_DIR,
      ...clones.map((c) => c.clone),
    ].map((path) => ({ path, what: path, itself: false })),
    // Not the runs' alone: what else is in there is the person's to judge.
    ...SHARED_TEMP_FOLDERS.map((path) => ({
      path,
      what: path,
      itself: false,
      chosen: true as const,
    })),
  ];
}

/** {@link writableAsWritten} on the node itself: by name, by place and by where each leads. */
function writableOnNode(request: OmacProfileRequest): WritablePlace[] {
  const { node } = request;
  return writableAsWritten(request).flatMap((w) => {
    const found = node.paths.get(w.path);
    // One named after a variable is known only by where it is.
    const named = w.path.startsWith("$")
      ? found?.real
      : w.path.startsWith("~/")
        ? `${node.home}/${w.path.slice(2)}`
        : w.path;
    if (named === undefined) return [];
    const paths = [named, found?.place ?? named, found?.real ?? named];
    return [...new Set(paths)].map((path) => ({ ...w, path }));
  });
}

/**
 * The folders to open for the granted skills. The harness's own folder for
 * skills usually holds links into {@link SKILL_BASES}, but a run can write
 * there: what such a link leads to is opened only when it is the skill's
 * folder in one of those bases. A skill in the harness's folder itself needs
 * nothing, since omac opens that.
 */
function skillFoldersToRead(
  request: OmacProfileRequest,
  skills: Iterable<string>,
  writable: readonly WritablePlace[],
  unsafe: (found: NodePath) => string | undefined,
): { read: string[]; problems: string[] } {
  const { node } = request;
  const read = new Set<string>();
  const problems: string[] = [];
  for (const path of [...skills].flatMap(skillPaths)) {
    const found = node.paths.get(path);
    if (found?.directory === true && unsafe(found) === undefined) read.add(found.real);
  }
  const own = writable.filter((w) => w.harness);
  for (const { skill, path, found } of node.skillFolders) {
    if (found?.directory !== true || read.has(found.real)) continue;
    if (own.some((w) => pathRelation(found.real, w.path) === "inside")) continue;
    const reason = unsafe(found);
    if (reason === undefined) read.add(found.real);
    else {
      problems.push(
        `the skill ${skill}: its folder ${path}${found.real === path ? "" : ` leads to ${found.real}`}: ${reason}; put the skill in ${SKILL_BASES[0]}/${skill}`,
      );
    }
  }
  return { read: [...read], problems };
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
    ...(node.scratch ? [node.scratch] : []),
  ];
  for (const path of own) {
    if (!path.startsWith("/") || /[$\n]/.test(path)) {
      problems.push(`omac can't be given the path ${path}: it would expand the $ in it`);
    }
  }

  const closed = {
    read: closedOnNode(request, "read"),
    write: closedOnNode(request, "write"),
  };
  const writable = writableOnNode(request);
  /** Why a path found on the node can't be opened, whoever named it. */
  const unsafe = (found: NodePath, kind: "read" | "write" = "read") =>
    /[$\n]/.test(found.real)
      ? "omac would expand the $ in the path"
      : (closedPathReason(found.real, closed[kind]) ?? plantedLink(found.links, writable));

  const skills = new Set(grantedSkills(request.sets, request.global));
  const folders = skillFoldersToRead(request, skills, writable, unsafe);
  problems.push(...folders.problems);
  const read = [node.git, node.gitConfig, ...folders.read];
  for (const folder of TOOLCHAIN_FOLDERS) {
    const found = node.paths.get(folder);
    // One that leads somewhere closed, or that omac would misread, is left out.
    if (found?.directory === true && unsafe(found) === undefined) read.push(found.real);
  }
  problems.push(
    ...harnessProblems({
      harness: request.harness,
      configHome: request.configHome,
      facts: node.harness,
      writable,
      closed: closedOnNode(request, "read", CONTROL_FOLDERS),
      closedToRead: closed.read,
    }),
    ...launcherProblems(node.launcher ?? "", request.harness).map(
      (p) => `omac's own config on the node (config.yaml): ${p}`,
    ),
  );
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
        const reason = unsafe(found, kind);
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
  if (node.worktreeSkills) {
    problems.push(
      "the worktree registers skills with omac itself (.opencode/sidecar.json), which a run or the repository can write and omac prefers to the node user's own: remove that file from the worktree, and from the repository if it is committed",
    );
  }
  if (node.worktreeSettings.length > 0) {
    problems.push(
      `the worktree has settings for omac itself (${node.worktreeSettings.join(", ")}), which a run or the repository can write: they can give the run a tool cache other runs use, or change a skill outside the sandbox. Move them to omac's config in the node user's ~/.config/omac, and remove the file from the worktree, and from the repository if it is committed`,
    );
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
