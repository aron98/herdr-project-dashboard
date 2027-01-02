/** Global and project configuration, agent profiles and nodes (§4.3, §12). */
import { z } from "zod";
import {
  AccountSchema,
  ModelFamilyPolicySchema,
  type PoolProfile,
  PoolSchema,
  poolProblems,
  TiersSchema,
} from "./accounts.ts";
import {
  CapabilitiesSchema,
  DurationSchema,
  durationMs,
  IdSchema,
  KeyPrefixSchema,
  NonBlankStringSchema,
  RepoNameSchema,
  uniqueItems,
} from "./common.ts";
import { profileProblems } from "./harness.ts";
import { InboxKindSchema } from "./inbox.ts";
import { closedPathReason, closedPaths, closedToWrite } from "./permission-paths.ts";
import {
  DEFAULT_PERMISSION_SET,
  PermissionSetsSchema,
  ProjectPermissionsSchema,
  READONLY_PERMISSION_SET,
} from "./permissions.ts";
import { WorkflowSchema } from "./workflow.ts";

// ── Agent profiles (§7.6, §7.9, §12.1) ────────────────────────────────────────

export const TASK_DELIVERIES = ["argv", "send"] as const;
export const TaskDeliverySchema = z.enum(TASK_DELIVERIES);
export type TaskDelivery = z.infer<typeof TaskDeliverySchema>;

export const SANDBOXES = ["none", "omac"] as const;
export const SandboxSchema = z.enum(SANDBOXES);
export type Sandbox = z.infer<typeof SandboxSchema>;

/** The profiles the default workflow, the planner and the project chat use. */
export const BUILTIN_PROFILES = ["implementer", "reviewer", "planner", "chat"] as const;

/** The built-in prompt templates (`prompts/<name>.md`), one per run kind (§7.7). */
export const BUILTIN_PROMPTS = ["implement", "review", "plan", "chat"] as const;

/** `builtin:<name>` or a path relative to `~/.config/herdr-board/` (§12.3). */
export const PromptRefSchema = z
  .string()
  .min(1)
  .refine(
    (ref) =>
      !ref.startsWith("builtin:") || (BUILTIN_PROMPTS as readonly string[]).includes(ref.slice(8)),
    { message: `builtin: must be followed by ${BUILTIN_PROMPTS.join(", ")}` },
  )
  .refine((ref) => ref.startsWith("builtin:") || isInsideConfigDir(ref), {
    message: "a prompt path is relative to ~/.config/herdr-board/ and stays inside it",
  });

export type PromptRef = z.infer<typeof PromptRefSchema>;

/** A relative path that can't leave the folder it is relative to. */
function isInsideConfigDir(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path)) return false;
  return path.split(/[\\/]/).every((segment) => segment !== "..");
}

/**
 * An agent profile. Profiles are replaced as a whole (§12.2), so only `argv`
 * is required; `task` defaults to `send` for omac profiles and to `argv`
 * otherwise, `sandbox` to `none`. `model` and `effort` follow omac-herdr's
 * rules for the profile's harness (§12.1, `harness.ts`).
 */
export const AgentProfileSchema = z
  .strictObject({
    argv: z.array(z.string().min(1)).min(1),
    task: TaskDeliverySchema.optional(),
    sandbox: SandboxSchema.optional(),
    prompt: PromptRefSchema.optional(),
    /** Capabilities a node needs for this profile's runs (§7.3). */
    requires: CapabilitiesSchema.optional(),
    /** The agent's model (§12.1); the harness's default when left out. */
    model: z.string().min(1).optional(),
    /** The agent's reasoning effort (§12.1); the harness's default when left out. */
    effort: z.string().min(1).optional(),
  })
  .superRefine((profile, ctx) => {
    for (const problem of profileProblems(profile)) {
      ctx.addIssue({ code: "custom", message: problem.message, path: [problem.path] });
    }
    if (profile.sandbox === "omac" && profile.task === "argv") {
      ctx.addIssue({
        code: "custom",
        message: 'omac profiles must use task = "send" (§7.9)',
        path: ["task"],
      });
    }
  });
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

/**
 * The built-in profiles, the lowest layer of the precedence (§12.2). The
 * global config's examples (§12.1) pick models; the built-in ones leave the
 * model to the agent's own default.
 */
