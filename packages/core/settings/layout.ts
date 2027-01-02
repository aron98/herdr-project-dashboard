/**
 * How the views lay out the settings (§3.1, §3.4, §12.5): the sections in
 * the order a person needs them, what each is for and what follows from its
 * current state, the closed **Advanced** part, a setting's name and key,
 * and the search over names, explanations and keys. The web board and the
 * mods share it, so both show the same.
 *
 * It imports nothing at run time but `edit.ts`, so the web board's bundle
 * and the mods take it without the schemas
 * (`@herdr-board/core/settings-layout`).
 */
import { isSettingsTable as isTable, valueAt } from "./edit.ts";
import type { SettingInfo, SettingsFile } from "./index.ts";

export type { SettingInfo } from "./index.ts";

export type SectionId =
  | "project"
  | "profiles"
  | "accounts"
  | "nodes"
  | "review"
  | "limits"
  | "integrate"
  | "github"
  | "sync"
  | "permissions"
  | "chat"
  | "advanced";

/** A part of the Advanced section. */
export interface SettingGroup {
  id: string;
  title: string;
  /** What it is for. */
  intro: string;
  settings: SettingInfo[];
}

/** A section of the settings and the schema's settings in it, in the schema's order. */
export interface SettingSection {
  id: SectionId;
  title: string;
  /** What it is for. */
  intro: string;
  settings: SettingInfo[];
  /** Advanced only, which is closed until opened: its settings by part. */
  groups?: SettingGroup[];
}

interface Place {
  id: string;
  title: string;
  intro: string;
  /** Settings, or tables (ending in a dot) whose settings all belong here. */
  holds: readonly string[];
}

type SectionPlace = Place & { id: Exclude<SectionId, "advanced"> };

const REVIEW: SectionPlace = {
  id: "review",
  title: "Review",
  intro: "An agent reviews every finished ticket. Here you decide when you look at it too.",
  holds: ["review."],
};

const LIMITS: SectionPlace = {
  id: "limits",
  title: "Limits and times",
  intro: "How much runs at the same time, and how soon you hear about a problem.",
  holds: ["max_agents", "max_reviewers", "max_discovered_per_run", "stop_grace", "due_warning"],
};

const AGENTS_INTRO =
  "An agent is a program that does one kind of work: the implementer writes code, the reviewer checks it, the planner breaks a request into tickets and chat answers your questions.";

const GLOBAL_PLACES: readonly SectionPlace[] = [
  { id: "profiles", title: "Agents", intro: AGENTS_INTRO, holds: ["agents."] },
  {
    id: "accounts",
    title: "Accounts",
    intro:
      "With several subscriptions or API accounts, the board picks one for each piece of work, with a model that suits it, and moves on to the next when one reaches its limit.",
    holds: ["pool.", "accounts.", "tiers."],
  },
  {
    id: "nodes",
    title: "Nodes",
    intro: "The machines the board uses. Agents run on the workers among them.",
    holds: ["default_node", "nodes."],
  },
  REVIEW,
  LIMITS,
  {
    id: "github",
    title: "GitHub",
    intro: "The board works on GitHub as a GitHub App of yours: it opens pull requests with it.",
    holds: ["github."],
  },
  {
    id: "permissions",
    title: "Permissions",
    intro:
      "What a ticket can ask for beyond its run's sandbox. A set needs your sign-off for each run, unless the ticket's project pre-approves it in its own settings; every implementation run gets the set named default.",
    holds: ["permissions."],
  },
  {
    id: "chat",
    title: "Project chat",
    intro: "In a project's chat you ask an agent about its tickets and have it propose new ones.",
    holds: ["chat."],
  },
];

const PROJECT_PLACES: readonly SectionPlace[] = [
  {
    id: "project",
    title: "Project",
    intro: "What the project is called and where its code is.",
    holds: ["name", "repo", "base_branch"],
  },
  {
    id: "profiles",
    title: "Agents",
    intro:
      "The agents that work on this project. One changed here replaces the general one of the same name as a whole, for this project only.",
    holds: ["agents."],
  },
  {
    id: "nodes",
    title: "Nodes",
    intro: "The machines this project's work runs on, and where its code is on each.",
    holds: ["default_node", "placement.", "nodes."],
  },
  REVIEW,
  LIMITS,
  {
    id: "integrate",
    title: "Merging",
    intro: "What happens to a ticket's code once it is approved.",
    holds: ["integrate."],
  },
  {
    id: "sync",
    title: "Issue sync",
    intro: "Keeps the project's tickets in step with the issues of a GitHub repository.",
    holds: ["sync."],
  },
  {
    id: "permissions",
    title: "Permissions",
    intro:
      "Permission sets this project's tickets get without asking you. The sets themselves are in the general settings.",
    holds: ["permissions."],
  },
];

const ADVANCED_INTRO = "Settings most people never change.";

const GLOBAL_GROUPS: readonly Place[] = [
  {
    id: "addresses",
    title: "Addresses",
    intro: "How agents and browsers reach the engine.",
    holds: ["public_url", "allow_public_bind"],
  },
  {
    id: "history",
    title: "History",
    intro: "Every change to a ticket is kept in the history of the data folder.",
    holds: ["commit_interval"],
  },
  {
    id: "inbox",
    title: "Inbox weights",
    intro:
      "The order of the inbox: items of a kind with a higher number stand above those with a lower one.",
    holds: ["inbox."],
  },
];

