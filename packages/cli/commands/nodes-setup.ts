/**
 * `board nodes setup --on <host>` (§4.3): gets a worker ready for agent runs
 * over SSH. Every agent needs `board` on the worker (`board submit`,
 * `board review submit`, `board draft submit`, `board ticket new
 * --discovered-from`), and git there needs an identity for its commits.
 *
 * 1. Asks the worker what it is (OS and CPU) and what `board` it has.
 * 2. Copies a `board` built for its platform to `~/.local/bin/board`, unless
 *    the same binary is there already; a new one is tried (`--version`)
 *    before it replaces the old.
 * 3. Checks what runs need besides: that a non-interactive shell there finds
 *    this `board` on its `PATH`, and that git has `user.name` and
 *    `user.email`. It reports what is missing and how to fix it; it changes
 *    neither.
 *
 * The engine's node check is the judge: it looks with the environment
 * herdr-core runs agents with, and holds runs back until the worker is
 * ready (§4.3). Running it again with nothing changed changes nothing.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { versionOfOutput } from "@herdr-board/core";
import { ENGINE_VERSION } from "@herdr-board/engine";
import type { BuildOptions } from "@herdr-board/engine/build";
import { expandHome } from "@herdr-board/engine/main";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError } from "../client.ts";
import type { CliContext } from "../context.ts";
import { execFor, progressFor } from "../progress.ts";
import {
  checkNodeName,
  type EngineTarget,
  Node,
  sayFor,
  targetFor,
  why,
} from "./engine-install.ts";
import { spawnExec } from "./nodes.ts";

export const SETUP_USAGE = `Usage: board nodes setup --on <host> [--bin <path>]

Gets a worker ready for agent runs (spec §4.3): copies a board CLI built for
the worker's platform to ~/.local/bin/board there over SSH, tries it there
before it replaces an installed one, and checks that a non-interactive shell
there finds it on its PATH and that git there has an identity (user.name and
user.email). It says how to fix what is missing. The engine's node check
then reports the worker ready; until then no run starts there.

--on    The worker, as ssh reaches it from here (a host, user@host or a Host
        from ~/.ssh/config, such as one board nodes connect added); it must
        log in with a key.
--bin   The board binary for the worker's platform (from bun run
        build:binaries or a release); default: compiled from this checkout,
        or this board itself when it is a compiled one for the same platform.`;

/** Where `board` goes on the worker, from its home folder. */
export const BOARD_BIN = ".local/bin/board";

const PROBE = `echo "home=$HOME"
echo "os=$(uname -s)"
echo "arch=$(uname -m)"
f="$HOME/${BOARD_BIN}"
if [ -f "$f" ]; then
  echo "board_sha256=$( (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d' ' -f1)"
fi
`;

/** What runs need besides the binary, as a non-interactive shell there sees it. */
const CHECK = `echo "path_board=$(command -v board 2>/dev/null || true)"
echo "git_name=$(git config --get user.name 2>/dev/null || true)"
echo "git_email=$(git config --get user.email 2>/dev/null || true)"
`;

/** What `board nodes setup` found and did, as `--json` prints it. */
export interface SetupResult {
  node: string;
  target: EngineTarget;
  version: string;
  /** `copied`: a new or different binary went in; `unchanged`: the same one was there. */
  binary: "copied" | "unchanged";
  /** Where a non-interactive shell there finds `board`; `null` when it doesn't. */
  path: string | null;
  /** Whether that is the one this command installed. */
  on_path: boolean;
  git_identity: boolean;
  /** What still stands between the worker and agent runs, and how to fix it. */
  warnings: string[];
}