export const BUILTIN_AGENT_PROFILES: Readonly<Record<string, AgentProfile>> = {
  implementer: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:implement" },
  reviewer: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:review" },
  planner: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:plan" },
  chat: { argv: ["claude"], task: "argv", sandbox: "none", prompt: "builtin:chat" },
};

export function effectiveTaskDelivery(profile: AgentProfile): TaskDelivery {
  return profile.task ?? (profile.sandbox === "omac" ? "send" : "argv");
}

const AgentProfilesSchema = z.record(IdSchema, AgentProfileSchema);

// ── Nodes (§4.3) ──────────────────────────────────────────────────────────────

export const NODE_ROLES = ["control", "worker", "client"] as const;
export const NodeRoleSchema = z.enum(NODE_ROLES);
export type NodeRole = z.infer<typeof NodeRoleSchema>;

/** The control node's name when the engine runs on it (§12.1). */
export const SELF_NODE = "self";

export const NodeSchema = z.strictObject({
  roles: z
    .array(NodeRoleSchema)
    .min(1)
    .superRefine((roles, ctx) => uniqueItems(roles, ctx)),
  /** The machine's name in `hc machine ls` on the control node. */
  runtime: z.string().min(1).optional(),
  max_agents: z.int().positive().optional(),
  /** What the node offers runs, such as `company-vpn` or `mail` (§4.3, §7.3). */
  capabilities: CapabilitiesSchema.optional(),
  /**
   * The engine's URL as agents on this node reach it (`BOARD_URL`, §7.6);
   * overrides `public_url`.
   */
  engine_url: z.url({ protocol: /^https?$/ }).optional(),
  /**
   * The git identity of runs on this node, `Name <email>`: passed to them as
   * `GIT_AUTHOR_*` and `GIT_COMMITTER_*` (§7.6). Without one, the node's own
   * git config must have `user.name` and `user.email` (§4.3).
   */
  git_author: z
    .string()
    .refine((value) => parseGitAuthor(value) !== undefined, {
      message: 'expected "Name <email>"',
    })
    .optional(),
});
export type Node = z.infer<typeof NodeSchema>;

/** A git identity, `Name <email>`, as its name and email; `undefined` when it isn't one. */
export function parseGitAuthor(value: string): { name: string; email: string } | undefined {
  const match = /^([^<>\n]*[^<>\s])\s*<([^<>\s]+)>$/.exec(value.trim());
  if (!match) return undefined;
  return { name: match[1] as string, email: match[2] as string };
}

// ── Shared sections ───────────────────────────────────────────────────────────

export const HUMAN_REVIEW_POLICIES = ["risk", "always", "never"] as const;
export const HumanReviewPolicySchema = z.enum(HUMAN_REVIEW_POLICIES);
export type HumanReviewPolicy = z.infer<typeof HumanReviewPolicySchema>;

export const ReviewConfigSchema = z.strictObject({
  human: HumanReviewPolicySchema.optional(),
  max_rounds: z.int().positive().optional(),
  /** Whether a review must use another model family than the code's (§7.11, §8.1). */
  model_family: ModelFamilyPolicySchema.optional(),
});
export type ReviewConfig = z.infer<typeof ReviewConfigSchema>;

/**
 * `[integrate] mode` (§8.5): `pr` (the default) follows a pull request on
 * the project's forge, `merge` squash-merges into the base branch in the
 * clone, `none` leaves the branch as it is.
 */
export const INTEGRATE_MODES = ["pr", "merge", "none"] as const;
export const IntegrateModeSchema = z.enum(INTEGRATE_MODES);
export type IntegrateMode = z.infer<typeof IntegrateModeSchema>;

/** `[integrate] merge_method` (§8.5): how a pull request's auto-merge merges it. */
export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export const MergeMethodSchema = z.enum(MERGE_METHODS);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

/**
 * When a closed ticket's finished terminals go (`cleanup`, §6.3): as it
 * closes, or with its worktrees after `keep_worktrees`.
 */
export const CLEANUP_TERMINALS = ["at_close", "with_worktrees"] as const;
export const CleanupTerminalsSchema = z.enum(CLEANUP_TERMINALS);
export type CleanupTerminals = z.infer<typeof CleanupTerminalsSchema>;

