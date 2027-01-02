/**
 * `board nodes check` (§4.7): what a worker's coding agents need that the
 * engine's own check can't see, looked at on the worker itself: each
 * agent's command on the `PATH`, and for Claude Code its login and its trust
 * of the folders under `worktree_root` (or it stops at its trust question).
 * Of a login it reads only when it expires, from its file: nothing is sent,
 * changed or printed of it (`claude auth status` refreshes it over the
 * network, and calls an expired one logged in).
 * `board nodes add` runs it on the worker, and the engine's readiness check
 * runs it there too (`--json`), so `board doctor` shows what it finds.
 * `--trust` adds the missing trust to claude's `.claude.json`; nothing else changes.
 */
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DEFAULTS, type LoginState } from "@herdr-board/core";
import { parseArgs, positionals } from "../args.ts";
import type { CliContext } from "../context.ts";

export const CHECK_USAGE = `Usage: board nodes check [--worktree-root <path>] [--agent <command>]… [--trust]

Checks, on the machine it runs on, what agent runs need besides board and
git (spec §4.7): that each agent command is on the PATH, and for claude
that it has a login, not an expired one, and trusts the folders under
worktree_root. board nodes add runs it on a worker; the engine's node check
runs it there too.

--worktree-root  Where runs' worktrees go (default: ${CONFIG_DEFAULTS.worktree_root}).
--agent          An agent command to look for (default: claude); repeat it.
--trust          Make claude trust worktree_root (in its .claude.json, in the home folder
                 or CLAUDE_CONFIG_DIR).`;

/** One thing the check looked at. */
export interface Finding {
  /** What it is about: `agent`, `login` or `trust`, then the command. */
  check: string;
  ok: boolean;
  message: string;
  /** What is known of the agent's login, for a `login` finding (§4.7). */
  login?: { state: LoginState; changed_at?: string };
}

export interface WorkerCheckOptions {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** As the config writes it; a leading `~` is this machine's home. */
  worktreeRoot: string;
  agents: string[];
  /** Finds a command on the `PATH`. */
  which: (command: string) => string | null;
  /** This machine's clock, for a login's expiry; the system's by default. */
  now?: () => Date;
  /** This machine's platform; the system's by default. */
  platform?: NodeJS.Platform;
}

/** The env variables that log Claude Code in without its own login. */
const CLAUDE_ENV_LOGINS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];

export async function nodesCheck(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { "worktree-root": "string", agent: "list", trust: "boolean" });
  positionals(args, [], CHECK_USAGE);
  const options: WorkerCheckOptions = {
    home: context.home,
    env: context.env,
    worktreeRoot: args.strings.get("worktree-root") ?? CONFIG_DEFAULTS.worktree_root,
    agents: args.lists.get("agent") ?? ["claude"],
    which: (command) => Bun.which(command, { PATH: context.env.PATH ?? "" }),
  };
  if (args.booleans.has("trust")) {
    const added = await trustWorktreeRoot(options, options.worktreeRoot);
    if (!context.json) {
      const { configFile } = claudePaths(options);
      context.out(
        added
          ? `claude now trusts ${expandTilde(options.worktreeRoot, options.home)} (${configFile.name})`
          : `claude trusts ${expandTilde(options.worktreeRoot, options.home)} already`,
      );
    }
  }
  const findings = await checkWorker(options);
  if (context.json) {
    context.out(JSON.stringify({ findings }));
  } else {
    for (const f of findings) context.out(`${f.ok ? "ok" : "problem"}: ${f.message}`);
  }
  return findings.every((f) => f.ok) ? 0 : 1;
}

export async function checkWorker(options: WorkerCheckOptions): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = expandTilde(options.worktreeRoot, options.home);
  for (const agent of [...new Set(options.agents)]) {
    const path = options.which(agent);
    if (path === null) {
      findings.push({
        check: `agent ${agent}`,
        ok: false,
        message: `${agent} isn't on the PATH here, so its runs couldn't start; install it, or put its folder on the PATH herdr-core runs agents with`,
      });
      continue;
    }
    findings.push({ check: `agent ${agent}`, ok: true, message: `${agent} is ${path}` });
    if (agent.split("/").at(-1) !== "claude") continue;
    const state = await claudeState(options);
    findings.push(loginFinding(agent, claudeLogin(state, options)));
    const trusted = trustedFolder(state.config, root);
    findings.push(
      trusted
        ? { check: `trust ${agent}`, ok: true, message: `claude trusts ${root} (${trusted})` }
        : {
            check: `trust ${agent}`,
            ok: false,
            message: `claude doesn't trust ${root} yet, so each run would stop at its trust question; run board nodes check --trust here, or start claude in that folder once and accept`,
          },
    );
  }
  return findings;
}