export async function nodesSetup(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { on: "string", bin: "path" });
  positionals(args, [], SETUP_USAGE);
  const name = args.strings.get("on");
  if (!name) throw new UsageError(`nodes setup needs --on <host>\n\n${SETUP_USAGE}`);
  checkNodeName(name, "--on");
  const say = sayFor(context);
  const node = new Node(name, execFor(context, spawnExec));

  // 1. What the worker is.
  const facts = await probe(node);
  const target = targetFor(facts.get("os") ?? "", facts.get("arch") ?? "");
  if (!target) {
    throw new CliError(
      `no board build for ${name} (${facts.get("os")} ${facts.get("arch")}): ` +
        "board is built for Linux x64, Linux arm64 and macOS arm64",
    );
  }
  say(`${name}: ${target}`);

  // 2. The binary.
  const given = args.strings.get("bin");
  let outdir: string | undefined;
  let result: { version: string; copied: boolean };
  try {
    let bin: string;
    if (given !== undefined) {
      bin = resolve(context.cwd, expandHome(given, context.home));
    } else {
      if (context.compiled ?? runningCompiled()) {
        // A compiled board runs on its own platform: it is what that worker needs.
        if (localTarget(context) !== target) {
          throw new CliError(
            `this board is a compiled binary for ${localTarget(context) ?? "another platform"}, so it can't make board for ${name} (${target}); ` +
              `give it one with --bin: the board-${target} binary of a release, or one from bun run build:binaries`,
          );
        }
        bin = selfPath(context);
        say(`Copying this board (${target}) …`);
      } else {
        const into = await mkdtemp(join(tmpdir(), "board-cli-"));
        outdir = into;
        bin = await progressFor(context).step(
          `Compiling board ${ENGINE_VERSION} for ${target}`,
          () => compileBoard(target, into, context.spawnBuild),
          { usualMs: 120_000, waitingFor: "bun build" },
        );
      }
    }
    result = await installBoard(node, facts.get("board_sha256") ?? "", target, bin, say);
  } finally {
    if (outdir) await rm(outdir, { recursive: true, force: true });
  }

  // 3. What else runs need.
  const home = facts.get("home") as string;
  const installed = `${home}/${BOARD_BIN}`;
  const found = lines(await node.sh(CHECK, "checking the PATH and git"));
  const path = found.get("path_board") || null;
  const gitIdentity = Boolean(found.get("git_name") && found.get("git_email"));
  const warnings: string[] = [];
  if (path === installed) {
    say(`A non-interactive shell on ${name} finds it on its PATH.`);
  } else if (path !== null) {
    warnings.push(
      `the PATH on ${name} finds ${path} before ~/${BOARD_BIN}: remove it, or put ~/.local/bin first on the PATH herdr-core runs agents with there`,
    );
  } else {
    warnings.push(
      `~/.local/bin isn't on the PATH of a non-interactive shell on ${name}: add it to the PATH herdr-core runs agents with there (and restart its server), or link board into a folder on it (for example: sudo ln -s ${installed} /usr/local/bin/board)`,
    );
  }
  if (gitIdentity) {
    say(`git on ${name} has an identity.`);
  } else {
    warnings.push(
      `git on ${name} has no identity, so its agents' commits would fail: set user.name and user.email there (git config --global), or give the node one in the engine's config: [nodes.<name>] git_author = "Name <email>"`,
    );
  }
  for (const warning of warnings) say(`Not ready yet: ${warning}`);
  say(
    warnings.length === 0
      ? `${name} has what agent runs need; the engine's node check confirms it (board engine status).`
      : `The engine holds runs back from ${name} until its node check finds it ready (board engine status).`,
  );
  if (context.json) {
    const summary: SetupResult = {
      node: name,
      target,
      version: result.version,
      binary: result.copied ? "copied" : "unchanged",
      path,
      on_path: path === installed,
      git_identity: gitIdentity,
      warnings,
    };
    context.out(JSON.stringify(summary));
  }
  return 0;
}

async function probe(node: Node): Promise<Map<string, string>> {
  const result = await node.run(PROBE, { step: `Logging in to ${node.name}` });
  if (result.code !== 0) {
    throw new CliError(
      `can't run commands on ${node.name} over SSH: ${why(result)}\n` +
        `board nodes setup logs in with a key (for example: ssh-copy-id ${node.name}).`,
    );
  }
  const facts = lines(result.stdout);
  if (!facts.get("home")?.startsWith("/"))
    throw new CliError(`${node.name} didn't say its home folder`);
  return facts;
}

