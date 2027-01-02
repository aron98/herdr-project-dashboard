/**
 * `board nodes setup --on <host>` (§4.3) against a pretend worker: a
 * temporary home folder whose scripts run in the real `sh`, with a fake
 * `uname` and the real `git` on its PATH. `ssh <host> sh -s` runs the script
 * there; `scp` copies into it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_VERSION } from "@herdr-board/engine";
import { copyFile, fakeProgram } from "../../test/fake-program.ts";
import type { SetupResult } from "./commands/nodes-setup.ts";
import { runningCompiled } from "./compiled.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { Progress } from "./progress.ts";

const FAKE_UNAME = `#!/bin/sh
case "$1" in
  -s) cat "$HOME/.fake/os" ;;
  -m) cat "$HOME/.fake/arch" ;;
esac
`;

let root: string;
let nodeHome: string;
let fakeBin: string;
let home: string;
/** Whether the worker's non-interactive PATH has ~/.local/bin. */
let localBinOnPath: boolean;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "board-setup-"));
  nodeHome = join(root, "worker");
  fakeBin = join(root, "fakebin");
  home = join(root, "laptop");
  await mkdir(join(nodeHome, ".fake"), { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(fakeBin);
  await fakeProgram(join(fakeBin, "uname"), FAKE_UNAME);
  await setNode({ os: "Linux", arch: "aarch64" });
  localBinOnPath = true;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function setNode(facts: { os?: string; arch?: string }): Promise<void> {
  for (const [key, value] of Object.entries(facts)) {
    await writeFile(join(nodeHome, ".fake", key), `${value}\n`);
  }
}

async function gitIdentity(): Promise<void> {
  await writeFile(
    join(nodeHome, ".gitconfig"),
    "[user]\n\tname = Dev\n\temail = dev@example.com\n",
  );
}

/** A pretend board binary that reports `version`. */
async function boardBinary(version: string, extra = ""): Promise<string> {
  const path = join(root, `board-${version}`);
  await fakeProgram(path, `#!/bin/sh\n${extra}echo ${version}\n`);
  return path;
}

const node = (path: string) => join(nodeHome, path);

function cli(
  args: string[],
  json = false,
  compiled = false,
  self: { platform?: string; arch?: string; execPath?: string } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const steps: string[] = [];
  const ran: (readonly string[])[] = [];
  const built: string[][] = [];
  const exec = async (
    argv: readonly string[],
    opts: { input?: string } = {},
  ): Promise<ExecResult> => {
    ran.push(argv);
    if (argv[0] === "scp") {
      const [from, to] = argv.slice(-2) as [string, string];
      expect(to.startsWith("gpu-box:")).toBe(true);
      await copyFile(from, node(to.slice(to.indexOf(":") + 1)));
      return { code: 0, stdout: "", stderr: "" };
    }
    expect(argv).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "gpu-box",
      "sh",
      "-s",
    ]);
    const path = [
      ...(localBinOnPath ? [`${nodeHome}/.local/bin`] : []),
      fakeBin,
      "/usr/bin",
      "/bin",
    ];
    const proc = Bun.spawn(["/bin/sh", "-s"], {
      cwd: nodeHome,
      env: { HOME: nodeHome, PATH: path.join(":"), GIT_CONFIG_NOSYSTEM: "1" },
      stdin: new TextEncoder().encode(opts.input ?? ""),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  };
  const run = () =>
    main([...(json ? ["--json"] : []), "nodes", "setup", "--on", "gpu-box", ...args], {
      home,
      configDir: join(home, ".config/herdr-board"),
      cwd: root,
      env: {},
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      progress: new Progress((t) => steps.push(t)),
      exec,
      compiled,
      ...self,
      // `bun build`, through the real compileBoard: it writes a pretend binary.
      spawnBuild: (argv, options) => {
        built.push(argv);
        expect(options).toMatchObject({ stdout: "pipe", stderr: "pipe" });
        const outfile = (argv.find((a) => a.startsWith("--outfile=")) as string).slice(10);
        return {
          exited: writeFile(outfile, `#!/bin/sh\necho ${ENGINE_VERSION}\n`, { mode: 0o755 }).then(
            () => 0,
          ),
        };
      },
    });
  return { run, out, err, steps, ran, built, text: () => out.join("\n") };
}

describe("board nodes setup --on <host>", () => {
  test("compiles board for the worker's platform, copies it and finds the worker ready", async () => {
    await gitIdentity();
    const t = cli([]);
    expect(await t.run()).toBe(0);
    expect(t.err).toEqual([]);
    expect(t.steps).toEqual([
      "Logging in to gpu-box…",
      `Compiling board ${ENGINE_VERSION} for linux-arm64…`,
      "Making ~/.local/bin on gpu-box…",
      "Copying board to gpu-box…",
      "Trying the new board on gpu-box…",
      "Replacing board on gpu-box…",
      "Checking the PATH and git on gpu-box…",
    ]);
    // Compiled for Linux arm64 from the CLI's entry point, with the engine's version.
    expect(t.built).toHaveLength(1);
    expect(t.built[0]).toContain("--target=bun-linux-arm64");
    expect(t.built[0]?.some((a) => a.endsWith("packages/cli/main.ts"))).toBe(true);
    expect(t.built[0]).toContain(`--define=BOARD_ENGINE_VERSION=${JSON.stringify(ENGINE_VERSION)}`);
    // Installed, executable, and it runs there.
    expect(await readFile(node(".local/bin/board"), "utf8")).toBe(
      `#!/bin/sh\necho ${ENGINE_VERSION}\n`,
    );
    expect((await lstat(node(".local/bin/board"))).mode & 0o111).not.toBe(0);
    expect(t.text()).toContain("gpu-box: linux-arm64");
    expect(t.text()).toContain(`Copied ~/.local/bin/board on gpu-box (version ${ENGINE_VERSION})`);
    expect(t.text()).toContain("finds it on its PATH");
    expect(t.text()).toContain("git on gpu-box has an identity");
    expect(t.text()).toContain("has what agent runs need");
    expect(t.text()).not.toContain("Not ready");
  });

  test("again with the same binary changes nothing; a new one replaces it", async () => {
    await gitIdentity();
    const v1 = await boardBinary("1.0.0");
    expect(await cli(["--bin", v1]).run()).toBe(0);
    const again = cli(["--bin", v1]);
    expect(await again.run()).toBe(0);
    expect(again.text()).toContain(
      "~/.local/bin/board on gpu-box is this binary already (version 1.0.0)",
    );
    expect(again.ran.some((a) => a[0] === "scp")).toBe(false);
    const v2 = await boardBinary("1.1.0");
    const upgrade = cli(["--bin", v2], true);
    expect(await upgrade.run()).toBe(0);
    const result = JSON.parse(upgrade.out.at(-1) as string) as SetupResult;
    expect(result).toEqual({
      node: "gpu-box",
      target: "linux-arm64",
      version: "1.1.0",
      binary: "copied",
      path: `${nodeHome}/.local/bin/board`,
      on_path: true,
      git_identity: true,
      warnings: [],
    });
    expect(upgrade.built).toEqual([]);
  });

  test("a binary that doesn't run there is refused, and the installed one kept", async () => {
    const good = await boardBinary("1.0.0");
    expect(await cli(["--bin", good]).run()).toBe(0);
    const broken = await boardBinary("2.0.0", "echo 'exec format error' >&2; exit 126\n");
    const t = cli(["--bin", broken]);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain("doesn't run on gpu-box (linux-arm64): exec format error");
    expect(await readFile(node(".local/bin/board"), "utf8")).toContain("echo 1.0.0");
    expect(await Bun.file(node(".local/bin/board.new")).exists()).toBe(false);
  });

  test("reports a PATH without ~/.local/bin and a git without identity, with the fixes", async () => {
    localBinOnPath = false;
    const t = cli(["--bin", await boardBinary("1.0.0")], true);
    expect(await t.run()).toBe(0);
    const result = JSON.parse(t.out.at(-1) as string) as SetupResult;
    expect(result).toMatchObject({ path: null, on_path: false, git_identity: false });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain(
      "~/.local/bin isn't on the PATH of a non-interactive shell",
    );
    expect(result.warnings[1]).toContain('git_author = "Name <email>"');
    // Nothing else is printed with --json.
    expect(t.out).toHaveLength(1);
  });

  test("a worker of a platform without a build is refused before anything is copied", async () => {
    await setNode({ os: "FreeBSD", arch: "amd64" });
    const t = cli([]);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain("no board build for gpu-box (FreeBSD amd64)");
    expect(t.built).toEqual([]);
    expect(t.ran.some((a) => a[0] === "scp")).toBe(false);
  });

  test("a compiled board for another platform without --bin says to give one, and compiles nothing", async () => {
    const t = cli([], false, true, { platform: "darwin", arch: "arm64" });
    expect(await t.run()).toBe(1);
    const said = t.err.join("\n");
    expect(said).toContain("this board is a compiled binary for darwin-arm64");
    expect(said).toContain("--bin");
    expect(said).toContain("board-linux-arm64");
    expect(t.built).toEqual([]);
    expect(t.ran.some((a) => a[0] === "scp")).toBe(false);
    // With --bin it works as from a checkout.
    expect(
      await cli(["--bin", await boardBinary("1.0.0")], false, true, {
        platform: "darwin",
        arch: "arm64",
      }).run(),
    ).toBe(0);
  });

  test("a compiled board copies itself to a worker of its own platform", async () => {
    const self = await boardBinary("2.0.0");
    const t = cli([], false, true, { platform: "linux", arch: "arm64", execPath: self });
    expect(await t.run()).toBe(0);
    expect(t.built).toEqual([]);
    expect(t.text()).toContain("Copying this board (linux-arm64)");
    expect(await readFile(node(".local/bin/board"), "utf8")).toBe(await readFile(self, "utf8"));
  });

  test("from a checkout, board isn't a compiled binary", () => {
    expect(runningCompiled()).toBe(false);
  });

  test("needs --on, and refuses a host that reads as an ssh option", async () => {
    const missing = await main(["nodes", "setup"], {
      home,
      env: {},
      out: () => {},
      err: () => {},
    });
    expect(missing).toBe(2);
    const err: string[] = [];
    const option = await main(["nodes", "setup", "--on", "-oProxyCommand=x"], {
      home,
      env: {},
      out: () => {},
      err: (t) => err.push(t),
    });
    expect(option).toBe(2);
    expect(err.join("\n")).toContain("isn't a node");
  });

  test("--help prints the usage without touching the worker", async () => {
    const out: string[] = [];
    const ran: unknown[] = [];
    const code = await main(["nodes", "setup", "--help"], {
      home,
      env: {},
      out: (t) => out.push(t),
      err: () => {},
      exec: async (argv) => {
        ran.push(argv);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Usage: board nodes setup --on <host>");
    expect(ran).toEqual([]);
  });
});
