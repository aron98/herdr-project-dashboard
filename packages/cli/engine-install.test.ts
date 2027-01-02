/**
 * `board engine install --on <node>` (§4.5) against a pretend node: a
 * temporary home folder whose scripts run in the real `sh`, with fake
 * `hc`, `uname`, `loginctl` and `systemctl` on its PATH. `ssh <node> sh -s`
 * runs the script there; `scp` copies into it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseGlobalConfig } from "@herdr-board/core";
import { copyFile, fakeProgram } from "../../test/fake-program.ts";
import { clientUrl, startScript, targetFor } from "./commands/engine-install.ts";
import type { ExecResult } from "./context.ts";
import { main } from "./main.ts";
import { Progress } from "./progress.ts";

const FAKE_HC = `#!/bin/sh
d="$HOME/.hc"; mkdir -p "$d"
echo "$*" >> "$d/log"
case "$1" in
  --version) echo "hc 0.1.22" ;;
  keep) exit 0 ;;
  kill)
    if [ "$2" = board-engine ] && [ -f "$d/engine" ]; then rm -f "$d/engine"; exit 0; fi
    exit 1 ;;
  rm) exit 0 ;;
  run)
    for a; do bin="$a"; done
    if [ -f "$d/engine" ]; then echo "the name board-engine is taken" >&2; exit 1; fi
    if grep -q BROKEN "$bin"; then echo "board-engine: bind refused" > "$d/output"; exit 0; fi
    if grep -q SLOW "$bin"; then echo 0.0.0 > "$d/engine"; echo "opening the data folder" > "$d/output"; exit 0; fi
    "$bin" --version > "$d/engine" || exit 1
    mkdir -p "$HOME/.config/herdr-board"
    [ -f "$HOME/.config/herdr-board/token" ] || echo "human-token-1" > "$HOME/.config/herdr-board/token"
    echo "board-engine $(cat "$d/engine") listening on http://100.64.0.5:7317/" > "$d/output"
    echo '{"address":"t9"}' ;;
  ls)
    if [ -f "$d/engine" ]; then s=live; else s=finished; fi
    echo "{\\"terminals\\":[{\\"address\\":\\"t5\\",\\"state\\":\\"live\\"},{\\"address\\":\\"t9\\",\\"name\\":\\"board-engine\\",\\"state\\":\\"$s\\"}]}" ;;
  read) cat "$d/output" 2>/dev/null ;;
esac
`;
const FAKE_UNAME = `#!/bin/sh
case "$1" in
  -s) cat "$HOME/.fake/os" ;;
  -m) cat "$HOME/.fake/arch" ;;
esac
`;
const FAKE_LOGINCTL = `#!/bin/sh
cat "$HOME/.fake/linger" 2>/dev/null || echo no
`;
const FAKE_SYSTEMCTL = `#!/bin/sh
echo "$*" >> "$HOME/.fake/systemctl"
`;

let root: string;
let nodeHome: string;
let fakeBin: string;
let home: string;
let configDir: string;
/** Where this machine reaches the pretend engine. */
let engineAt: string;

