/**
 * `board nodes check` (§4.6): what a worker's coding agents need that the
 * engine's own check can't see, looked at on the worker itself: each
 * agent's command on the `PATH`, and for Claude Code its login and its trust
 * of the folders under `worktree_root` (or it stops at its trust question).
 * `board nodes add` runs it on the worker, and the engine's readiness check
 * runs it there too (`--json`), so `board doctor` shows what it finds.
 * `--trust` adds the missing trust to `~/.claude.json`; nothing else changes.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DEFAULTS } from "@herdr-board/core";
import { parseArgs, positionals } from "../args.ts";
import type { CliContext } from "../context.ts";

export const CHECK_USAGE = `Usage: board nodes check [--worktree-root <path>] [--agent <command>]… [--trust]

Checks, on the machine it runs on, what agent runs need besides board and
git (spec §4.6): that each agent command is on the PATH, and for claude
that it is logged in and trusts the folders under worktree_root. board nodes
add runs it on a worker; the engine's node check runs it there too.

--worktree-root  Where runs' worktrees go (default: ${CONFIG_DEFAULTS.worktree_root}).
--agent          An agent command to look for (default: claude); repeat it.
--trust          Make claude trust worktree_root (in ~/.claude.json).`;

/** One thing the check looked at. */
export interface Finding {
  /** What it is about: `agent`, `login` or `trust`, then the command. */
  check: string;
  ok: boolean;
  message: string;
}

export interface WorkerCheckOptions {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** As the config writes it; a leading `~` is this machine's home. */
  worktreeRoot: string;
  agents: string[];
  /** Finds a command on the `PATH`. */
  which: (command: string) => string | null;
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
    const added = await trustWorktreeRoot(options.home, options.worktreeRoot);
    if (!context.json) {
      context.out(
        added
          ? `claude now trusts ${expandTilde(options.worktreeRoot, options.home)} (~/.claude.json)`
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
    const state = await claudeState(options.home);
    const login = claudeLogin(state, options.env);
    findings.push(
      login
        ? { check: `login ${agent}`, ok: true, message: `claude is logged in (${login})` }
        : {
            check: `login ${agent}`,
            ok: false,
            message:
              "claude doesn't look logged in here (no login in ~/.claude, no API key or Bedrock or Vertex settings); run claude once and log in (/login), as the user that runs the agents",
          },
    );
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
  /** `~/.claude.json`, parsed; empty when missing or unreadable. */
  config: Record<string, unknown>;
  /** `~/.claude/settings.json`'s `env` and `apiKeyHelper`. */
  settings: Record<string, unknown>;
  credentials: boolean;
}

async function claudeState(home: string): Promise<ClaudeState> {
  const json = async (path: string): Promise<Record<string, unknown>> => {
    try {
      const value = JSON.parse(await readFile(path, "utf8"));
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  };
  let credentials = false;
  try {
    credentials =
      (await readFile(join(home, ".claude", ".credentials.json"), "utf8")).trim() !== "";
  } catch {}
  return {
    config: await json(join(home, ".claude.json")),
    settings: await json(join(home, ".claude", "settings.json")),
    credentials,
  };
}

/** How claude is logged in, or `undefined` when nothing says it is. */
function claudeLogin(
  state: ClaudeState,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromEnv = CLAUDE_ENV_LOGINS.find((name) => env[name]);
  if (fromEnv) return fromEnv;
  const settingsEnv = (state.settings.env ?? {}) as Record<string, unknown>;
  const fromSettings = CLAUDE_ENV_LOGINS.find((name) => settingsEnv[name]);
  if (fromSettings) return `${fromSettings} in ~/.claude/settings.json`;
  if (state.settings.apiKeyHelper) return "apiKeyHelper in ~/.claude/settings.json";
  if (state.credentials) return "~/.claude/.credentials.json";
  // macOS keeps the login in the keychain; the account is noted here.
  if (state.config.oauthAccount) return "its account in ~/.claude.json";
  return undefined;
}

/**
 * The folder whose trust covers `root`: `root` itself or a folder above it
 * accepted in `~/.claude.json`'s `projects`; claude asks for any folder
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
 * Marks `worktreeRoot` trusted in `~/.claude.json`, keeping everything else
 * in it; returns whether it changed anything. The file is replaced in one
 * step, so a claude starting meanwhile reads the old or the new file.
 */
export async function trustWorktreeRoot(home: string, worktreeRoot: string): Promise<boolean> {
  const path = join(home, ".claude.json");
  const root = resolve(expandTilde(worktreeRoot, home));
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