/** Built-in defaults for values the configs may leave out. */
export const CONFIG_DEFAULTS = {
  data_dir: "~/.local/share/herdr-board",
  bind: "127.0.0.1:7317",
  default_node: SELF_NODE,
  max_agents: 3,
  max_reviewers: 2,
  commit_interval: "30s",
  worktree_root: "~/.herdr-board/worktrees",
  stop_grace: "2m",
  due_warning: "2d",
  max_discovered_per_run: 5,
  review: { human: "risk", max_rounds: 3 },
  integrate: { mode: "pr", merge_method: "squash", max_fix_runs: 2, push_base: false },
  /** How long a done or cancelled ticket keeps its worktree (`cleanup`, §6.3). */
  keep_worktrees: "7d",
  /** When a done or cancelled ticket's finished terminals go (`cleanup`, §6.3). */
  cleanup: { terminals: "at_close" },
  /** Self-update (§4.6): `off` without `[update]`; checks every 6 h. */
  update: { channel: "off", interval: "6h" },
  /** Project chat (§9.3). */
  chat: { max_open: 2, idle_timeout: "30m", keep: "30d" },
} as const;

/** Settings the global config sets and each project may override (§12). */
const overridableShape = {
  max_agents: z.int().positive().optional(),
  max_reviewers: z.int().positive().optional(),
  /** How long a run may sit idle without a submission before it is stopped (§7.8). */
  stop_grace: DurationSchema.optional(),
  /** How long before `due` a ticket that isn't done raises an inbox item (§10). */
  due_warning: DurationSchema.optional(),
  /** Tickets one run may discover (§9.2); 0 allows none. */
  max_discovered_per_run: z.int().nonnegative().optional(),
  review: ReviewConfigSchema.optional(),
  agents: AgentProfilesSchema.optional(),
};

function isPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// ── The board's GitHub App (§8.6, §12.1) ─────────────────────────────────────

/**
 * `[github]`: the board's GitHub App, its identity on GitHub (§8.6). The
 * private key stays on the control node, in `private_key_file` (mode
 * `0600`), never in the data folder.
 */
export const GitHubConfigSchema = z.strictObject({
  /** The App's ID, from its settings page on GitHub. */
  app_id: z.int().positive(),
  /** The App's private key (PEM), on the control node; `~` is its home folder. */
  private_key_file: z.string().min(1),
  /** Optional: a token of the person's, for their decisions on pull requests (§8.5, Q7). */
  person_token_file: z.string().min(1).optional(),
  /** How often open pull requests are read (§8.5); 60 s by default. */
  poll_interval: DurationSchema.optional(),
});
export type GitHubConfig = z.infer<typeof GitHubConfigSchema>;

// ── Bitbucket Data Center (§8.6, §12.1) ──────────────────────────────────────

/**
 * `[bitbucket.<name>]`: a Bitbucket Data Center or Server the projects'
 * repositories are on (§8.6). The engine never calls it: its calls run on a
 * node, which has the token.
 */