beforeEach(async () => {
  engineAt = "http://100.64.0.5:7317";
  root = await mkdtemp(join(tmpdir(), "board-install-"));
  nodeHome = join(root, "node");
  fakeBin = join(root, "fakebin");
  home = join(root, "laptop");
  configDir = join(home, ".config/herdr-board");
  await mkdir(join(nodeHome, ".fake"), { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(fakeBin);
  const fakes = {
    hc: FAKE_HC,
    uname: FAKE_UNAME,
    loginctl: FAKE_LOGINCTL,
    systemctl: FAKE_SYSTEMCTL,
  };
  for (const [name, text] of Object.entries(fakes)) {
    await fakeProgram(join(fakeBin, name), text);
  }
  await setNode({ os: "Linux", arch: "x86_64", linger: "yes" });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function setNode(facts: { os?: string; arch?: string; linger?: string }): Promise<void> {
  for (const [key, value] of Object.entries(facts)) {
    await writeFile(join(nodeHome, ".fake", key), `${value}\n`);
  }
}

/** A pretend engine binary that reports `version`. */
async function engineBinary(version: string, extra = ""): Promise<string> {
  const path = join(root, `board-engine-${version}`);
  await fakeProgram(path, `#!/bin/sh\n${extra}echo ${version}\n`);
  return path;
}

const node = (path: string) => join(nodeHome, path);
const hcLog = async () => (await readFile(node(".hc/log"), "utf8").catch(() => "")).trim();

function cli(
  args: string[],
  fetchOverride?: typeof fetch,
  progressOverride?: Progress,
  /** The answer to a yes/no question; `undefined` as without a terminal. */
  answer?: boolean,
  /** How long the engine gets to answer; short for one that never will. */
  startTimeoutMs = 2_000,
  /** Pretend this board is a compiled binary. */
  compiled = false,
) {
  const asked: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  /** The progress lines, each step's before it starts. */
  const steps: string[] = [];
  const ran: { argv: readonly string[]; input?: string }[] = [];
  const built: string[] = [];
  const outdirs: string[] = [];
  const builds: { argv: string[]; stdout: "inherit" | 2 | "pipe" }[] = [];
  const exec = async (
    argv: readonly string[],
    opts: { input?: string } = {},
  ): Promise<ExecResult> => {
    ran.push({ argv, ...(opts.input !== undefined ? { input: opts.input } : {}) });
    if (argv[0] === "scp") {
      const [from, to] = argv.slice(-2) as [string, string];
      const target = node(to.slice(to.indexOf(":") + 1));
      await copyFile(from, target);
      return { code: 0, stdout: "", stderr: "" };
    }
    expect(argv.slice(0, 5)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]);
    expect(argv.slice(5)).toEqual(["homelab", "sh", "-s"]);
    const proc = Bun.spawn(["/bin/sh", "-s"], {
      cwd: nodeHome,
      env: {
        HOME: nodeHome,
        PATH: `${fakeBin}:/usr/bin:/bin`,
      },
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
  // The engine answers when the pretend hc says it runs, with the node's token.
  const fetcher = (async (url: string, init?: RequestInit) => {
    expect(url).toBe(`${engineAt}/v1/health`);
    const version = await readFile(node(".hc/engine"), "utf8").catch(() => null);
    if (version === null) throw new TypeError("connection refused");
    const token = (await readFile(node(".config/herdr-board/token"), "utf8")).trim();
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== `Bearer ${token}`) {
      return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    }
    return Response.json({ status: "ok", version: version.trim() });
  }) as unknown as typeof fetch;
  const run = () =>
    main(["engine", "install", "--on", "homelab", ...args], {
      home,
      configDir,
      cwd: root,
      env: {},
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      progress: progressOverride ?? new Progress((t) => steps.push(t)),
      exec,
      ask: async (question) => {
        asked.push(question);
        return answer;
      },
      fetch: fetcher,
      startTimeoutMs,
      compiled,
      startPollMs: 10,
      ...(fetchOverride ? { fetch: fetchOverride } : {}),
      // `bun build`, through the real compileEngine: it writes the binary and
      // prints its progress where it is told: the CLI's stdout when inherited,
      // its stderr for 2, and a pipe the caller reads when captured.
      spawnBuild: (argv, options) => {
        const arg = (name: string) =>
          (argv.find((a) => a.startsWith(`--${name}=`)) as string).slice(name.length + 3);
        const target = arg("target").replace(/^bun-/, "");
        const outfile = arg("outfile");
        built.push(target);
        outdirs.push(dirname(outfile));
        builds.push({ argv, stdout: options.stdout });
        const progress = `[12ms] bundle 1 modules\n[34ms] compile ${outfile} ${target}`;
        if (options.stdout === "inherit") out.push(progress);
        else if (options.stdout === 2) err.push(progress);
        return {
          exited: writeFile(outfile, "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 }).then(() => 0),
          ...(options.stdout === "pipe" ? { stdout: new Response(progress).body } : {}),
        };
      },
    });
  return { run, out, err, asked, steps, ran, built, outdirs, builds, text: () => out.join("\n") };
}

/** Every file on the node, with what it holds (a link: where it leads). */
async function nodeFiles(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(nodeHome, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) files[path] = `-> ${await readlink(path)}`;
    else files[path] = entry.isDirectory() ? "" : await readFile(path, "utf8");
  }
  return files;
}

describe("board engine install --on <node>, an engine reached through a tunnel", () => {
  const CONFIG = ".config/herdr-board/config.toml";
  const TUNNEL = "http://127.0.0.1:7400";
  const bind = ["--bind", "127.0.0.1:7317"];

  /** Installs version 1.0.0 with --url, as `board setup` does for a tunnel. */
  async function installed(): Promise<void> {
    engineAt = TUNNEL;
    const first = cli(["--bin", await engineBinary("1.0.0"), ...bind, "--url", TUNNEL]);
    expect(await first.run()).toBe(0);
  }

  test("installing again without --url uses client.toml's address and restarts the engine", async () => {
    await installed();
    const client = await readFile(join(configDir, "client.toml"), "utf8");
    const t = cli(["--bin", await engineBinary("1.1.0"), "--update", "off", "--json"]);
    expect(await t.run()).toBe(0);
    expect(JSON.parse(t.out[0] as string)).toMatchObject({
      version: "1.1.0",
      binary: "replaced",
      engine: "restarted",
      url: TUNNEL,
      client_config: "kept",
    });
    expect(await readFile(node(".hc/engine"), "utf8")).toBe("1.1.0\n");
    expect(await readFile(join(configDir, "client.toml"), "utf8")).toBe(client);

    const again = cli(["--bin", await engineBinary("1.1.0")]);
    expect(await again.run()).toBe(0);
    expect(again.text()).toContain(
      `The engine on homelab is reached at ${TUNNEL}, as ${join(configDir, "client.toml")} says`,
    );
  });

  test("--url and the config's public_url still win", async () => {
    await installed();
    const bin = await engineBinary("1.1.0");
    engineAt = "http://127.0.0.1:7500";
    expect(await cli(["--bin", bin, "--url", engineAt]).run()).toBe(0);
    engineAt = "https://homelab.tailnet.example";
    await writeFile(node(CONFIG), `bind = "127.0.0.1:7317"\npublic_url = "${engineAt}"\n`);
    const t = cli(["--bin", bin]);
    expect(await t.run()).toBe(0);
    expect(t.text()).not.toContain("as ");
    expect(await readFile(join(configDir, "client.toml"), "utf8")).toContain(engineAt);
  });

  test.each([
    ["another node", "# Written by board engine install --on gpu-box (spec §4.5, §12.4).\n"],
    ["no node (made by hand)", ""],
  ])("a client.toml for %s: refused, and nothing on the node changes", async (_, header) => {
    await installed();
    // No channel yet, so --update would write the config too.
    await writeFile(node(CONFIG), 'bind = "127.0.0.1:7317"\n');
    await writeFile(node(".local/bin/board-engine-start"), "#!/bin/sh\n# an older one\n");
    await writeFile(join(configDir, "client.toml"), `${header}url = "${TUNNEL}"\n`);
    const before = await nodeFiles();
    const t = cli(["--bin", await engineBinary("1.1.0"), "--update", "stable"]);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain("name its address from here with --url");
    expect(await nodeFiles()).toEqual(before);
  });

  test("every refused address leaves a new node as it was, and asks and compiles nothing", async () => {
    const before = await nodeFiles();
    for (const args of [
      bind,
      ["--bind", "8.8.8.8:7317"],
      ["--bind", "100.64.0.5:7317", "--url", "http://homelab:7317/board"],
      [],
    ]) {
      const t = cli(args, undefined, undefined, true);
      expect(await t.run()).toBe(1);
      expect(t.asked).toEqual([]);
      expect(t.built).toEqual([]);
      expect(await nodeFiles()).toEqual(before);
    }
  });
});

describe("board engine install from a compiled board", () => {
  test("without --bin: says which binary to give, and changes nothing on the node", async () => {
    await setNode({ arch: "aarch64" });
    const before = await nodeFiles();
    const t = cli(["--bind", "100.64.0.5:7317"], undefined, undefined, true, 2_000, true);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain(
      "give it one with --bin: the board-engine-linux-arm64 binary of a release",
    );
    expect(t.asked).toEqual([]);
    expect(t.built).toEqual([]);
    expect(await nodeFiles()).toEqual(before);
  });

  test("with --bin it installs", async () => {
    const args = ["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"];
    expect(await cli(args, undefined, undefined, undefined, 2_000, true).run()).toBe(0);
  });
});

describe("board engine install --on <node>", () => {
  test("copies the binary, creates the config, starts the engine and makes this machine its client", async () => {
    const bin = await engineBinary("1.2.3");
    const t = cli(["--bin", bin, "--bind", "100.64.0.5:7317"]);
    expect(await t.run()).toBe(0);
    expect(t.err).toEqual([]);
    // Each step that can take long names itself, and its machine, before it starts.
    expect(t.steps).toEqual([
      "Logging in to homelab…",
      "Making ~/.local/bin on homelab…",
      "Copying board-engine to homelab…",
      "Trying the new board-engine on homelab…",
      "Replacing the engine binary on homelab…",
      "Creating ~/.config/herdr-board/config.toml on homelab…",
      "Writing the start script and startup entry on homelab…",
      "Reading the engine's token on homelab…",
      "Starting board-engine on homelab…",
      "Waiting for board-engine on homelab to answer at http://100.64.0.5:7317…",
    ]);

    // The binary, executable, where the start script runs it.
    expect(await readFile(node(".local/bin/board-engine"), "utf8")).toBe(
      await readFile(bin, "utf8"),
    );
    expect((await lstat(node(".local/bin/board-engine"))).mode & 0o111).not.toBe(0);
    expect(await readFile(node(".config/herdr-board/config.toml"), "utf8")).toContain(
      'bind = "100.64.0.5:7317"',
    );
    // Started as a kept terminal without a parent, labelled as `board engine start` does.
    expect(await hcLog()).toContain(
      `run --bg --keep --no-parent --name board-engine --label board.engine=1 --cwd ${nodeHome} -- env BOARD_ENGINE_UPDATE_RULES=1 ${nodeHome}/.local/bin/board-engine`,
    );
    // The startup entry: a systemd user unit, enabled, running the start script.
    const unit = await readFile(node(".config/systemd/user/board-engine.service"), "utf8");
    expect(unit).toContain("ExecStart=/bin/sh %h/.local/bin/board-engine-start");
    expect(unit).toContain("WantedBy=default.target");
    expect(
      await readlink(node(".config/systemd/user/default.target.wants/board-engine.service")),
    ).toBe("../board-engine.service");
    expect(await readFile(node(".local/bin/board-engine-start"), "utf8")).toBe(
      startScript(join(fakeBin, "hc")),
    );

    // The token, printed once and kept here; client.toml points at the node.
    expect(t.text()).toContain("Human token (shown once");
    expect(t.text()).toContain("human-token-1");
    expect(await readFile(join(configDir, "homelab.token"), "utf8")).toBe("human-token-1\n");
    expect((await lstat(join(configDir, "homelab.token"))).mode & 0o777).toBe(0o600);
    const client = await readFile(join(configDir, "client.toml"), "utf8");
    expect(client).toContain('url = "http://100.64.0.5:7317"');
    expect(client).toContain('token_file = "~/.config/herdr-board/homelab.token"');
  });

  test("installing twice changes nothing: no copy, no restart, no token shown", async () => {
    const bin = await engineBinary("1.2.3");
    expect(await cli(["--bin", bin, "--bind", "100.64.0.5:7317"]).run()).toBe(0);
    const config = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    const log = await hcLog();
    const client = await readFile(join(configDir, "client.toml"), "utf8");

    const again = cli(["--bin", bin]);
    expect(await again.run()).toBe(0);
    expect(again.ran.some((r) => r.argv[0] === "scp")).toBe(false);
    expect(await hcLog()).toBe(log);
    expect(again.text()).toContain("board-engine 1.2.3 is running on homelab");
    // Asking the running engine its version is a step before the start is decided.
    expect(again.steps).toContain(
      "Asking the engine at http://100.64.0.5:7317 which version runs…",
    );
    expect(again.text()).not.toContain("human-token-1");
    expect(await readFile(node(".config/herdr-board/config.toml"), "utf8")).toBe(config);
    expect(await readFile(join(configDir, "client.toml"), "utf8")).toBe(client);
    expect(again.text()).toContain("Kept");
  });

  test("an engine an older start script started is restarted by the new one (§4.6)", async () => {
    const bin = await engineBinary("1.2.3");
    expect(await cli(["--bin", bin, "--bind", "100.64.0.5:7317"]).run()).toBe(0);
    await writeFile(node(".local/bin/board-engine-start"), "#!/bin/sh\n# an older one\n");
    const t = cli(["--bin", bin, "--json"]);
    expect(await t.run()).toBe(0);
    expect(JSON.parse(t.out.at(-1) as string)).toMatchObject({
      binary: "unchanged",
      engine: "restarted",
    });
  });

  test("an upgrade replaces the binary and restarts only the engine's terminal", async () => {
    expect(
      await cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]).run(),
    ).toBe(0);
    const before = await hcLog();
    const t = cli(["--bin", await engineBinary("1.3.0"), "--json"]);
    expect(await t.run()).toBe(0);
    const report = JSON.parse(t.out.at(-1) as string);
    expect(report).toMatchObject({
      version: "1.3.0",
      binary: "replaced",
      config: "kept",
      engine: "restarted",
      token: null,
    });
    expect((await readFile(node(".hc/engine"), "utf8")).trim()).toBe("1.3.0");
    // Agent runs are other terminals: nothing but board-engine is kept off, killed or removed.
    const commands = (await hcLog()).slice(before.length).trim().split("\n");
    expect(commands.slice(0, 6)).toEqual([
      // The start script of an update that is still under way (§4.6).
      "keep board-update --off",
      "kill board-update",
      "rm board-update",
      "keep board-engine --off",
      "kill board-engine",
      "rm board-engine",
    ]);
    expect(
      commands.filter(
        (c) => /^(kill|rm|keep|send|keys) /.test(c) && !/ board-(engine|update)\b/.test(c),
      ),
    ).toEqual([]);
  });

  test("a binary that doesn't run on the node leaves the installed one alone", async () => {
    expect(
      await cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]).run(),
    ).toBe(0);
    const t = cli([
      "--bin",
      await engineBinary("9.9.9", "echo 'exec format error' >&2; exit 126\n"),
    ]);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain("doesn't run on homelab (linux-x64)");
    expect(t.err.join("\n")).toContain("exec format error");
    expect(await readFile(node(".local/bin/board-engine"), "utf8")).toContain("1.2.3");
    expect((await readFile(node(".hc/engine"), "utf8")).trim()).toBe("1.2.3");
  });

  test("an engine that ends at start-up reports its output", async () => {
    const t = cli([
      "--bin",
      await engineBinary("1.2.3", "# BROKEN\n"),
      "--bind",
      "100.64.0.5:7317",
    ]);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain(
      "board-engine on homelab ended:\nboard-engine: bind refused",
    );
  });

  test("compiles the engine for the node's platform without --bin", async () => {
    await setNode({ arch: "aarch64" });
    const t = cli(["--bind", "100.64.0.5:7317"]);
    expect(await t.run()).toBe(0);
    expect(t.built).toEqual(["linux-arm64"]);
  });

  test("removes the engine it compiled once it is on the node, and --json stays one answer", async () => {
    const t = cli(["--bind", "100.64.0.5:7317", "--json"]);
    expect(await t.run()).toBe(0);
    expect(t.outdirs).toHaveLength(1);
    expect(await lstat(t.outdirs[0] as string).catch(() => null)).toBeNull();
    expect(await readFile(node(".local/bin/board-engine"), "utf8")).toContain("0.0.0");
    // compileEngine keeps `bun build`'s output, so it is on neither stdout nor stderr.
    expect(t.builds.map((b) => b.stdout)).toEqual(["pipe"]);
    expect(t.builds[0]?.argv).toContain("--target=bun-linux-x64");
    expect(t.err.join("\n")).not.toContain("compile ");
    expect(t.steps).toContain("Compiling board-engine 0.0.0 for linux-x64…");
    expect(t.out).toHaveLength(1);
    expect(JSON.parse(t.out[0] as string)).toMatchObject({ version: "0.0.0", binary: "copied" });
  });

  test("bun build writes nothing under the compile step's spinner", async () => {
    const screen: string[] = [];
    const progress = new Progress(() => {}, { write: (text) => screen.push(text) }, 5);
    const t = cli(["--bind", "100.64.0.5:7317"], undefined, progress);
    expect(await t.run()).toBe(0);
    const drawn = screen.join("");
    expect(drawn).toContain("Compiling board-engine 0.0.0 for linux-x64… ");
    // Neither of `bun build`'s lines reaches the terminal the spinner owns.
    expect(drawn).not.toContain("bundle 1 modules");
    expect(drawn).not.toContain("compile ");
    expect(t.err.join("\n")).not.toContain("bundle");
    expect(t.out.join("\n")).not.toContain("bundle");
  });

  test("removes the engine it compiled when the node refuses it", async () => {
    await setNode({ arch: "aarch64" });
    const t = cli(["--bind", "100.64.0.5:7317"]);
    // The node can't run what was compiled.
    t.run = ((run) => async () => {
      await fakeProgram(join(fakeBin, "chmod"), "#!/bin/sh\nexit 1\n");
      return run();
    })(t.run);
    expect(await t.run()).toBe(1);
    expect(await lstat(t.outdirs[0] as string).catch(() => null)).toBeNull();
  });

  test("an existing token file with looser permissions is made the user's alone", async () => {
    const bin = await engineBinary("1.2.3");
    expect(await cli(["--bin", bin, "--bind", "100.64.0.5:7317"]).run()).toBe(0);
    const tokenPath = join(configDir, "homelab.token");
    // The same token, so it isn't written again; then another one, so it is.
    for (const text of ["human-token-1\n", "an-old-token\n"]) {
      await writeFile(tokenPath, text);
      await chmod(tokenPath, 0o644);
      expect(await cli(["--bin", bin]).run()).toBe(0);
      expect((await lstat(tokenPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(tokenPath, "utf8")).toBe("human-token-1\n");
    }
  });

  test("a certificate this machine doesn't trust is an error at once, naming what to do", async () => {
    let asked = 0;
    const untrusted = (async () => {
      asked++;
      throw Object.assign(new TypeError("self signed certificate"), {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
      });
    }) as unknown as typeof fetch;
    const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"], untrusted);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain("a certificate this machine doesn't trust");
    expect(t.err.join("\n")).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
    expect(t.err.join("\n")).toContain("--url");
    // At once: the first answer ends the wait, which neither asks again nor
    // looks whether the engine's terminal ended (`hc ls`). Counted, not timed:
    // the install before the wait runs new executables on the pretend node,
    // and macOS checks each one on its first run (a few hundred ms each).
    expect(asked).toBe(1);
    expect(await hcLog()).not.toContain("ls --all");
    expect(await lstat(join(configDir, "client.toml")).catch(() => null)).toBeNull();
  });

  test("macOS gets a launchd agent and no lingering check", async () => {
    await setNode({ os: "Darwin", arch: "arm64", linger: "no" });
    const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]);
    expect(await t.run()).toBe(0);
    const plist = await readFile(node("Library/LaunchAgents/dev.herdr.board-engine.plist"), "utf8");
    expect(plist).toContain(`<string>${nodeHome}/.local/bin/board-engine-start</string>`);
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(await lstat(node(".config/systemd")).catch(() => null)).toBeNull();
  });

  test("running the same command again takes a --bind equal to the node's", async () => {
    const bin = await engineBinary("1.2.3");
    expect(await cli(["--bin", bin, "--bind", "100.64.0.5:7317"]).run()).toBe(0);
    const config = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    const again = cli(["--bin", bin, "--bind", "100.64.0.5:7317"]);
    expect(await again.run()).toBe(0);
    expect(again.err).toEqual([]);
    expect(again.text()).toContain("board-engine 1.2.3 is running on homelab");
    expect(await readFile(node(".config/herdr-board/config.toml"), "utf8")).toBe(config);
  });

  test("an engine that answers on the node but not at the URL: the way to it is the problem", async () => {
    // The node's curl reaches the engine (401 without the token); this machine can't.
    await fakeProgram(
      join(fakeBin, "curl"),
      '#!/bin/sh\necho "$*" >> "$HOME/.fake/curl"\nprintf 401\n',
    );
    const reset = (async () => {
      throw Object.assign(new Error("The socket connection was closed unexpectedly"), {
        code: "ECONNRESET",
      });
    }) as unknown as typeof fetch;
    const t = cli(
      [
        "--bin",
        await engineBinary("1.2.3"),
        "--bind",
        "127.0.0.1:7317",
        "--url",
        "http://127.0.0.1:17317",
      ],
      reset,
      undefined,
      undefined,
      100,
    );
    expect(await t.run()).toBe(1);
    const err = t.err.join("\n");
    expect(err).toContain(
      "board-engine runs on homelab and answers there at http://127.0.0.1:7317",
    );
    expect(err).toContain("but not at http://127.0.0.1:17317");
    expect(err).toContain("the way here is the problem, not the engine");
    expect(err).toContain("permitopen");
    expect(err).toContain("127.0.0.1, not localhost");
    expect(err).not.toContain("listens only on its bind address");
    expect(await readFile(node(".fake/curl"), "utf8")).toContain("http://127.0.0.1:7317/v1/health");
  });

  test("an engine bound to another address than the URL's: the bind is the problem, not the network", async () => {
    await fakeProgram(join(fakeBin, "curl"), "#!/bin/sh\nprintf 401\n");
    const reset = (async () => {
      throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    }) as unknown as typeof fetch;
    const t = cli(
      [
        "--bin",
        await engineBinary("1.2.3"),
        "--bind",
        "127.0.0.1:7317",
        "--url",
        "http://100.64.0.5:7317",
      ],
      reset,
      undefined,
      undefined,
      100,
    );
    expect(await t.run()).toBe(1);
    const err = t.err.join("\n");
    expect(err).toContain("but not at http://100.64.0.5:7317");
    expect(err).toContain("it listens only on its bind address, 127.0.0.1");
    expect(err).toContain("Set bind in ~/.config/herdr-board/config.toml on homelab");
    expect(err).not.toContain("the way here");
    expect(err).not.toContain("firewall");
  });

  test("an engine that answers nowhere gets the usual message", async () => {
    await fakeProgram(join(fakeBin, "curl"), "#!/bin/sh\nprintf 000\nexit 7\n");
    const refused = (async () => {
      throw new TypeError("connection refused");
    }) as unknown as typeof fetch;
    const t = cli(
      ["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"],
      refused,
      undefined,
      undefined,
      100,
    );
    expect(await t.run()).toBe(1);
    const err = t.err.join("\n");
    expect(err).toContain("didn't answer at http://100.64.0.5:7317");
    expect(err).not.toContain("the way here");
  });

  test("hc only in ~/.local/bin, off a non-interactive SSH shell's PATH: says how to fix it", async () => {
    await mkdir(node(".local/bin"), { recursive: true });
    await rm(join(fakeBin, "hc"));
    await fakeProgram(node(".local/bin/hc"), FAKE_HC);
    const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]);
    expect(await t.run()).toBe(0);
    expect(t.text()).toContain(`herdr-core at ${nodeHome}/.local/bin/hc`);
    expect(t.text()).toContain("a non-interactive SSH shell on homelab doesn't find hc");
    expect(t.text()).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(t.text()).toContain("at the top of ~/.bashrc there");
  });

  test("hc on the PATH: no note", async () => {
    const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]);
    expect(await t.run()).toBe(0);
    expect(t.text()).not.toContain("doesn't find hc");
  });

  test("says where agent runs go, and how to keep them off a control node", async () => {
    const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]);
    expect(await t.run()).toBe(0);
    expect(t.text()).toContain('Agent runs go to homelab itself (default_node = "self")');
    expect(t.text()).toContain(
      '[nodes.self] roles = ["control"], add a worker and set default_node to it',
    );
    expect(t.text()).toContain("~/.local/bin/board-engine-start");

    await writeFile(
      node(".config/herdr-board/config.toml"),
      'bind = "100.64.0.5:7317"\ndefault_node = "gpu-box"\n[nodes.self]\nroles = ["control"]\n[nodes.gpu-box]\nroles = ["worker"]\n',
    );
    const control = cli(["--bin", await engineBinary("1.2.3")]);
    expect(await control.run()).toBe(0);
    expect(control.text()).toContain("Agent runs go to gpu-box (default_node), not to homelab");
  });

  test("a control-only node without a worker as default_node: says what to set", async () => {
    await mkdir(node(".config/herdr-board"), { recursive: true });
    await writeFile(
      node(".config/herdr-board/config.toml"),
      'bind = "100.64.0.5:7317"\n[nodes.self]\nroles = ["control"]\n[nodes.gpu-box]\nroles = ["worker"]\n',
    );
    const t = cli(["--bin", await engineBinary("1.2.3")]);
    expect(await t.run()).toBe(1);
    expect(t.err.join("\n")).toContain(
      'default node self must have the worker role; set default_node = "gpu-box"',
    );
  });

  describe("the update channel (spec §4.6)", () => {
    const CONFIG = ".config/herdr-board/config.toml";
    const bind = ["--bind", "100.64.0.5:7317"];
    const channelOf = async () => {
      const parsed = parseGlobalConfig(await readFile(node(CONFIG), "utf8"));
      return parsed.ok ? parsed.value.update?.channel : parsed.issues;
    };
    const existing = async (text: string) => {
      await mkdir(node(".config/herdr-board"), { recursive: true });
      await writeFile(node(CONFIG), text);
    };

    test.each(["stable", "off"] as const)("--update %s answers for a new node", async (channel) => {
      const bin = await engineBinary("1.2.3");
      const args = ["--bin", bin, ...bind, "--update", channel];
      const t = cli(args);
      expect(await t.run()).toBe(0);
      expect(t.asked).toEqual([]);
      expect(await channelOf()).toBe(channel);
      expect(t.text()).toContain(`(update channel ${channel})`);
      // The same command runs again and changes nothing.
      const config = await readFile(node(CONFIG), "utf8");
      const again = cli([...args, "--json"]);
      expect(await again.run()).toBe(0);
      expect(JSON.parse(again.out.at(-1) as string)).toMatchObject({ update: channel });
      expect(await readFile(node(CONFIG), "utf8")).toBe(config);
    });

    test.each([
      [true, "stable"],
      [false, "off"],
    ] as const)("a new node is asked for: %p is %s", async (answer, channel) => {
      const args = ["--bin", await engineBinary("1.2.3"), ...bind];
      const t = cli(args, undefined, undefined, answer);
      expect(await t.run()).toBe(0);
      expect(t.asked).toHaveLength(1);
      expect(t.asked[0]).toContain("homelab");
      expect(t.asked[0]).toContain("install newer releases by itself");
      expect(await channelOf()).toBe(channel);
    });

    test("without a terminal and the option a new node gets off, and install says so", async () => {
      const bin = await engineBinary("1.2.3");
      const t = cli(["--bin", bin, ...bind]);
      expect(await t.run()).toBe(0);
      expect(await channelOf()).toBe("off");
      expect(t.text()).toContain("Update channel: off, since nobody could be asked");
      await rm(node(CONFIG));
      const json = cli(["--bin", bin, ...bind, "--json"]);
      expect(await json.run()).toBe(0);
      expect(json.out).toHaveLength(1);
      expect(json.err.join("\n")).toContain("Update channel: off, since nobody could be asked");
    });

    test("a config's channel is kept without asking; another --update is refused", async () => {
      const text = 'bind = "100.64.0.5:7317"\n[update]\nchannel = "stable"\n';
      await existing(text);
      const bin = await engineBinary("1.2.3");
      const kept = cli(["--bin", bin], undefined, undefined, false);
      expect(await kept.run()).toBe(0);
      expect(kept.asked).toEqual([]);
      const refused = cli(["--bin", bin, "--update", "off"]);
      expect(await refused.run()).toBe(1);
      expect(refused.err.join("\n")).toContain('exists already with [update] channel = "stable"');
      expect(await readFile(node(CONFIG), "utf8")).toBe(text);
    });

    test("an older config without a channel stays off unless --update stable asks for it", async () => {
      const text = '# mine, it\'s kept\nbind = "100.64.0.5:7317"\n\n[update]\ninterval = "12h"\n';
      await existing(text);
      const bin = await engineBinary("1.2.3");
      for (const extra of [[], ["--update", "off"]]) {
        const t = cli(["--bin", bin, ...extra], undefined, undefined, true);
        expect(await t.run()).toBe(0);
        expect(t.asked).toEqual([]);
        expect(await readFile(node(CONFIG), "utf8")).toBe(text);
      }
      const stable = cli(["--bin", bin, "--update", "stable"]);
      expect(await stable.run()).toBe(0);
      expect(stable.text()).toContain("Set the update channel to stable");
      expect(await readFile(node(CONFIG), "utf8")).toBe(`${text}channel = "stable"\n`);
    });

    test("another channel is refused before anything runs on the node", async () => {
      const t = cli(["--update", "beta", ...bind]);
      expect(await t.run()).toBe(2);
      expect(t.err.join("\n")).toContain("stable or off");
      expect(t.ran).toEqual([]);
    });
  });

  describe("refuses", () => {
    test("a node name ssh would read as an option", async () => {
      for (const argv of [
        ["engine", "install", "--on", "-oProxyCommand=touch pwned"],
        ["engine", "install", "--on=-oProxyCommand=touch pwned"],
        ["engine", "move", "--to=-oProxyCommand=touch pwned"],
      ]) {
        const err: string[] = [];
        const ran: string[] = [];
        const code = await main(argv, {
          home,
          configDir,
          out: () => {},
          err: (t) => err.push(t),
          exec: async (a) => {
            ran.push(a.join(" "));
            return { code: 0, stdout: "", stderr: "" };
          },
        });
        expect(code).toBe(2);
        expect(err.join("\n")).toContain("isn't a node");
        expect(ran).toEqual([]);
      }
    });

    test("without --on", async () => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(["engine", "install"], {
        home,
        configDir,
        out: (t) => out.push(t),
        err: (t) => err.push(t),
      });
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("needs --on <node>");
    });

    test("a node without herdr-core", async () => {
      await rm(join(fakeBin, "hc"));
      const t = cli(["--bin", await engineBinary("1.2.3")]);
      expect(await t.run()).toBe(1);
      expect(t.err.join("\n")).toContain("herdr-core isn't installed on homelab");
    });

    test("a Linux node without lingering", async () => {
      await setNode({ linger: "no" });
      const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.5:7317"]);
      expect(await t.run()).toBe(1);
      expect(t.err.join("\n")).toContain("sudo loginctl enable-linger");
      expect(t.ran.some((r) => r.argv[0] === "scp")).toBe(false);
    });

    test("an unsupported platform", async () => {
      await setNode({ os: "Darwin", arch: "x86_64" });
      const t = cli(["--bin", await engineBinary("1.2.3")]);
      expect(await t.run()).toBe(1);
      expect(t.err.join("\n")).toContain("Darwin on x86_64");
    });

    test("a node without a config and no --bind", async () => {
      const t = cli(["--bin", await engineBinary("1.2.3")]);
      expect(await t.run()).toBe(1);
      expect(t.err.join("\n")).toContain("--bind");
      expect(await lstat(node(".config/herdr-board/config.toml")).catch(() => null)).toBeNull();
    });

    test("a --bind the engine would refuse", async () => {
      const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "8.8.8.8:7317"]);
      expect(await t.run()).toBe(1);
      expect(t.err.join("\n")).toContain("bind 8.8.8.8:7317");
    });

    test("a --bind other than the node's config has", async () => {
      await mkdir(node(".config/herdr-board"), { recursive: true });
      await writeFile(node(".config/herdr-board/config.toml"), 'bind = "100.64.0.5:7317"\n');
      const t = cli(["--bin", await engineBinary("1.2.3"), "--bind", "100.64.0.6:7317"]);
      expect(await t.run()).toBe(1);
      expect(t.err.join("\n")).toContain("exists already");
    });
  });
});