/**
 * Copies `bin` to the worker unless the same binary is there, trying it
 * there before it replaces the old one. Returns its version.
 */
async function installBoard(
  node: Node,
  installedSha256: string,
  target: EngineTarget,
  bin: string,
  say: (text: string) => void,
): Promise<{ version: string; copied: boolean }> {
  const sha256 = createHash("sha256")
    .update(await readFile(bin))
    .digest("hex");
  if (sha256 === installedSha256) {
    const version = versionOfOutput(
      await node.sh(`"$HOME/${BOARD_BIN}" --version\n`, "running board"),
    );
    say(`~/${BOARD_BIN} on ${node.name} is this binary already (version ${version})`);
    return { version, copied: false };
  }
  await node.sh(
    `mkdir -p "$HOME/.local/bin"\nrm -f "$HOME/${BOARD_BIN}.new"\n`,
    "making ~/.local/bin",
  );
  await node.copy(bin, `${BOARD_BIN}.new`, `Copying board to ${node.name}`);
  // Tried before it replaces the old: a binary for another platform fails here.
  const tried = await node.run(
    `chmod 755 "$HOME/${BOARD_BIN}.new"\n"$HOME/${BOARD_BIN}.new" --version\n`,
    { step: `Trying the new board on ${node.name}` },
  );
  if (tried.code !== 0) {
    await node.run(`rm -f "$HOME/${BOARD_BIN}.new"\n`);
    throw new CliError(`${bin} doesn't run on ${node.name} (${target}): ${why(tried)}`);
  }
  const version = versionOfOutput(tried.stdout);
  await node.sh(`mv -f "$HOME/${BOARD_BIN}.new" "$HOME/${BOARD_BIN}"\n`, "replacing board");
  say(
    `${installedSha256 ? "Replaced" : "Copied"} ~/${BOARD_BIN} on ${node.name} (version ${version})`,
  );
  return { version, copied: true };
}

/** The platform this board runs on, as `targetFor` names it; `undefined` for one board isn't built for. */
export function localTarget(context: CliContext): EngineTarget | undefined {
  const platform = context.platform ?? process.platform;
  const arch = context.arch ?? process.arch;
  return targetFor(
    platform === "darwin" ? "Darwin" : platform === "linux" ? "Linux" : platform,
    arch === "x64" ? "x86_64" : arch,
  );
}

/** This board's own binary, when it is a compiled one. */
export function selfPath(context: CliContext): string {
  return context.execPath ?? process.execPath;
}

/**
 * Whether this process is a compiled Bun binary: its modules are then in
 * Bun's embedded file system (`/$bunfs/…`, or `B:/~BUN/…` on Windows), and
 * `process.execPath` is that binary, not Bun.
 */
export function runningCompiled(): boolean {
  const path = import.meta.path.replaceAll("\\", "/");
  return path.startsWith("/$bunfs/") || path.includes("/~BUN/");
}

/**
 * Compiles the board CLI for `target` into `outdir` (packages/engine/build.ts);
 * `bun build`'s own output is kept, not printed: the step's spinner owns the
 * terminal, and stdout stays the answer (`--json`). A failed build shows it
 * in its error.
 */
export async function compileBoard(
  target: EngineTarget,
  outdir: string,
  spawn?: BuildOptions["spawn"],
): Promise<string> {
  const { build } = await import("@herdr-board/engine/build");
  const [path] = await build({
    version: ENGINE_VERSION,
    targets: [target],
    programs: ["board"],
    outdir,
    progress: "capture",
    ...(spawn ? { spawn } : {}),
  });
  if (!path) throw new CliError(`compiling board for ${target} gave no binary`);
  return path;
}

/** `key=value` lines as a map. */
function lines(text: string): Map<string, string> {
  const facts = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) facts.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  return facts;
}