export const BitbucketConfigSchema = z.strictObject({
  /** Its base URL, as in the browser, with the context path if it has one. */
  url: z
    .url({ protocol: /^https$/ })
    .refine(
      (url) => !/[?#]/.test(url) && !/^[a-z]+:\/\/[^/]*@/i.test(url),
      "must be the base URL alone, without a user, a query or a fragment",
    ),
  /** The host its SSH clone addresses name, when it isn't the URL's. */
  ssh_host: z.string().min(1).optional(),
  /** An HTTP access token's file on the node that makes the calls; `~` is the home folder there. */
  token_file: z
    .string()
    .regex(/^(~\/|\/)/, "must be an absolute path on the node, or start with ~/"),
});
export type BitbucketConfig = z.infer<typeof BitbucketConfigSchema>;

// ── Self-update (§4.6, §12.1) ───────────────────────────────────────────────

/** `[update] channel`: `stable` installs new releases by itself, `off` only says so (§4.6). */
export const UPDATE_CHANNELS = ["stable", "off"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** The shortest `[update] interval` (§4.6). */
export const MIN_UPDATE_INTERVAL = "1h";

/**
 * `[update]`: the node's self-update (§4.6). A config without it is
 * channel `off`, so an engine installed earlier never starts to update by
 * itself.
 */
export const UpdateConfigSchema = z.strictObject({
  channel: z.enum(UPDATE_CHANNELS).optional(),
  /** How often to check; 6 h by default, at least 1 h. */
  interval: DurationSchema.refine((d) => durationMs(d) >= durationMs(MIN_UPDATE_INTERVAL), {
    message: `must be at least ${MIN_UPDATE_INTERVAL}`,
  }).optional(),
  /**
   * Another release server with the same paths as the project's GitHub
   * releases (a mirror); HTTPS only. The pinned key is checked whatever the
   * source.
   */
  source: z.url({ protocol: /^https$/ }).optional(),
});
export type UpdateConfig = z.infer<typeof UpdateConfigSchema>;

// ── Project chat (§9.3, §12.1) ───────────────────────────────────────────────

export const ChatConfigSchema = z.strictObject({
  /** The most chats open on one node, of all projects. */
  max_open: z.int().positive().optional(),
  /** An open chat without a message for this long ends. */
  idle_timeout: DurationSchema.optional(),
  /** An ended chat is deleted this long after its last message. */
  keep: DurationSchema.optional(),
});
export type ChatConfig = z.infer<typeof ChatConfigSchema>;

// ── Global config: ~/.config/herdr-board/config.toml (§12.1) ──────────────────

const WEB_URL_RULE =
  'must be an HTTPS origin, "https://<host>" or "https://<host>:<port>", without a path';

/** Whether `value` is `https://<host>[:<port>]` and nothing more (a lone final `/` is allowed). */
function isHttpsOrigin(value: string): boolean {
  if (!/^https:\/\/[^/?#@\s\\]+\/?$/i.test(value)) return false;
  try {
    return new URL(value).hostname !== "";
  } catch {
    return false;
  }
}

export const GlobalConfigSchema = z
  .strictObject({
    data_dir: z.string().min(1).optional(),
    bind: z
      .string()
      .regex(/^(\[[0-9a-fA-F:.]+\]|[^:\s]+):[0-9]{1,5}$/, "must be host:port")
      .refine((bind) => isPort(Number(bind.slice(bind.lastIndexOf(":") + 1))), {
        message: "the port must be between 1 and 65535",
      })
      .optional(),
    /** Accept a public `bind` address (§13.1); logs a warning on every start. */
    allow_public_bind: z.boolean().optional(),
    tls_cert: z.string().optional(),
    tls_key: z.string().optional(),
    /**
     * The engine's URL as agents reach it (`BOARD_URL`, §7.6), when the bind
     * address isn't: a host name that matches the certificate, or an address
     * workers can reach.
     */
    public_url: z.url({ protocol: /^https?$/ }).optional(),
    /**
     * The web board's outside address (§13.2): the HTTPS origin a proxy on
     * the engine's machine (`tailscale serve`) answers at.
     */
    web_url: z.string().refine(isHttpsOrigin, { message: WEB_URL_RULE }).optional(),
    default_node: IdSchema.optional(),
    commit_interval: DurationSchema.optional(),
    worktree_root: z.string().min(1).optional(),
    ...overridableShape,
    nodes: z.record(IdSchema, NodeSchema).optional(),
    github: GitHubConfigSchema.optional(),
    /** The Bitbucket Data Center instances projects are on (§8.6), by a name of the person's. */
    bitbucket: z.record(IdSchema, BitbucketConfigSchema).optional(),
    inbox: z
      .strictObject({ weights: z.partialRecord(InboxKindSchema, z.number()).optional() })
      .optional(),
    /** Permission sets (§7.12): what a run may do beyond the default. */
    permissions: PermissionSetsSchema.optional(),
    /** The account pool (§7.11). */
    accounts: z.record(IdSchema, AccountSchema).optional(),
    pool: PoolSchema.optional(),
    tiers: TiersSchema.optional(),
    /** Self-update (§4.6); without it, channel `off`. */
    update: UpdateConfigSchema.optional(),
    /** Project chat (§9.3). */
    chat: ChatConfigSchema.optional(),
  })
  .superRefine((config, ctx) => {
    checkPermissionSets(config, ctx);
    const builtins = Object.keys(BUILTIN_AGENT_PROFILES).filter(
      (name) => !Object.hasOwn(config.agents ?? {}, name),
    );
    for (const problem of poolProblems({
      ...config,
      profiles: poolProfiles(config.agents),
      builtins,
    })) {
      ctx.addIssue({ code: "custom", message: problem.message, path: problem.path });
    }
    if (Boolean(config.tls_cert) !== Boolean(config.tls_key)) {
      ctx.addIssue({
        code: "custom",
        message: "tls_cert and tls_key are set together",
        path: [config.tls_cert ? "tls_key" : "tls_cert"],
      });
    }
    if (!config.nodes) return;
    const self = config.nodes[SELF_NODE];
    if (self && !self.roles.includes("control")) {
      ctx.addIssue({
        code: "custom",
        message: `${SELF_NODE} is the control node and must have the control role`,
        path: ["nodes", SELF_NODE, "roles"],
      });
    }
    const control = Object.entries(config.nodes).filter(([, n]) => n.roles.includes("control"));
    if (control.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message: `exactly one node has the control role, found ${control.length}`,
        path: ["nodes"],
      });
    }
    // `self` names the control node even when it is declared under another name.
    const defaultNode = config.default_node ?? SELF_NODE;
    const node =
      config.nodes[defaultNode] ?? (defaultNode === SELF_NODE ? control[0]?.[1] : undefined);
    if (!node && defaultNode !== SELF_NODE) {
      ctx.addIssue({
        code: "custom",
        message: `unknown node ${defaultNode}`,
        path: ["default_node"],
      });
    } else if (node && !node.roles.includes("worker")) {
      // A control-only node needs default_node set to a worker: say which.
      const workers = Object.entries(config.nodes)
        .filter(([, n]) => n.roles.includes("worker"))
        .map(([name]) => name);
      const fix =
        workers.length === 0
          ? `add a worker under [nodes.<name>] and set default_node = "<name>"`
          : `set default_node = ${JSON.stringify(workers[0])}` +
            (workers.length > 1 ? ` (or another worker: ${workers.slice(1).join(", ")})` : "");
      ctx.addIssue({
        code: "custom",
        message: `default node ${defaultNode} must have the worker role; ${fix}`,
        path: ["default_node"],
      });
    }
  });
export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

/**
 * The rules of `[permissions.<name>]` that need no project (§7.12, §12.1):
 * `readonly` can't be configured, `default` can't push, and no `read` or
 * `write` entry opens the home folder, `~/.ssh` or the board's folders (nor,
 * for `write`, `~/.config`, `~/.local/bin` or a shell startup file). The
 * projects' clones are checked with the projects (`permissions/index.ts`).
 */
function checkPermissionSets(
  config: {
    data_dir?: string | undefined;
    worktree_root?: string | undefined;
    permissions?: z.infer<typeof PermissionSetsSchema> | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const sets = config.permissions;
  if (!sets) return;
  if (Object.hasOwn(sets, READONLY_PERMISSION_SET)) {
    ctx.addIssue({
      code: "custom",
      message: "readonly is built in and can't be configured (§7.12)",
      path: ["permissions", READONLY_PERMISSION_SET],
    });
  }
  const defaultSet = Object.hasOwn(sets, DEFAULT_PERMISSION_SET)
    ? sets[DEFAULT_PERMISSION_SET]
    : undefined;
  if (defaultSet?.git_push !== undefined) {
    ctx.addIssue({
      code: "custom",
      message: "git_push can't be set on default: every implementation run gets default (§7.12)",
      path: ["permissions", DEFAULT_PERMISSION_SET, "git_push"],
    });
  }
  const closed = closedPaths({
    data_dir: config.data_dir,
    worktree_root: config.worktree_root,
    defaults: CONFIG_DEFAULTS,
  });
  const closedWrite = [...closed, ...closedToWrite()];
  for (const [name, set] of Object.entries(sets)) {
    for (const kind of ["read", "write"] as const) {
      for (const [i, entry] of (set[kind] ?? []).entries()) {
        const reason = closedPathReason(entry, kind === "read" ? closed : closedWrite);
        if (reason) {
          ctx.addIssue({ code: "custom", message: reason, path: ["permissions", name, kind, i] });
        }
      }
    }
  }
}

/**
 * The profiles the global config's runs may use, checked against the pool
 * (§7.11): its own, and the built-in ones it doesn't replace.
 */
export function poolProfiles(
  agents: Record<string, AgentProfile> | undefined,
): Record<string, PoolProfile> {
  return { ...BUILTIN_AGENT_PROFILES, ...agents };
}

// ── Issue sync: a project's [sync] (§12.2, §14) ───────────────────────────────

/** The issue adapters (§14.8); `github` is the only one. */
export const SYNC_FORGES = ["github"] as const;
/** Which way changes go (§14.2). */
export const SYNC_DIRECTIONS = ["two_way", "export"] as const;
export type SyncDirection = (typeof SYNC_DIRECTIONS)[number];
/** How a ticket's state shows on its issue (§14.3). */
export const SYNC_STATUS_MODES = ["label", "project", "none"] as const;
export type SyncStatusMode = (typeof SYNC_STATUS_MODES)[number];

/** A GitHub login, as `[sync] people` names one. */
export const GitHubLoginSchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "must be a GitHub login, like octocat");

/** An organization's project on GitHub: `https://github.com/orgs/<org>/projects/<n>` (§14.3). */
export const GITHUB_ORG_PROJECT =
  /^https:\/\/github\.com\/orgs\/([A-Za-z0-9-]+)\/projects\/([1-9][0-9]*)\/?$/;

export const SyncConfigSchema = z
  .strictObject({
    forge: z.enum(SYNC_FORGES).optional(),
    repo: RepoNameSchema.optional(),
    direction: z.enum(SYNC_DIRECTIONS).optional(),
    status: z.enum(SYNC_STATUS_MODES).optional(),
    project: z
      .string()
      .regex(
        GITHUB_ORG_PROJECT,
        "must be an organization's project, like https://github.com/orgs/example/projects/3",
      )
      .optional(),
    people: z
      .array(GitHubLoginSchema)
      .superRefine((items, ctx) =>
        uniqueItems(
          items.map((i) => i.toLowerCase()),
          ctx,
        ),
      )
      .optional(),
    comments: z.boolean().optional(),
    export_closed: z.boolean().optional(),
  })
  .superRefine((sync, ctx) => {
    if (sync.status === "project" && sync.project === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'status = "project" needs project, the address of an organization\'s project',
        path: ["project"],
      });
    }
  });