describe("the start script, run on the node (board-engine-start)", () => {
  /** Runs the start script on the pretend node with `engine` as the installed binary. */
  async function start(
    engine: string,
    waitS?: number,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    await mkdir(node(".local/bin"), { recursive: true });
    await fakeProgram(node(".local/bin/board-engine"), engine);
    await writeFile(
      node(".local/bin/board-engine-start"),
      startScript(join(fakeBin, "hc"), waitS === undefined ? {} : { waitS }),
      {
        mode: 0o755,
      },
    );
    const proc = Bun.spawn(["/bin/sh", node(".local/bin/board-engine-start")], {
      cwd: nodeHome,
      env: { HOME: nodeHome, PATH: `${fakeBin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  test("waits until the engine listens and says where", async () => {
    const result = await start("#!/bin/sh\necho 1.2.3\n");
    expect(result).toEqual({
      code: 0,
      stdout: "board-engine 1.2.3 listening on http://100.64.0.5:7317/\n",
      stderr: "",
    });
  });

  test("an engine that ends at start (a config error) is not silent: its output, and exit 1", async () => {
    const result = await start("#!/bin/sh\n# BROKEN\necho 1.2.3\n");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("board-engine ended:\nboard-engine: bind refused\n");
  });

  test("a slow start runs on: a note and exit 0, so the boot unit isn't marked failed", async () => {
    const result = await start("#!/bin/sh\n# SLOW\necho 1.2.3\n", 1);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("board-engine is still starting after 1 s (it runs on");
    expect(result.stderr).toContain("hc read board-engine --lines 30");
    // Left running: neither killed nor removed after the start.
    const log = (await hcLog()).split("\n");
    const after = log.slice(log.findIndex((l) => l.startsWith("run --bg")) + 1);
    expect(after.filter((l) => /^(keep|kill|rm) /.test(l))).toEqual([]);
    expect(await readFile(node(".hc/engine"), "utf8")).toBe("0.0.0\n");
  });
});

describe("targetFor", () => {
  test("maps uname to the build targets", () => {
    expect(targetFor("Linux", "x86_64")).toBe("linux-x64");
    expect(targetFor("Linux", "aarch64")).toBe("linux-arm64");
    expect(targetFor("Darwin", "arm64")).toBe("darwin-arm64");
    expect(targetFor("Darwin", "x86_64")).toBeUndefined();
    expect(targetFor("FreeBSD", "amd64")).toBeUndefined();
  });
});

describe("clientUrl", () => {
  test("--url wins, then public_url, then the bind address", () => {
    const global = { bind: "100.64.0.5:7317", public_url: "https://homelab.tailnet.example:7317" };
    expect(clientUrl("homelab", global, "http://100.64.0.9:7317/")).toBe("http://100.64.0.9:7317");
    expect(clientUrl("homelab", global, undefined)).toBe("https://homelab.tailnet.example:7317");
    expect(clientUrl("homelab", { bind: "100.64.0.5:7317" }, undefined)).toBe(
      "http://100.64.0.5:7317",
    );
    expect(
      clientUrl(
        "homelab",
        { bind: "192.168.1.5:7317", tls_cert: "~/c.pem", tls_key: "~/k.pem" },
        undefined,
      ),
    ).toBe("https://192.168.1.5:7317");
  });

  test("an address known already is used for a loopback bind only", () => {
    const known = "http://127.0.0.1:7400";
    expect(clientUrl("homelab", {}, undefined, `${known}/`)).toBe(known);
    expect(clientUrl("homelab", { bind: "100.64.0.5:7317" }, undefined, known)).toBe(
      "http://100.64.0.5:7317",
    );
    expect(() => clientUrl("homelab", { bind: "0.0.0.0:7317" }, undefined, known)).toThrow();
  });

  test("refuses addresses this machine can't use", () => {
    expect(() => clientUrl("homelab", {}, undefined)).toThrow("can't reach");
    expect(() =>
      clientUrl(
        "homelab",
        { bind: "0.0.0.0:7317", allow_public_bind: true, tls_cert: "c", tls_key: "k" },
        undefined,
      ),
    ).toThrow("every address");
    expect(() => clientUrl("homelab", {}, "http://homelab:7317/board")).toThrow("without a path");
  });
});