const PROJECT_GROUPS: readonly Place[] = [
  {
    id: "cleanup",
    title: "Clean-up",
    intro: "What is removed from the workers after a ticket is closed.",
    holds: ["keep_worktrees", "cleanup."],
  },
];

const FILE_NAMES = { global: "config.toml", project: "project.toml" } as const;

function holds(place: Place, setting: string): boolean {
  return place.holds.some((h) => (h.endsWith(".") ? setting.startsWith(h) : setting === h));
}

/** Whether an entry of the schema is a setting of `file`. */
export function inSettingsFile(info: SettingInfo, file: SettingsFile): boolean {
  return info.file === file || info.file === "both";
}

/**
 * A file's settings by section, in the order of need, **Advanced** last
 * with its parts: those of the order above, settings no section knows (a
 * newer engine's) and, together, those that can only be changed in the
 * file. Entries for a whole table (`nodes.<name>`) have no field and are
 * left out, and so is a section without a setting.
 */
export function settingSections(
  schema: readonly SettingInfo[],
  file: SettingsFile,
): SettingSection[] {
  const left = new Set(
    schema.filter((i) => inSettingsFile(i, file) && !i.setting.endsWith("<name>")),
  );
  const take = (wanted: (info: SettingInfo) => boolean): SettingInfo[] => {
    const taken = [...left].filter(wanted);
    for (const info of taken) left.delete(info);
    return taken;
  };
  const inFiles = take((info) => !info.editable);
  const fill = <P extends Place>({ id, title, intro, ...place }: P) => ({
    id: id as P["id"],
    title,
    intro,
    settings: take((info) => holds({ id, title, intro, ...place }, info.setting)),
  });
  const sections: SettingSection[] = (file === "global" ? GLOBAL_PLACES : PROJECT_PLACES).map(fill);
  const groups: SettingGroup[] = [
    ...(file === "global" ? GLOBAL_GROUPS : PROJECT_GROUPS).map(fill),
    { id: "other", title: "Other", intro: "", settings: take(() => true) },
    {
      id: "files",
      title: "Only in the file",
      intro: `These can't be changed here, only by hand in ${FILE_NAMES[file]}. Each says why.`,
      settings: inFiles,
    },
  ].filter((group) => group.settings.length > 0);
  return [
    ...sections,
    {
      id: "advanced" as const,
      title: "Advanced",
      intro: ADVANCED_INTRO,
      settings: groups.flatMap((group) => group.settings),
      groups,
    },
  ].filter((section) => section.settings.length > 0);
}

// ── A setting's name and key ──────────────────────────────────────────────────

const NAMED = ["agents", "nodes", "accounts", "permissions"];

/** A setting's key as its field shows it, for people who edit the file: without its table's name. */
export function settingKey(path: string): string {
  const parts = path.split(".");
  if (parts[0] === "tiers") return parts.slice(2).join(".");
  return parts.length > 2 && NAMED.includes(parts[0] as string) ? parts.slice(2).join(".") : path;
}

/**
 * A setting's plain name at a path: one that stands beside others of its
 * kind names its provider or node. An engine from before the names
 * answers none: its key stands in.
 */
export function settingName(info: SettingInfo, path: string): string {
  const name = info.name ?? settingKey(path);
  const parts = path.split(".");
  if (parts[0] === "tiers" && parts[2] !== "<name>") return `${name} for ${parts[2]}`;
  if (info.setting === "nodes.<name>.clone" && parts[1] !== "<name>")
    return `${name} on ${parts[1]}`;
  return name;
}

// ── Search ────────────────────────────────────────────────────────────────────