interface ClaudeState {
  /** Its `.claude.json`, parsed; empty when missing or unreadable. */
  config: Record<string, unknown>;
  /** That file, as the person knows it. */
  configName: string;
  /** The folder with its login, as the person knows it. */
  folderName: string;
  /** Its `settings.json`'s `env` and `apiKeyHelper`. */
  settings: Record<string, unknown>;
  credentials: StoredLogin | undefined;
}

/** What the credentials file says of a claude.ai login: never the tokens themselves. */
interface StoredLogin {
  /** The file, as the person knows it. */
  file: string;
  /** When the file last changed. */
  changedAt: string;
  hasAccess: boolean;
  hasRefresh: boolean;
  /** When the access token expires, in ms; claude then refreshes it. */
  expiresAt: number | undefined;
  /** When the login itself does, in ms; the person must then sign in again. */
  refreshExpiresAt: number | undefined;
}

async function claudeState(options: WorkerCheckOptions): Promise<ClaudeState> {
  const json = async (path: string): Promise<Record<string, unknown>> => {
    try {
      const value = JSON.parse(await readFile(path, "utf8"));
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  };
  const { folder, folderName, configFile } = claudePaths(options);
  return {
    config: await json(configFile.path),
    configName: configFile.name,
    folderName,
    settings: await json(join(folder, "settings.json")),
    credentials: await storedLogin(
      join(folder, ".credentials.json"),
      `${folderName}/.credentials.json`,
    ),
  };
}

/**
 * Where Claude Code keeps its files here: `~/.claude` and `~/.claude.json`,
 * or all of them in `CLAUDE_CONFIG_DIR`, which the agents here inherit.
 */
function claudePaths({ home, env }: Pick<WorkerCheckOptions, "home" | "env">) {
  const moved = env.CLAUDE_CONFIG_DIR;
  const folder = moved ? expandTilde(moved, home) : join(home, ".claude");
  return {
    folder,
    folderName: moved ? moved : "~/.claude",
    configFile: {
      path: join(moved ? folder : home, ".claude.json"),
      name: `${moved ? moved : "~"}/.claude.json`,
    },
  };
}

async function storedLogin(path: string, file: string): Promise<StoredLogin | undefined> {
  try {
    const login = JSON.parse(await readFile(path, "utf8"))?.claudeAiOauth;
    if (!login || typeof login !== "object") return undefined;
    const time = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    return {
      file,
      changedAt: (await stat(path)).mtime.toISOString(),
      hasAccess: Boolean(login.accessToken),
      hasRefresh: Boolean(login.refreshToken),
      expiresAt: time(login.expiresAt),
      refreshExpiresAt: time(login.refreshTokenExpiresAt),
    };
  } catch {
    return undefined;
  }
}

interface ClaudeLogin {
  state: LoginState;
  /** Where it is or was looked for, or what is wrong with it. */
  what: string;
  changedAt?: string;
}

/** What can be told of claude's login here without using it (§4.7). */
function claudeLogin(state: ClaudeState, options: WorkerCheckOptions): ClaudeLogin {
  const { env } = options;
  const fromEnv = CLAUDE_ENV_LOGINS.find((name) => env[name]);
  if (fromEnv) return { state: "unknown", what: fromEnv };
  const settingsEnv = (state.settings.env ?? {}) as Record<string, unknown>;
  const fromSettings = CLAUDE_ENV_LOGINS.find((name) => settingsEnv[name]);
  if (fromSettings) return { state: "unknown", what: `${fromSettings} in its settings.json` };
  if (state.settings.apiKeyHelper) {
    return { state: "unknown", what: "apiKeyHelper in its settings.json" };
  }
  const stored = state.credentials;
  // macOS keeps the login in the keychain, which wins over the file and can't
  // be read without asking the person, so the file proves nothing there.
  if ((options.platform ?? process.platform) === "darwin") {
    if (state.config.oauthAccount) {
      return { state: "unknown", what: `its account in ${state.configName}` };
    }
    if (stored?.hasAccess) return { state: "unknown", what: stored.file };
    return { state: "none", what: state.folderName };
  }
  if (stored) return { ...storedState(stored, options), changedAt: stored.changedAt };
  if (state.config.oauthAccount) {
    return { state: "unknown", what: `its account in ${state.configName}` };
  }
  return { state: "none", what: state.folderName };
}

function storedState(
  stored: StoredLogin,
  options: WorkerCheckOptions,
): Pick<ClaudeLogin, "state" | "what"> {
  const now = (options.now?.() ?? new Date()).getTime();
  const { file, expiresAt, refreshExpiresAt } = stored;
  const since = (at: number) => `since ${new Date(at).toISOString()}, ${file}`;
  if (!stored.hasAccess && !stored.hasRefresh) {
    return { state: "expired", what: `${file} holds an ended one` };
  }
  if (stored.hasAccess && expiresAt !== undefined && expiresAt > now) {
    return { state: "valid", what: file };
  }
  if (refreshExpiresAt !== undefined && refreshExpiresAt <= now) {
    return { state: "expired", what: since(refreshExpiresAt) };
  }
  if (!stored.hasRefresh && expiresAt !== undefined) {
    return { state: "expired", what: since(expiresAt) };
  }
  return {
    state: "unknown",
    what: expiresAt === undefined ? file : `${file}; claude refreshes it at its next start`,
  };
}

function loginFinding(agent: string, login: ClaudeLogin): Finding {
  const signIn = "run claude once and log in (/login), as the user that runs the agents";
  const messages: Record<LoginState, string> = {
    valid: `claude is logged in (${login.what})`,
    unknown: `claude has a login (${login.what}); whether it still works shows when it runs`,
    expired: `claude's login has expired here (${login.what}), so its runs would stop at its sign-in screen; ${signIn}`,
    none: `claude doesn't look logged in here (no login in ${login.what}, no API key or Bedrock or Vertex settings); ${signIn}`,
  };
  return {
    check: `login ${agent}`,
    ok: login.state === "valid" || login.state === "unknown",
    message: messages[login.state],
    login: {
      state: login.state,
      ...(login.changedAt !== undefined ? { changed_at: login.changedAt } : {}),
    },
  };
}

/**
 * The folder whose trust covers `root`: `root` itself or a folder above it
 * accepted in its `.claude.json`'s `projects`; claude asks for any folder
 * below a trusted one no more.
 */
export function trustedFolder(config: Record<string, unknown>, root: string): string | undefined {
  const projects = (config.projects ?? {}) as Record<string, { hasTrustDialogAccepted?: unknown }>;
  for (let folder = resolve(root); ; folder = dirname(folder)) {
    if (projects[folder]?.hasTrustDialogAccepted === true) return folder;
    if (dirname(folder) === folder) return undefined;
  }
}

/**
 * Marks `worktreeRoot` trusted in claude's `.claude.json`, keeping everything else
 * in it; returns whether it changed anything. The file is replaced in one
 * step, so a claude starting meanwhile reads the old or the new file.
 */
export async function trustWorktreeRoot(
  where: Pick<WorkerCheckOptions, "home" | "env">,
  worktreeRoot: string,
): Promise<boolean> {
  const { path } = claudePaths(where).configFile;
  const root = resolve(expandTilde(worktreeRoot, where.home));
  let config: Record<string, unknown> = {};
  let text: string | undefined;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== undefined) {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${path} isn't a JSON object; leaving it alone`);
    }
    config = parsed;
  }
  if (trustedFolder(config, root)) return false;
  const projects = (config.projects ?? {}) as Record<string, Record<string, unknown>>;
  projects[root] = { ...(projects[root] ?? {}), hasTrustDialogAccepted: true };
  config.projects = projects;
  await writeFile(`${path}.board-new`, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(`${path}.board-new`, path);
  return true;
}

function expandTilde(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}
