/**
 * The `omac` sandbox (§7.9): what a node needs for omac runs, and the command
 * a run's terminal starts, sandboxed or not.
 *
 * An omac run starts `omac-herdr start <harness> --workdir <worktree>
 * [--model <model>] [--effort <effort>] --sandbox-profile <name>`; omac-herdr builds the harness's
 * command line itself. Without a sandbox the engine adds Claude Code's own
 * `--model` and `--effort` flags (§12.1).
 */
import {
  compareVersions,
  contractSkew,
  describeContractRange,
  type Harness,
  OMAC_HARNESS_NAMES,
  parseVersionLine,
  type ResolvedProfile,
} from "@herdr-board/core";
import { ENGINE_CONTRACT, type EngineContract } from "../api/contract.ts";

export { compareVersions };

import { runArgv } from "../dispatch/task.ts";
import { type NodeRuntime, RuntimeError } from "../runtime/types.ts";

/** omac-herdr's command. */
export const OMAC_HERDR = "omac-herdr";

/** The first omac-herdr with `--model` and `--effort` (§7.9). */
export const MIN_OMAC_HERDR = "0.5.0";

/** The argument that names the omac check in `exec` calls (its `$0`). */
export const OMAC_CHECK = "board-omac-check";

/**
 * The command a run's terminal starts (§7.6, §7.9, §12.1):
 *
 * - `sandbox = "none"`: the profile's `argv`, then `--model` and `--effort`
 *   when it sets them (only a `claude` profile may, §12.1), then the task for
 *   `task = "argv"`;
 * - `sandbox = "omac"`: `omac-herdr start <harness> --workdir <worktree>`
 *   with the profile's `--model` and `--effort` and the sandbox profile that
 *   holds the run to its sets; its task is typed in.
 */
export function runCommand(
  profile: Pick<ResolvedProfile, "argv" | "task" | "sandbox" | "model" | "effort">,
  task: string,
  worktree: string,
  /** The omac sandbox profile written for the run (§7.12); an omac run needs one. */
  sandboxProfile?: string,
): string[] {
  if (profile.sandbox === "omac") {
    const options = [
      ...(profile.model !== undefined ? ["--model", profile.model] : []),
      ...(profile.effort !== undefined ? ["--effort", profile.effort] : []),
    ];
    // Validation (core's `profileProblems`) made argv the harness alone.
    const harness = OMAC_HARNESS_NAMES[profile.argv[0] as Harness];
    if (harness === undefined || profile.argv.length !== 1) {
      throw new Error(
        `an omac profile's argv names the harness and nothing else, not ${JSON.stringify(profile.argv)} (§7.9)`,
      );
    }
    // Without it omac would use the person's own profile, not the run's sets.
    if (sandboxProfile === undefined) {
      throw new Error("an omac run needs the sandbox profile of its permission sets (§7.12)");
    }
    return [
      OMAC_HERDR,
      "start",
      harness,
      "--workdir",
      worktree,
      ...options,
      "--sandbox-profile",
      sandboxProfile,
    ];
  }
  return runArgv(profile, task);
}

/**
 * Looks for the `board-bridge` registered with omac and the contract it
 * speaks: `board_bridge=yes|no`, and its `--version` line. Part of
 * {@link OMAC_SCRIPT}, and on its own of the check of nodes where no omac
 * profile runs: an update waits for every installed bridge (§4.6).
 */
export const BRIDGE_SCRIPT = `store="\${XDG_CONFIG_HOME:-$HOME/.config}/omac/skills-v2/board-bridge"
found=no
bv=""
for b in "$store"/*/bin/board-bridge; do
  if [ -x "$b" ]; then
    found=yes
    bv=$("$b" --version 2>/dev/null </dev/null | head -n 1)
  fi
done
printf 'board_bridge=%s\\n' "$found"
if [ "$found" = yes ]; then printf 'board_bridge_version=%s\\n' "$bv"; fi
`;