/** Whether each word of a search is in a setting's name, explanation or key. */
export function settingMatches(info: SettingInfo, path: string, query: string): boolean {
  const text = `${settingName(info, path)} ${info.help ?? ""} ${path}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/**
 * Whether a section has a setting a search finds, those of its tables
 * included, by the names in use in `effective` and those of `more` (tables'
 * names by table). A table's setting is found without an entry too, so
 * that "provider" leads to the accounts before there is one.
 */
export function sectionMatches(
  section: Pick<SettingSection, "settings">,
  query: string,
  effective: unknown,
  more: Readonly<Record<string, readonly string[]>> = {},
): boolean {
  return section.settings.some((info) => {
    if (settingMatches(info, info.setting, query)) return true;
    const at = info.setting.indexOf(".<name>");
    if (at === -1) return false;
    const table = info.setting.slice(0, at);
    return [...namesIn(effective, table), ...(more[table] ?? [])].some((name) =>
      settingMatches(info, info.setting.replace("<name>", name), query),
    );
  });
}

function namesIn(effective: unknown, table: string): string[] {
  const value = valueAt(effective, table);
  return isTable(value) ? Object.keys(value) : [];
}

// ── What follows from the current state ───────────────────────────────────────

/**
 * What follows from a section's current settings, in a sentence or two;
 * null where there is nothing to say.
 *
 * @param effective The settings in use (`effective` of §13.3).
 */
export function sectionState(file: SettingsFile, id: SectionId, effective: unknown): string | null {
  const at = (path: string) => valueAt(effective, path);
  switch (id) {
    case "project": {
      const prefix = at("key_prefix");
      if (typeof prefix !== "string") return null;
      const base = at("base_branch");
      return `Its tickets are ${prefix}-1, ${prefix}-2 and so on, and start from ${
        typeof base === "string" ? `the branch ${base}` : "the repository's default branch"
      }.`;
    }
    case "profiles":
      return agentsState(at("agents"));
    case "accounts":
      return accountsState(at("pool.order"));
    case "nodes":
      return nodesState(file, effective);
    case "review":
      return REVIEW_STATES[String(at("review.human"))] ?? null;
    case "limits": {
      const agents = at("max_agents");
      const reviewers = at("max_reviewers");
      if (typeof agents !== "number" || typeof reviewers !== "number") return null;
      const who = file === "global" ? "Each project runs" : "This project runs";
      return `${who} at most ${count(agents, "agent")} and ${count(reviewers, "reviewer")} at the same time.`;
    }
    case "integrate":
      return INTEGRATE_STATES[String(at("integrate.mode"))] ?? null;
    case "github": {
      const app = at("github.app_id");
      return app === undefined
        ? "No GitHub App: projects on GitHub work without pull requests, and their issues can't be synced."
        : `The board acts as the GitHub App ${app}.`;
    }
    case "sync": {
      const repo = at("sync.repo");
      if (at("sync") === undefined) return "Not linked: the tickets are only on this board.";
      return typeof repo === "string" ? `Linked to the issues of ${repo}.` : null;
    }
    case "permissions": {
      if (file === "project") {
        const approved = at("permissions.approved");
        return Array.isArray(approved) && approved.length > 0
          ? `Its tickets get ${list(approved.map(String))} without your sign-off.`
          : "None: every set a ticket asks for needs your sign-off.";
      }
      const names = namesIn(effective, "permissions").filter((name) => name !== "default");
      return names.length === 0
        ? "No sets: a ticket can't ask for anything more."
        : `Tickets can ask for ${list(names)}.`;
    }
    case "chat": {
      const idle = at("chat.idle_timeout");
      const keep = at("chat.keep");
      if (typeof idle !== "string" || typeof keep !== "string") return null;
      return `A chat ends after ${idle} without a message and is deleted ${keep} after its last one.`;
    }
    case "advanced":
      return null;
  }
}

const REVIEW_STATES: Readonly<Record<string, string>> = {
  risk: "You are asked about every ticket, except low-risk ones that passed the agent's review.",
  always: "You are asked about every ticket that passed the agent's review.",
  never:
    "You aren't asked: a ticket closes once it passes the agent's review, whatever its risk. This isn't recommended.",
};

const INTEGRATE_STATES: Readonly<Record<string, string>> = {
  pr: "Each ticket gets a pull request, and is done once that is merged.",
  merge: "Approving a ticket merges its branch on the worker.",
  none: "Branches are left as they are: merging them is up to you.",
};

function agentsState(agents: unknown): string | null {
  if (!isTable(agents)) return null;
  const names = Object.keys(agents);
  if (names.length === 0) return null;
  const open = names.filter((name) => (valueAt(agents[name], "sandbox") ?? "none") === "none");
  if (open.length === 0) return "Every agent runs in a sandbox.";
  const who =
    open.length === names.length
      ? "No agent runs in a sandbox"
      : `${list(open)} ${open.length === 1 ? "runs" : "run"} without a sandbox`;
  return `${who}: ${open.length === 1 && names.length > 1 ? "it" : "they"} can do all that the worker's user can.`;
}

function accountsState(order: unknown): string {
  const names = Array.isArray(order) ? order.map(String) : [];
  if (names.length === 0) return "No accounts: every agent uses the login of its worker.";
  if (names.length === 1)
    return `Every agent uses ${names[0]}, and waits while it is at its limit.`;
  return `Agents use ${names[0]} first, then ${names.slice(1).join(", then ")}.`;
}

function nodesState(file: SettingsFile, effective: unknown): string | null {
  const first = valueAt(effective, "default_node");
  const where = first === "self" ? "the engine's own machine" : first;
  if (file === "project") {
    return typeof first === "string"
      ? `Its work runs on ${where}, unless it needs something that machine lacks.`
      : null;
  }
  const nodes = valueAt(effective, "nodes");
  if (!isTable(nodes)) return null;
  const workers = Object.keys(nodes).filter((name) => {
    const roles = valueAt(nodes[name], "roles");
    return Array.isArray(roles) && roles.includes("worker");
  });
  if (workers.length === 0) return "No workers: no agent can run.";
  if (workers.length === 1) {
    return workers[0] === "self"
      ? "One worker, the engine's own machine: all agents run there."
      : `One worker, ${workers[0]}: all agents run there.`;
  }
  return `Agents run on ${list(workers)}. Work goes to ${where} first.`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function list(names: readonly string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