export type SyncConfig = z.infer<typeof SyncConfigSchema>;

/** `[sync]`'s defaults (§12.2). */
export const SYNC_DEFAULTS = {
  forge: "github",
  direction: "two_way",
  status: "label",
  comments: true,
  export_closed: false,
} as const satisfies Partial<SyncConfig>;

// ── Project config: projects/<slug>/project.toml (§12.2) ──────────────────────

export const ProjectNodeSchema = z.strictObject({
  /** Path of the project's clone on that node (§7.5). */
  clone: z.string().min(1),
});
export type ProjectNode = z.infer<typeof ProjectNodeSchema>;

export const ProjectConfigSchema = z.strictObject({
  name: NonBlankStringSchema,
  key_prefix: KeyPrefixSchema,
  repo: z.string().min(1),
  base_branch: z.string().min(1).optional(),
  default_node: IdSchema.optional(),
  keep_worktrees: DurationSchema.optional(),
  nodes: z.record(IdSchema, ProjectNodeSchema).optional(),
  integrate: z
    .strictObject({
      mode: IntegrateModeSchema.optional(),
      merge_method: MergeMethodSchema.optional(),
      /** Fix requests from failing checks or conflicts before the person is asked (§8.5). */
      max_fix_runs: z.int().nonnegative().optional(),
      /** `merge`: also push the squash commit to the remote's `base_branch` (§8.5). */
      push_base: z.boolean().optional(),
    })
    .optional(),
  cleanup: z.strictObject({ terminals: CleanupTerminalsSchema.optional() }).optional(),
  /** Capabilities every run of the project needs on its node (§7.3). */
  placement: z.strictObject({ requires: CapabilitiesSchema.optional() }).optional(),
  /** The project's link to a GitHub repository's issues (§14); written by `board sync link`. */
  sync: SyncConfigSchema.optional(),
  /** The permission sets its tickets get without sign-off (§7.12). */
  permissions: ProjectPermissionsSchema.optional(),
  ...overridableShape,
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/**
 * A loaded project (§5.3): its settings, its slug (the name of its folder,
 * §5.1) and its effective workflow (§6.4).
 */
export const ProjectSchema = ProjectConfigSchema.extend({
  slug: IdSchema,
  workflow: WorkflowSchema,
});
export type Project = z.infer<typeof ProjectSchema>;