/**
 * Looks for what omac runs need, with the environment herdr-core runs
 * programs with there, and prints one `key=value` line per finding:
 *
 * - `omac-herdr` on the `PATH`, and its version from the `herdr-plugin.toml`
 *   of the checkout its wrapper runs (`ROOT=…`), from its top-level table
 *   only (before the first `[table]`); when that can't be read,
 *   whether its `start` takes `--model` and `--effort`: `start --dry-run
 *   --help`, with no input, must succeed and name both. omac-herdr's own
 *   `--help` only prints a usage line and fails, so `start` is asked; its
 *   options are parsed by argparse in every release, which prints the help
 *   and exits before starting anything, and `--dry-run` keeps one that
 *   didn't from starting a harness. A failing `start --help` counts as too
 *   old. The same help says whether `start` takes `--sandbox-profile`;
 * - whether the `omac` that omac-herdr runs takes `start --profile`, which
 *   omac-herdr passes that option on as: its `start --help` lists it on a line
 *   of its own (`  -profile string`). omac-herdr's wrapper puts three folders
 *   before the `PATH`, so omac is looked for in those first;
 * - `board-bridge` registered with omac: a snapshot of the skill, with its
 *   built binary, in omac's skill store (`omac register board-bridge`).
 */
export const OMAC_SCRIPT = `if o=$(command -v ${OMAC_HERDR} 2>/dev/null); then
  printf 'omac_herdr_path=%s\\n' "$o"
  root=$(sed -n 's/^ROOT="\\(.*\\)"$/\\1/p' "$o" 2>/dev/null | head -n 1)
  v=""
  if [ -n "$root" ] && [ -f "$root/herdr-plugin.toml" ]; then
    v=$(sed -n '/^[[:space:]]*\\[/q; s/^version *= *"\\([^"]*\\)".*/\\1/p' "$root/herdr-plugin.toml" | head -n 1)
  fi
  h=$("$o" start --dry-run --help </dev/null 2>&1) || h=""
  case "$h" in *--sandbox-profile*) echo omac_herdr_sandbox_profile=yes ;; *) echo omac_herdr_sandbox_profile=no ;; esac
  if [ -n "$v" ]; then
    printf 'omac_herdr_version=%s\\n' "$v"
  elif [ -n "$h" ] && printf '%s' "$h" | grep -q -- '--effort' && printf '%s' "$h" | grep -q -- '--model'; then
    echo omac_herdr_options=yes
  else
    echo omac_herdr_options=no
  fi
  if om=$(PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; command -v omac 2>/dev/null); then
    if "$om" start --help </dev/null 2>&1 | grep -Eq '^ {2}--?profile [^ ]'; then
      echo omac_profile=yes
    else
      echo omac_profile=no
    fi
  else
    echo omac=missing
  fi
else
  echo omac_herdr=missing
fi
${BRIDGE_SCRIPT}`;

/** A bridge's `--version` line; one from before the contract prints none and speaks 1 (§4.6). */
function parseBridgeVersion(line: string): { version: string; contract: number } {
  return parseVersionLine(line) ?? { version: "", contract: 1 };
}

/** The contract of the `board-bridge` a check found; `null` when none is installed. */
export function bridgeContract(facts: ReadonlyMap<string, string>): number | null {
  if (facts.get("board_bridge") !== "yes") return null;
  return parseBridgeVersion(facts.get("board_bridge_version") ?? "").contract;
}

/** What the omac check found on a node. */
export interface OmacFacts {
  /** What omac runs lack there, and how to fix it; empty when nothing. */
  problems: string[];
  /** `omac-herdr`'s version, when it could be read. */
  omacHerdrVersion: string | null;
}

/**
 * Reads the omac check's `key=value` lines (from {@link OMAC_SCRIPT}, alone
 * or as part of the node check) into what omac runs lack on `node`.
 * `undefined` when the output holds no omac finding at all.
 */
export function omacFacts(
  node: string,
  facts: ReadonlyMap<string, string>,
  engine: EngineContract = ENGINE_CONTRACT,
): OmacFacts | undefined {
  if (!facts.has("board_bridge")) return undefined;
  const problems: string[] = [];
  const version = facts.get("omac_herdr_version") || null;
  if (facts.get("omac_herdr") === "missing") {
    problems.push(
      `omac-herdr isn't on the PATH herdr-core runs agents with on ${node}; install omac-herdr ${MIN_OMAC_HERDR} or newer there (https://github.com/aron98/omac-herdr) and put ~/.local/bin on that PATH (§7.9)`,
    );
  } else if (
    version !== null
      ? compareVersions(version, MIN_OMAC_HERDR) < 0
      : facts.get("omac_herdr_options") !== "yes"
  ) {
    problems.push(
      `omac-herdr on ${node} is ${version !== null ? `version ${version}` : "too old"}; omac runs need ${MIN_OMAC_HERDR} or newer, the first with --model and --effort: update it there (§7.9)`,
    );
  } else if (facts.get("omac_herdr_sandbox_profile") !== "yes") {
    problems.push(
      `omac-herdr on ${node} has no start --sandbox-profile, without which nothing holds a run to its permission sets: update omac-herdr there to a version that has it (§7.12)`,
    );
  }
  if (facts.get("omac") === "missing") {
    problems.push(
      `omac isn't on the PATH herdr-core runs agents with on ${node}, where omac-herdr looks for it: install it there (§7.9)`,
    );
  } else if (facts.get("omac_herdr") !== "missing" && facts.get("omac_profile") !== "yes") {
    problems.push(
      `omac on ${node} has no start --profile, which omac-herdr needs to hold a run to its permission sets: update omac there to a version that has it (§7.12)`,
    );
  }
  if (facts.get("board_bridge") !== "yes") {
    problems.push(
      `the board-bridge omac skill isn't installed on ${node}; build it there with omac/board-bridge/install/install.sh and run omac register board-bridge (§7.9)`,
    );
  } else {
    const line = facts.get("board_bridge_version") ?? "";
    const bridge = parseBridgeVersion(line);
    const skew = contractSkew(bridge.contract, engine);
    if (skew !== undefined) {
      const named = /\scontract\s/.test(` ${line} `) ? ` ${bridge.version}` : "";
      problems.push(
        `board-bridge${named} on ${node} speaks contract ${bridge.contract}, ${skew === "client_old" ? "older" : "newer"} than the engine ${engine.version} serves (contract ${describeContractRange(engine)}); rebuild it there from a checkout that matches the engine (omac/board-bridge/install/install.sh) (§4.6)`,
      );
    }
  }
  return { problems, omacHerdrVersion: version };
}

/**
 * Checks on `node` what omac runs need (§7.9). Throws an `Error` that says
 * what is missing and how to fix it, so the run fails before it starts;
 * a check that can't run is such a problem too.
 */
export async function requireOmac(runtime: NodeRuntime, node: string): Promise<void> {
  let output: string;
  try {
    const result = await runtime.exec(node, ["sh", "-c", OMAC_SCRIPT, OMAC_CHECK], {
      timeoutSeconds: 30,
    });
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut
        ? "it timed out"
        : (result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`).slice(
            0,
            500,
          );
      throw new Error(`couldn't check node ${node} for the omac sandbox: ${why}`);
    }
    output = result.stdout;
  } catch (error) {
    if (error instanceof RuntimeError) {
      throw new Error(`couldn't check node ${node} for the omac sandbox: ${error.message}`);
    }
    throw error;
  }
  const found = omacFacts(node, parseFacts(output));
  if (found === undefined) {
    const said = output.trim().slice(0, 200);
    throw new Error(
      `couldn't check node ${node} for the omac sandbox: the check printed ${said ? `only: ${said}` : "nothing"}`,
    );
  }
  if (found.problems.length > 0) {
    throw new Error(`the omac sandbox isn't ready on ${node}: ${found.problems.join("; ")}`);
  }
}

/** `key=value` lines; `problem=` lines aren't facts and are left out. */
export function parseFacts(output: string): Map<string, string> {
  const facts = new Map<string, string>();
  for (const line of output.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at);
    if (key !== "problem") facts.set(key, line.slice(at + 1).trim());
  }
  return facts;
}
